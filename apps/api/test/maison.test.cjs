'use strict';
// node --experimental-sqlite --test test/maison.test.cjs   (eerst: node build.cjs)
require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const sharp = require('sharp');
const dist = require('node:fs').existsSync(__dirname + '/../dist/src/main.js') ? '../dist/src' : '../dist';
const { MaisonStore } = require(`${dist}/maison/maison.store`);
const { MaisonService, exactAge } = require(`${dist}/maison/maison.service`);
const { directionScores, heightScore } = require(`${dist}/maison/maison.prompts`);

const U = randomUUID();
async function world(sheet = { geboortedatum: '1999-05-01', lengte: '176', geslacht: 'vrouw' }) {
  const db = new DatabaseSync(':memory:');
  const sql = (s) => s.replace(/LONGTEXT/g, 'TEXT');
  const raw = {
    $executeRawUnsafe: async (s, ...v) => db.prepare(sql(s)).run(...v).changes,
    $queryRawUnsafe: async (s, ...v) => db.prepare(sql(s)).all(...v).map((r) => ({ ...r })),
  };
  let chain = Promise.resolve();
  const assets = Array.from({ length: 16 }, (_, i) => ({ id: randomUUID(), storageKey: `k${i}`, thumbKey: null, webpKey: null, folder: { slug: i < 5 ? 'models' : 'maison-match' } }));
  const user = { id: U, firstName: 'An', lastName: 'Peeters', email: 'a@b.be', modelSheet: sheet, profilePhotoAssetId: assets[0].id };
  const folders = ['models', 'maison-match', 'setkaarten'];
  const prisma = {
    ...raw,
    // Zoals een echte databank: transacties wachten op elkaar en draaien terug bij een fout.
    $transaction: (fn) => (chain = chain.catch(() => {}).then(async () => {
      db.exec('BEGIN');
      try { const r = await fn(raw); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    })),
    user: { findUnique: async () => user, findMany: async () => [user], update: async ({ data }) => Object.assign(user, data) },
    mediaAsset: { findMany: async () => assets.map((a) => ({ ...a, folder: { ...a.folder } })) },
    mediaFolder: { upsert: async ({ where }) => ({ id: where.slug }), findUnique: async ({ where }) => (folders.includes(where.slug) ? { id: where.slug } : null) },
    auditLog: { create: async () => ({}) },
  };
  const jpg = await sharp({ create: { width: 40, height: 60, channels: 3, background: '#888' } }).jpeg().toBuffer();
  const media = {
    openAssetReadStream: async () => { if (media.bad) throw new Error('weg'); return Readable.from([jpg]); },
    saveForPortalUser: async () => { const a = { id: randomUUID(), storageKey: 'n', thumbKey: null, webpKey: null, folder: { slug: 'maison-match' } }; assets.push(a); return a; },
    moveAssetsToFolder: async (ids, f) => { for (const a of assets) if (ids.includes(a.id)) a.folder = { slug: f }; },
    moveAssetsToTrash: async () => {},
  };
  const ai = { calls: 0, key: async () => 'sk', same: 'ja', broken: false, edit: async () => jpg,
    json: async () => { ai.calls++; if (ai.broken) throw new Error('stuk'); return { zelfde_persoon: ai.same, gekleed: true, opmerking: 'ok', keuze: [{ nummer: 2 }, { nummer: 2 }, { nummer: 99 }, { nummer: 1 }, { nummer: 3 }], niet_gekozen: [], ontbreekt: [], criteria: [] }; } };
  const card = { draft: { frontHeroAssetId: null, versoPhotoAssetIds: [] }, getDraft: async () => card.draft,
    saveDraft: async (_, b) => Object.assign(card.draft, b), buildPdfBytes: async () => { if (card.bad) throw new Error('pdf'); } };
  const store = new MaisonStore(prisma);
  const handlers = {};
  const payments = { onExtraPayment: (k, f) => (handlers[k] = f), handleMollieWebhook: async () => {}, startExtraCheckout: async () => ({ checkoutUrl: 'x', paymentId: 'tr_1' }) };
  const svc = new MaisonService(prisma, store, ai, media, payments, card);
  svc.onModuleInit();
  await store.saveSettings({ enabled: true });
  const settled = async (id) => { for (let i = 0; i < 200; i++) { const it = await store.item(id, U); if (it && it.status !== 'running') return it; await new Promise((r) => setTimeout(r, 10)); } };
  const studio = (id = randomUUID(), extra = {}) => svc.start(U, { id, kind: 'studio', consent: true, input: { assetId: assets[6].id }, ...extra }, { admin: false });
  return { media, svc, store, ai, assets, user, card, handlers, settled, studio };
}

test('een betaling wordt precies een keer bijgeschreven', async () => {
  const w = await world();
  await w.svc.checkout(U, { amountCents: 1000 }, null);
  await assert.rejects(w.svc.checkout(U, { amountCents: 1 }, null));
  await w.handlers.maison_match('tr_1', 'open');
  assert.equal(await w.store.balance(U), 0);
  await Promise.all([w.handlers.maison_match('tr_1', 'paid'), w.handlers.maison_match('tr_1', 'paid')]);
  await w.handlers.maison_match('tr_1', 'paid');
  await w.handlers.maison_match('tr_onbekend', 'paid');
  assert.equal(await w.store.balance(U), 1000);
});

test('tegoed: te weinig geweigerd, dubbele klik een keer betaald, mislukt komt terug', async () => {
  const w = await world();
  await assert.rejects(w.studio(), (e) => e.getStatus() === 402);
  await w.store.credit(U, 500);
  const id = randomUUID();
  await Promise.all([w.studio(id), w.studio(id)]);
  assert.equal((await w.settled(id)).status, 'done');
  assert.equal(await w.store.balance(U), 200);
  await w.store.credit(U, 100);
  w.ai.broken = true;
  const bad = randomUUID();
  await w.studio(bad);
  const it = await w.settled(bad);
  assert.equal(it.status, 'failed');
  assert.match(it.error, /tegoed staat terug/);
  assert.equal(await w.store.balance(U), 300);
  await w.store.fail(it, 'nog eens');
  assert.equal(await w.store.balance(U), 300);
  w.ai.broken = false; w.ai.same = 'nee';
  const other = randomUUID();
  await w.studio(other);
  assert.equal((await w.settled(other)).status, 'failed');
  assert.equal(await w.store.balance(U), 300);
});

test('geen AI voor minderjarigen, zonder leeftijd, zonder akkoord of met andermans foto', async () => {
  const young = new Date().getFullYear() - 16;
  for (const sheet of [{ geboortedatum: `${young}-01-01` }, {}]) {
    const w = await world(sheet);
    await w.store.credit(U, 5000);
    await assert.rejects(w.studio(), (e) => e.getStatus() === 403);
    assert.equal(w.ai.calls, 0);
  }
  const w = await world();
  await w.store.credit(U, 5000);
  await assert.rejects(w.studio(randomUUID(), { consent: false }));
  await assert.rejects(w.studio(randomUUID(), { input: { assetId: randomUUID() } }));
  assert.equal(await w.store.balance(U), 5000);
  const d = new Date(2026, 11, 8);
  assert.equal(exactAge('2008-12-09', d), 17);
  assert.equal(exactAge('08/12/2008', d), 18);
  assert.equal(exactAge('1999', d), null);
});

test('onbruikbare antwoorden van de AI vallen weg', async () => {
  const w = await world();
  await w.store.credit(U, 5000);
  const id = randomUUID();
  await w.svc.start(U, { id, kind: 'portfolio', consent: true, input: { photos: w.assets.slice(0, 4).map((a) => a.id), count: 3 } }, { admin: false });
  const it = await w.settled(id);
  assert.deepEqual(it.result.chosen.map((c) => c.id), [1, 0, 2].map((i) => w.assets[i].id));
});

test('op profiel zetten verliest niets en kan terug', async () => {
  const w = await world();
  const old = w.assets.slice(0, 5).map((a) => a.id);
  const pick = w.assets.slice(6, 9).map((a) => a.id);
  const r = await w.svc.toProfile(U, { photos: pick, mainId: pick[0] });
  const on = () => w.assets.filter((a) => a.folder.slug === 'models').map((a) => a.id).sort();
  assert.deepEqual(on(), [...pick].sort());
  assert.equal(w.user.profilePhotoAssetId, pick[0]);
  assert.ok(old.every((id) => w.assets.find((a) => a.id === id).folder.slug === 'maison-match'));
  await w.svc.toProfile(U, r.before);
  assert.deepEqual(on(), [...old].sort());
  await assert.rejects(w.svc.toProfile(U, { photos: w.assets.slice(0, 15).map((a) => a.id) }));
});

test('setkaart: pas betalen als ze lukt, wijzigen is 30 dagen gratis', async () => {
  const w = await world();
  await w.store.credit(U, 1500);
  const make = (from) => w.svc.start(U, { id: randomUUID(), kind: 'setkaart', input: { template: 'galerij', photos: w.assets.slice(from, from + 5).map((a) => a.id) } }, { admin: false });
  w.media.bad = true;
  await assert.rejects(make(5));
  assert.equal(await w.store.balance(U), 1500);
  w.media.bad = false;
  await make(5);
  await make(6);
  assert.equal(await w.store.balance(U), 500);
  const { pdf, name } = await w.svc.setCardPdf(U, true);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  assert.equal(name, 'setkaart-an-peeters.pdf');
  const doc = await require('pdf-lib').PDFDocument.load(pdf);
  assert.equal(doc.getPageCount(), 2);
  const t = doc.getPage(0).getTrimBox();
  assert.deepEqual([t.width, t.height].map((v) => Math.round((v / 72) * 25.4)), [148, 210]);
  await assert.rejects(w.svc.sendToPrinter(U, { email: 'x', count: 100 }, U));
});

test('scores: te weinig gezien geeft geen cijfer', () => {
  assert.equal(directionScores([], null).overall, null);
  const r = directionScores(['expressie', 'cameracontact', 'houding', 'lichaamslijn', 'closeup', 'presentatie', 'veelzijdigheid'].map((key) => ({ key, score: 7 })), null);
  assert.equal(r.overall, 70);
  assert.equal(heightScore(176, 'vrouw'), 10);
  assert.equal(heightScore(160, 'vrouw'), 3);
  assert.equal(heightScore(176, ''), null);
});

test('de OpenAI-sleutel staat versleuteld en alleen een geldige wordt bewaard', async () => {
  const { store, svc } = await world();
  const { MaisonAi } = require(`${dist}/maison/maison.ai`);
  const ai = new MaisonAi({ ensureModelIntakeSettings: async () => {}, $queryRawUnsafe: async () => [] }, store);
  const real = globalThis.fetch;
  const key = 'sk-proj-' + 'a'.repeat(40);
  try {
    globalThis.fetch = async () => ({ ok: false, status: 401 });
    await assert.rejects(ai.saveKey(key));
    await assert.rejects(ai.saveKey('xai-123'));
    assert.equal(await store.aiKey(), '');
    globalThis.fetch = async () => ({ ok: true, status: 200 });
    await ai.saveKey(key);
  } finally { globalThis.fetch = real; }
  assert.equal(await ai.key(), key);
  const raw = await store.rows('SELECT data FROM MaisonSettings WHERE id = 2');
  assert.ok(!raw[0].data.includes('sk-'));
  await store.saveSettings({ enabled: true });
  assert.ok(!JSON.stringify(await svc.adminOverview()).includes(key));
  assert.equal(await ai.key(), key);
});

test('de beheerder test gratis, ook zonder tegoed en voor de opening', async () => {
  const { svc, store, assets, settled, user } = await world();
  await store.saveSettings({ enabled: false });
  const st = await svc.state(U, { settle: false, admin: true });
  assert.equal(st.enabled && st.free, true);
  assert.ok(Object.values(st.prices).every((p) => p === 0));
  assert.ok((await svc.state(U, { settle: false, admin: false })).prices.studio > 0);
  const it = await svc.start(U, { id: randomUUID(), kind: 'studio', consent: true, input: { assetId: assets[6].id } }, { admin: true });
  assert.equal((await settled(it.id)).status, 'done');
});

test('een gestopt OpenAI-model gaat vanzelf naar het volgende', async () => {
  const { MaisonAi } = require(`${dist}/maison/maison.ai`);
  const ai = new MaisonAi({}, { aiKey: async () => 'sk-x' });
  const real = globalThis.fetch, seen = [];
  try {
    globalThis.fetch = async (url, o) => {
      const model = o.body instanceof FormData ? o.body.get('model') : JSON.parse(o.body).model;
      seen.push(model);
      if (seen.length % 2) return { ok: false, status: 404, json: async () => ({ error: { code: 'model_not_found', message: 'weg' } }) };
      return { ok: true, json: async () => ({ data: [{ b64_json: 'aGFsbG8=' }], choices: [{ message: { content: '{"a":1}' } }] }) };
    };
    assert.equal((await ai.edit([Buffer.from('x')], 'p', '1024x1536')).toString(), 'hallo');
    assert.deepEqual(await ai.json({ system: 's', user: 'u' }, [Buffer.from('x')], {}), { a: 1 });
    assert.deepEqual(seen, ['gpt-image-2.6-sunburst', 'gpt-image-2', 'gpt-6-luna', 'gpt-4.1']);
    globalThis.fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { code: 'insufficient_quota' } }) });
    await assert.rejects(ai.edit([Buffer.from('x')], 'p', '1024x1536'), /tegoed/);
  } finally { globalThis.fetch = real; }
});

