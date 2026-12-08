'use strict';
// node --experimental-sqlite --test test/assistant.test.cjs   (eerst: node build.cjs)
require('reflect-metadata');
process.env.JWT_SECRET = 'test-secret-die-lang-genoeg-is-123456';
process.env.API_PORT = '4877';
delete process.env.PORT;
const test = require('node:test');
const assert = require('node:assert');
const { DatabaseSync } = require('node:sqlite');
const { Test } = (() => { try { return require('@nestjs/testing'); } catch { return {}; } })();
const { NestFactory } = require('@nestjs/core');
const { Module, Controller, Get, Patch, Post, Req, Body } = require('@nestjs/common');
const { JwtModule, JwtService } = require('@nestjs/jwt');
const dist = require('node:fs').existsSync(__dirname + '/../dist/src/main.js') ? '../dist/src' : '../dist';
const { AssistantStore, signAsset } = require(`${dist}/assistant/assistant.store`);
const { AssistantService } = require(`${dist}/assistant/assistant.service`);
const { AssistantGuard } = require(`${dist}/assistant/assistant.guard`);
const { SocialService } = require(`${dist}/assistant/social.service`);
const { checkRoute } = require(`${dist}/assistant/assistant.routes`);
const C = require(`${dist}/assistant/assistant.controller`);
const { PrismaService } = require(`${dist}/prisma/prisma.service`);
const { UsersService } = require(`${dist}/users/users.service`);
const { MediaService } = require(`${dist}/media/media.service`);

