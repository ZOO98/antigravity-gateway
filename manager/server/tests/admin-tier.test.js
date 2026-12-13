'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { registerAccountRoutes } = require('../src/routes/accounts');

test('manager stores independent labels and limits writes to admins', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-labels-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.AGY_MANAGER_DATA_DIR = dir;
  process.env.AGY_SESSION_SECRET = 'synthetic-label-test-only';
  const notes = require('../src/notes');
  const routes = {};
  const app = { get: (url, fn) => { routes[url] = fn; }, patch: (url, fn) => { routes[url] = fn; }, post() {}, put() {}, delete() {} };
  const row = { id: 'sample', accountType: 'existing', quota: { plan: 'free' } };
  let calls = 0;
  registerAccountRoutes(app, {
    gateway: { getAccounts: async () => ({ items: [row] }), adminRequest: async () => { calls++; } },
    requireAdmin: (req) => req.admin && { username: 'admin' }, requireUser: () => ({}),
    fail: (_, status, code) => ({ status, code }), gatewayFail: (_, err) => { throw err; },
    auditWrite() {}, notes
  });
  const patch = (body, admin = true) => routes['/admin/api/accounts/:id']({ params: { id: row.id }, body, admin });
  const get = async () => (await routes['/admin/api/accounts']({})).data.items[0];
  assert.equal((await get()).adminTier, '');
  await patch({ adminTier: 'trialPro' }, false);
  assert.deepEqual(notes.all(), {});
  for (const adminTier of ['unknown', [], null, 1, {}]) {
    assert.equal((await patch({ adminTier, enabled: true })).status, 400);
  }
  await patch({ note: 'test note' });
  const oldTime = (await get()).noteUpdatedAt;
  for (const adminTier of ['ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free']) {
    assert.equal((await patch({ adminTier })).ok, true);
    assert.deepEqual(await get(), { ...row, adminTier, note: 'test note', noteUpdatedAt: oldTime });
  }
  await patch({ note: '' });
  assert.equal((await get()).adminTier, 'free');
  await patch({ adminTier: '' });
  assert.deepEqual(notes.all(), {});
  await patch({ adminTier: 'paidPro', note: 'retained' });
  await patch({ adminTier: '' });
  assert.equal((await get()).note, 'retained');
  assert.equal(calls, 0);
});

test('plan-recheck route enforces admin role and forwards optional accountIds', async () => {
  const routes = {};
  const app = { get() {}, patch() {}, post: (url, fn) => { routes[url] = fn; }, put() {}, delete() {} };
  const forwarded = [];
  registerAccountRoutes(app, {
    gateway: {
      adminRequest: async (method, url, body) => {
        forwarded.push({ method, url, body });
        return { total: 1, checked: [{ id: 'a1', plan: 'free-tier', tier: 'free', tierChanged: true }], failed: [] };
      }
    },
    requireAdmin: (req) => req.admin && { username: 'admin' },
    requireUser: () => ({}),
    fail: (_, status, code) => ({ status, code }),
    gatewayFail: (_, err) => { throw err; },
    auditWrite() {},
    notes: { all: () => ({}) }
  });
  const handler = routes['/admin/api/accounts/plan-recheck'];
  assert.equal(typeof handler, 'function');
  assert.equal(await handler({ admin: false, body: {} }), undefined);
  const batchRes = await handler({ admin: true, body: {} });
  assert.equal(batchRes.ok, true);
  assert.deepEqual(forwarded[0], { method: 'POST', url: '/_admin/v1/accounts/plan-recheck', body: {} });
  await handler({ admin: true, body: { accountIds: ['a1'] } });
  assert.deepEqual(forwarded[1], { method: 'POST', url: '/_admin/v1/accounts/plan-recheck', body: { accountIds: ['a1'] } });
});