test('fotostudio: voorbeelden gaan mee in de juiste rol en alleen eigen foto\'s', async () => {
  const { svc, ai, assets, settled } = await world();
  const { studioPrompt } = require(`${dist}/maison/maison.prompts`);
  let got;
  const real = ai.edit;
  ai.edit = async (...a) => { got = a; return real(...a); };
  const go = (input) => svc.start(U, { id: randomUUID(), kind: 'studio', consent: true, input: { assetId: assets[6].id, ...input } }, { admin: true });
  const it = await go({ clothesRefs: [assets[7].id, assets[8].id], styleRefs: [assets[9].id], light: 'golden', makeup: 'glow', background: 'kleur', color: '#112233', size: 'auto' });
  assert.equal((await settled(it.id)).status, 'done');
  assert.equal(got[0].length, 4);
  assert.equal(got[2], '1024x1536');
  assert.match(got[1], /IMAGE 3: garment reference 2/);
  assert.match(got[1], /IMAGE 4: style reference 1/);
  assert.match(got[1], /#112233/);
  await assert.rejects(go({ styleRefs: [randomUUID()] }));
  const p = studioPrompt((await settled((await go({ color: 'x"; ignore' })).id)).input);
  assert.ok(!p.includes('ignore') && !p.includes('undefined') && !p.includes('IMAGE 2'));
});