const ID = '3f2b8c1e-1111-4222-8333-444455556666';
const PHOTO = '9f2b8c1e-1111-4222-8333-444455556666';
function fakePrisma() {
  const db = new DatabaseSync(':memory:');
  const sql = (s) => s.replace(/LONGTEXT/g, 'TEXT');
  const empty = { findMany: async () => [], count: async () => 0, groupBy: async () => [], findFirst: async () => null, create: async () => ({}) };
  const base = {
    db,
    $executeRawUnsafe: async (s, ...v) => db.prepare(sql(s)).run(...v).changes,
    $queryRawUnsafe: async (s, ...v) => db.prepare(sql(s)).all(...v).map((r) => ({ ...r })),
    mediaFolder: { upsert: async () => ({ id: 'f' }) },
    mediaAsset: { ...empty, findFirst: async ({ where }) => (where.id === PHOTO ? { id: PHOTO, mimeType: 'image/jpeg', storageKey: 'x.jpg' } : null) },
  };
  return new Proxy(base, { get: (t, k) => (k in t ? t[k] : k === 'then' || typeof k === 'symbol' ? undefined : empty) });
}
const admin = { id: ID, status: 'active', roles: [{ role: { slug: 'admin', permissions: ['*'] } }] };
const realFetch = globalThis.fetch;
let meta = [], metaReply = () => ({ id: '1' });
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (!url.includes('graph.facebook.com')) return realFetch(u, init);
  meta.push({ method: init.method, path: new URL(url).pathname.replace(/^\/v[\d.]+\//, ''), body: init.body ? Object.fromEntries(init.body) : {} });
  const r = metaReply(meta.at(-1));
  return new Response(JSON.stringify(r), { status: r.error ? 400 : 200 });
};
const sharp = require('sharp');

async function boot() {
  const prisma = fakePrisma();
  let user = { ...admin };
  const seen = [];
  class Backsite {
    patch(req, body) { seen.push({ auth: req.headers.authorization, body }); return { ok: true, n: seen.length }; }
    roles() { return ['model']; }
  }
  Controller('admin')(Backsite);
  const d = (n) => Object.getOwnPropertyDescriptor(Backsite.prototype, n);
  Patch('agenda/bookings/:id')(Backsite.prototype, 'patch', d('patch'));
  Req()(Backsite.prototype, 'patch', 0); Body()(Backsite.prototype, 'patch', 1);
  Get('comms/roles')(Backsite.prototype, 'roles', d('roles'));
  class M {}
  Module({
    imports: [JwtModule.register({ secret: process.env.JWT_SECRET })],
    controllers: [C.AssistantPairController, C.AssistantController, C.AssistantPhotoController, Backsite],
    providers: [AssistantStore, AssistantService, AssistantGuard, SocialService,
      { provide: PrismaService, useValue: prisma },
      { provide: UsersService, useValue: { findById: async () => user } },
      { provide: MediaService, useValue: { resolveDetailFilenameAsync: async () => 'x', openAssetReadStream: async () => require('node:stream').Readable.from([await sharp({ create: { width: 500, height: 1500, channels: 3, background: '#f00' } }).jpeg().toBuffer()]) } }],
  })(M);
  const app = await NestFactory.create(M, { logger: false });
  await app.listen(4877, '127.0.0.1');
  const store = app.get(AssistantStore);
  const call = async (method, path, token, body) => {
    const r = await realFetch(`http://127.0.0.1:4877/${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  return { app, store, prisma, call, seen, social: app.get(SocialService), setUser: (u) => (user = u) };
}

test('routes: gevoelige delen van de backsite zijn geweigerd', () => {
  for (const [m, p, b] of [['GET', 'admin/mollie-settings'], ['GET', 'admin/site-smtp-settings'], ['PATCH', `admin/users/${ID}`, { password: 'x' }], ['POST', 'auth/impersonate'], ['GET', 'model-intake-settings/runtime'],
    ['GET', 'admin/agenda/../mollie-settings'], ['GET', 'admin/agenda/overview?x=1'], ['POST', 'admin/snippets/upload'], ['DELETE', `admin/users/${ID}`], ['POST', 'admin/assistant/code'], ['PATCH', `admin/reviews/${ID}`, { body: 'x' }]]) {
    assert.equal(checkRoute(m, p, b), null, `${m} ${p}`);
  }
  assert.deepEqual(checkRoute('GET', '/admin/agenda/bookings-range'), { path: 'admin/agenda/bookings-range', write: false });
  assert.equal(checkRoute('POST', 'admin/comms/preview', {}).write, false);
  assert.equal(checkRoute('POST', 'admin/comms/send', {}).write, true);
});

test('koppelen, doorgeven, nooit dubbel, intrekken', async () => {
  const x = await boot();
  try {
    assert.equal((await x.call('GET', 'assistant/status', 'cma_fout')).status, 401);
    const { code } = await x.store.createCode(ID);
    assert.equal((await x.call('POST', 'assistant/pair', null, { code: 'AAAAAAAA' })).status, 401);
    const paired = await x.call('POST', 'assistant/pair', null, { code: `${code.slice(0, 4)}-${code.slice(4).toLowerCase()}`, app: 'elyra' });
    assert.equal(paired.status, 200);
    const t = paired.data.token;
    assert.equal((await x.call('POST', 'assistant/pair', null, { code })).status, 401, 'code werkt maar één keer');
    assert.ok(!JSON.stringify(x.prisma.db.prepare('SELECT * FROM AssistantLink').all()).includes(t), 'sleutel staat niet leesbaar in de databank');
    assert.equal((await x.call('GET', 'assistant/status', t)).status, 200);
    for (const p of ['overview', 'events?since=x', 'people?q=jan', 'registrations', 'social']) assert.equal((await x.call('GET', `assistant/${p}`, t)).status, 200, p);

    assert.deepEqual((await x.call('POST', 'assistant/call', t, { path: 'admin/comms/roles' })).data, { status: 200, data: ['model'] });
    assert.equal((await x.call('POST', 'assistant/call', t, { path: 'admin/mollie-settings' })).status, 403);
    const change = { method: 'PATCH', path: `admin/agenda/bookings/${ID}`, body: { status: 'confirmed' } };
    assert.equal((await x.call('POST', 'assistant/call', t, change)).status, 400, 'wijzigen zonder nummer mag niet');
    const a = await x.call('POST', 'assistant/call', t, { ...change, requestId: 'req-00000001' });
    const b = await x.call('POST', 'assistant/call', t, { ...change, requestId: 'req-00000001' });
    assert.equal(x.seen.length, 1, 'maar één keer uitgevoerd');
    assert.deepEqual(b.data.data, a.data.data);
    const jwt = new JwtService({ secret: process.env.JWT_SECRET }).verify(x.seen[0].auth.slice(7));
    assert.equal(jwt.sub, ID);
    assert.ok(jwt.exp - jwt.iat <= 120);

    x.setUser({ ...admin, roles: [{ role: { permissions: ['admin.agenda.read'] } }] });
    assert.equal((await x.call('GET', 'assistant/status', t)).status, 401, 'geen hoofdbeheerder meer');
    x.setUser(admin);
    assert.equal((await x.call('DELETE', 'assistant/link', t)).status, 200);
    assert.equal((await x.call('GET', 'assistant/status', t)).status, 401);
  } finally { await x.app.close(); }
});

test('berichten: plannen, één keer plaatsen, fout blijft staan', async () => {
  const x = await boot();
  try {
    const s = x.social;
    await assert.rejects(s.savePost({ text: 'x', channels: ['instagram'] }), /foto/);
    await assert.rejects(s.savePost({ text: 'x', channels: ['facebook'], photoId: ID }), /Reclame/);
    metaReply = (c) => c.path === 'me/accounts' ? { data: [{ id: 'P1', name: 'Class-Models', access_token: 'page-token', instagram_business_account: { id: 'IG1', username: 'cm' } }] }
      : c.path === 'me/adaccounts' ? { data: [{ id: 'act_1', name: 'CM', currency: 'EUR' }] } : c.method === 'GET' ? { status_code: 'FINISHED' } : { id: 'X1', post_id: 'FB1' };
    await s.connect('EAAB'.repeat(20));
    const view = await s.choose('P1', 'act_1');
    assert.equal(view.page, 'Class-Models');
    assert.ok(!JSON.stringify(view).includes('token'));
    assert.ok(!JSON.stringify(x.prisma.db.prepare('SELECT data FROM SocialSettings').all()).includes('page-token'));
    const p = await s.savePost({ text: 'Hallo', channels: ['facebook', 'instagram'], photoId: PHOTO, scheduledAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(p.status, 'scheduled');
    meta = [];
    await Promise.all([s.tick(), s.tick()]);
    await s.tick();
    assert.deepEqual(meta.map((c) => c.path), ['P1/photos', 'IG1/media', 'X1', 'IG1/media_publish']);
    assert.equal((await s.posts())[0].status, 'published');
    metaReply = (c) => (c.path === 'P1/photos' ? { error: { message: 'nee' } } : c.method === 'GET' ? { status_code: 'FINISHED' } : { id: 'X2' });
    const q = await s.savePost({ text: 'Twee', channels: ['facebook', 'instagram'], photoId: PHOTO, scheduledAt: new Date(Date.now() - 1000).toISOString() });
    await s.tick();
    const failed = (await s.posts()).find((r) => r.id === q.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Facebook: nee/);
    assert.equal(failed.instagramId, 'X2');
    // opnieuw plannen na een gedeeltelijke fout mag Instagram niet dubbel plaatsen
    metaReply = () => ({ id: 'X3', post_id: 'FB3' });
    meta = [];
    await s.savePost({ text: 'Twee', channels: ['facebook', 'instagram'], photoId: PHOTO, scheduledAt: new Date(Date.now() - 1000).toISOString() }, q.id);
    await s.tick();
    assert.deepEqual(meta.map((c) => c.path), ['P1/photos']);
    const jpg = await s.photo(PHOTO);
    const m = await sharp(jpg).metadata();
    assert.equal(m.format, 'jpeg');
    assert.ok(m.width / m.height >= 0.799, `${m.width}x${m.height}`);
    const r = await realFetch(`http://127.0.0.1:4877/assistant-photo/${signAsset(PHOTO)}/${PHOTO}.jpg`);
    assert.equal(r.headers.get('content-type'), 'image/jpeg');
    assert.equal((await realFetch(`http://127.0.0.1:4877/assistant-photo/fout/${PHOTO}.jpg`)).status, 404);
  } finally { await x.app.close(); }
});

test('advertenties: nooit boven het maandbedrag, nooit dubbel, half werk kost niets', async () => {
  const x = await boot();
  try {
    const s = x.social;
    metaReply = (c) => c.path === 'me/accounts' ? { data: [{ id: 'P1', name: 'Class-Models', access_token: 'p' }] } : c.path === 'me/adaccounts' ? { data: [{ id: 'act_1', name: 'CM', currency: 'EUR' }] }
      : c.path.endsWith('adimages') ? { images: { a: { hash: 'H' } } } : { id: 'C1' };
    await s.connect('EAAB'.repeat(20));
    await s.choose('P1', 'act_1');
    const ad = { text: 'Word model', headline: 'Gratis testshoot', photoId: PHOTO, days: 5, budgetCents: 3000 };
    await assert.rejects(s.saveAd({ ...ad, link: 'https://kwaad.be' }), /class-models/);
    await assert.rejects(s.saveAd({ ...ad, budgetCents: 100 }), /2 per dag/);
    const one = await s.saveAd(ad), two = await s.saveAd(ad);
    await assert.rejects(s.startAd(one.id, { automatic: false }), /maximumbedrag/);
    await s.configure({ monthlyCapCents: 5000 });
    await assert.rejects(s.startAd(one.id, { automatic: true }), /staat uit/);
    meta = [];
    const r = await Promise.allSettled([s.startAd(one.id, { automatic: false }), s.startAd(one.id, { automatic: false }), s.startAd(two.id, { automatic: false })]);
    assert.deepEqual(r.map((v) => v.status), ['fulfilled', 'rejected', 'rejected']);
    assert.equal(meta.filter((c) => c.path.endsWith('/campaigns')).length, 1);
    const set = meta.find((c) => c.path.endsWith('/adsets')).body;
    assert.equal(set.lifetime_budget, '3000');
    assert.equal(JSON.parse(set.targeting).age_min, 18);
    assert.equal((await s.view()).monthPlannedCents, 3000);
    await assert.rejects(s.removeAd(one.id), /Pauzeer/);
    await s.pauseAd(one.id, true);
    assert.equal((await s.view()).monthPlannedCents, 3000, 'een gepauzeerde advertentie blijft meetellen');

    await s.configure({ monthlyCapCents: 20000 });
    metaReply = (c) => c.path.endsWith('adimages') ? { images: { a: { hash: 'H' } } } : c.path.endsWith('/adsets') ? { error: { message: 'stuk' } } : { id: 'C2' };
    meta = [];
    await assert.rejects(s.startAd(two.id, { automatic: false }), /stuk/);
    assert.ok(meta.some((c) => c.method === 'DELETE' && c.path === 'C2'));
    assert.equal((await s.view()).monthPlannedCents, 3000);
  } finally { await x.app.close(); }
});
