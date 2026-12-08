'use strict';
// node --test test/internal.test.cjs   (eerst: node build.cjs)
require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert');
const { NestFactory } = require('@nestjs/core');
const { Module } = require('@nestjs/common');
const dist = require('node:fs').existsSync(__dirname + '/../dist/src/main.js') ? '../dist/src' : '../dist';
const { AdminModelIntakeController } = require(`${dist}/admin/admin-model-intake.controller`);
const { AdminModelIntakeSettingsController } = require(`${dist}/admin/admin-model-intake-settings.controller`);
const { JwtAuthGuard } = require(`${dist}/auth/jwt-auth.guard`);
const { PermissionsGuard } = require(`${dist}/auth/permissions.guard`);
const { ContentService } = require(`${dist}/content/content.service`);
const { PrismaService } = require(`${dist}/prisma/prisma.service`);

test('dossiers en sleutels: dicht zonder het geheim, open voor de website-server', async () => {
  let where;
  const prisma = { ensureModelIntake: async () => {}, ensureModelIntakeSettings: async () => {}, $queryRaw: async () => [], contentString: { findMany: async (q) => ((where = q.where), []) } };
  class M {}
  Module({ controllers: [AdminModelIntakeController, AdminModelIntakeSettingsController], providers: [{ provide: PrismaService, useValue: prisma }, ...[JwtAuthGuard, PermissionsGuard].map((g) => ({ provide: g, useValue: { canActivate: () => false } }))] })(M);
  const app = await NestFactory.create(M, { logger: false });
  await app.listen(0);
  const url = await app.getUrl();
  const SECRET = 'x'.repeat(40);
  const get = (p, headers = {}) => fetch(`${url}${p}`, { headers }).then((r) => r.status);
  const paths = ['/model-intake/runtime', '/model-intake-settings/runtime', '/model-intake-settings/strings'];
  try {
    for (const p of paths) {
      delete process.env.CM_INTERNAL_SECRET;
      assert.equal(await get(p, { 'x-cm-model-intake': 'cm-model-intake-runtime-v1', 'x-cm-internal': '' }), 401);
      process.env.CM_INTERNAL_SECRET = SECRET;
      assert.equal(await get(p), 401);
      assert.equal(await get(p, { 'x-cm-model-intake': 'cm-model-intake-runtime-v1' }), 401);
      assert.equal(await get(p, { 'x-cm-internal': 'cm-model-intake-runtime-v1' }), 401);
      assert.equal(await get(p, { 'x-cm-internal': SECRET }), 200);
    }
    for (const x of ['/a/photo/full', '/by-payment/tr_1', '/a']) assert.equal(await get('/model-intake/runtime' + x), 401);
  } finally { await app.close(); }
  await new ContentService(prisma).listStrings('nl');
  assert.deepEqual(where.NOT, { key: { startsWith: 'cm.internal.' } });
});
