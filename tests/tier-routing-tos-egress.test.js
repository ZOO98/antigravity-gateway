
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AccountStore, ADMIN_TIERS } = require('../src/account-store');
const { AccountPool, tierPolicyForModel, isTosHealthEntry } = require('../src/account-pool');
const { ProxyManager } = require('../src/proxy-manager');
const { QuotaManager, hasClaudeQuotaSignal, inferAdminTier } = require('../src/quota-manager');

test('tierPolicyForModel splits premium vs hydrogen cleanly', () => {
  assert.equal(tierPolicyForModel('gemini-4-neon-high').kind, 'premium');
  assert.equal(tierPolicyForModel('gemini-4-carbon-medium').kind, 'premium');
  assert.equal(tierPolicyForModel('claude-opus-5-5-high').kind, 'premium');
  assert.equal(tierPolicyForModel('gemini-4-hydrogen-high').kind, 'hydrogen');
  assert.equal(tierPolicyForModel('gemini-4-hydrogen-sonar').kind, 'hydrogen');
  assert.equal(tierPolicyForModel('gemini-3.8-flash-high').kind, 'hydrogen');
  assert.equal(tierPolicyForModel('gemini-3.8-flash-tiered').kind, 'hydrogen');
  assert.equal(tierPolicyForModel('gemini-2.5-flash'), null);
});

test('AccountStore persists adminTier and AccountPool enforces model-to-tier routing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tier-test-'));
  try {
    const store = new AccountStore({ configDir: dir });
    const a1 = store.save({ email: 'paid@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'paidPro' });
    const a2 = store.save({ email: 'ultra@example.com', accessToken: 't2', refreshToken: 'r2', adminTier: 'ultra20x' });
    const a3 = store.save({ email: 'trial@example.com', accessToken: 't3', refreshToken: 'r3', adminTier: 'trialPro' });
    const a4 = store.save({ email: 'free@example.com', accessToken: 't4', refreshToken: 'r4', adminTier: 'free' });
    assert.equal(store.list().find(x => x.id === a1.id).adminTier, 'paidPro');
    assert.equal(ADMIN_TIERS.has('ultra5x'), true);

    process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
    const pool = new AccountPool({
      store,
      stateFile: path.join(dir, 'state', 'account-pool.json'),
      fallbackProvider: {},
      providerFactory: () => ({ listModels: async () => [], modelInfo: () => ({}) })
    });
    for (const entry of pool.entries.values()) {
      entry.supportedModels = new Set(['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'claude-opus-5-5-high']);
    }
    pool.rebuildModelSupporters();

    const hydroCandidates = pool.eligible('gemini-4-hydrogen-high').map(e => e.account.adminTier).sort();
    assert.deepEqual(hydroCandidates, ['free', 'trialPro']);

    const neonCandidates = pool.eligible('gemini-4-neon-high').map(e => e.account.adminTier).sort();
    assert.deepEqual(neonCandidates, ['paidPro', 'ultra20x']);

    const claudeCandidates = pool.eligible('claude-opus-5-5-high').map(e => e.account.adminTier).sort();
    assert.deepEqual(claudeCandidates, ['paidPro', 'ultra20x']);

    pool.updateAccount(a4.id, { adminTier: 'ultra5x' });
    assert.equal(pool.status().find(x => x.id === a4.id).adminTier, 'ultra5x');
    pool.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ProxyManager.randomizeBindings distributes accounts evenly across 4 exits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proxy-rand-'));
  try {
    const pm = new ProxyManager({ configDir: dir });
    pm.upsert({ id: 'hk', name: '香港出口', url: 'http://127.0.0.1:18081/' });
    pm.upsert({ id: 'jp', name: '东京出口', url: 'http://127.0.0.1:18082/' });
    pm.upsert({ id: 'kr', name: '首尔出口', url: 'http://127.0.0.1:18083/' });
    pm.upsert({ id: 'us', name: '俄亥俄出口', url: 'http://127.0.0.1:18084/' });
    const accs = Array.from({ length: 15 }, (_, i) => `acc-${i}`);
    const res = pm.randomizeBindings(accs);
    const vals = Object.values(res.counts).sort((a, b) => a - b);
    assert.deepEqual(vals, [3, 4, 4, 4]);
    assert.equal(Object.keys(res.snapshot.bindings).length, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TOS auto-recheck targets access_denied accounts and clears state on recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tos-test-'));
  try {
    const store = new AccountStore({ configDir: dir });
    const a1 = store.save({ email: 'tos@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'paidPro' });
    process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
    let rechecked = 0;
    const pool = new AccountPool({
      store,
      stateFile: path.join(dir, 'state', 'account-pool.json'),
      fallbackProvider: {},
      providerFactory: () => ({
        probeAuthentication: async () => {},
        listModels: async () => ['gemini-2.5-flash'],
        send: async () => { rechecked++; return { text: 'OK' }; },
        modelInfo: () => ({})
      })
    });
    const entry = pool.entries.get(a1.id);
    entry.healthState = 'access_denied';
    entry.healthReason = 'account_access_denied';
    entry.lastError = '403 TOS_VIOLATION';
    assert.equal(isTosHealthEntry(entry), true);
    const out = await pool.runTosAutoRecheck({ force: true });
    assert.equal(rechecked, 1);
    assert.equal(out.checked.length, 1);
    assert.equal(out.checked[0].recovered, true);
    assert.equal(pool.entries.get(a1.id).healthState, 'available');
    pool.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('keepaliveOnly excludes account from routing while keeping keepalive and TOS recheck active', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-keepalive-test-'));
  try {
    const store = new AccountStore({ configDir: dir });
    const a1 = store.save({ email: 'personal@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'paidPro', keepaliveOnly: true });
    const a2 = store.save({ email: 'pool@example.com', accessToken: 't2', refreshToken: 'r2', adminTier: 'paidPro', keepaliveOnly: false });
    assert.equal(store.list().find(x => x.id === a1.id).keepaliveOnly, true);

    process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
    let probeAuthCalls = 0;
    let recheckSendCalls = 0;
    const pool = new AccountPool({
      store,
      stateFile: path.join(dir, 'state', 'account-pool.json'),
      fallbackProvider: {},
      providerFactory: () => ({
        probeAuthentication: async () => { probeAuthCalls++; },
        listModels: async () => ['gemini-2.5-flash'],
        send: async () => { recheckSendCalls++; return { text: 'OK' }; },
        modelInfo: () => ({})
      })
    });
    for (const entry of pool.entries.values()) {
      entry.supportedModels = new Set(['gemini-4-neon-high', 'gemini-4-hydrogen-high']);
    }
    pool.rebuildModelSupporters();

    // keepaliveOnly account must NEVER be eligible for polling/routing
    const neonIds = pool.eligible('gemini-4-neon-high').map(e => e.account.id);
    assert.deepEqual(neonIds, [a2.id]);
    assert.equal(neonIds.includes(a1.id), false);

    // keepalive tick refreshes auth for keepaliveOnly account
    const tick = await pool.runKeepaliveTick();
    assert.equal(tick.checked.length, 1);
    assert.equal(tick.checked[0].id, a1.id);
    assert.equal(tick.checked[0].ok, true);
    assert.equal(probeAuthCalls, 1);

    // TOS auto-recheck still runs for keepaliveOnly account even if enabled=false
    pool.updateAccount(a1.id, { enabled: false, keepaliveOnly: true });
    const entry1 = pool.entries.get(a1.id);
    entry1.healthState = 'access_denied';
    entry1.lastError = '403 TOS_VIOLATION';
    const tosRes = await pool.runTosAutoRecheck({ force: true });
    assert.equal(tosRes.checked.length, 1);
    assert.equal(tosRes.checked[0].recovered, true);
    assert.equal(recheckSendCalls, 1);
    pool.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inferAdminTier and QuotaManager.recheckPlans/refreshAccount classify paidPro vs trialPro by Claude quota', async () => {
  assert.equal(hasClaudeQuotaSignal({ models: { 'claude-opus-5-5-high': { remainingFraction: 1 } } }), true);
  assert.equal(hasClaudeQuotaSignal({ models: { 'claude-sonnet-5-5-high': { remainingFraction: 0 } } }), true);
  assert.equal(hasClaudeQuotaSignal({ models: { 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), false);
  assert.equal(hasClaudeQuotaSignal({ models: {}, groups: [{ id: '3p', buckets: [{ window: '5h', remainingFraction: 1 }] }] }), true);
  assert.equal(hasClaudeQuotaSignal({ models: {}, groups: [{ id: 'gemini', buckets: [{ window: '5h', remainingFraction: 1 }] }] }), false);
  assert.equal(hasClaudeQuotaSignal({ models: {}, groups: [] }), null);

  assert.equal(inferAdminTier('free-tier', 'trialPro'), 'free');
  assert.equal(inferAdminTier('free-tier', 'paidPro'), 'free');
  // Pro + Claude models => paidPro (even if previously trialPro or free)
  assert.equal(inferAdminTier('g1-pro-tier', 'trialPro', { models: { 'claude-opus-5-5-high': { remainingFraction: 1 }, 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), 'paidPro');
  assert.equal(inferAdminTier('g1-pro-tier', '', { models: { 'claude-sonnet-5-5-medium': { remainingFraction: 0 } } }), 'paidPro');
  // Pro without Claude models => trialPro (even if previously paidPro)
  assert.equal(inferAdminTier('g1-pro-tier', 'paidPro', { models: { 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), 'trialPro');
  assert.equal(inferAdminTier('g1-pro-tier', '', { models: { 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), 'trialPro');
  // Pro without any model/group signal => preserve existing paidPro/trialPro
  assert.equal(inferAdminTier('g1-pro-tier', 'paidPro'), 'paidPro');
  assert.equal(inferAdminTier('g1-pro-tier', 'trialPro'), 'trialPro');
  assert.equal(inferAdminTier('g1-pro-tier', ''), 'trialPro');
  assert.equal(inferAdminTier('g1-pro-tier', 'free'), 'trialPro');
  // Workspace / Plus still work alongside models/groups options
  assert.equal(inferAdminTier('ws-enterprise-tier', '', { isWorkspaceUser: true, models: { 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), 'paidPro');
  assert.equal(inferAdminTier('g1-plus-tier', 'free', { models: { 'gemini-4-hydrogen-high': { remainingFraction: 1 } } }), 'paidPro');
  assert.equal(inferAdminTier('g1-ultra-tier', 'ultra20x'), 'ultra20x');
  assert.equal(inferAdminTier('g1-ultra-tier', 'ultra5x'), 'ultra5x');
  assert.equal(inferAdminTier('g1-ultra-tier', 'paidPro'), 'ultra5x');
  assert.equal(inferAdminTier('', 'paidPro'), 'paidPro');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plan-recheck-'));
  try {
    const store = new AccountStore({ configDir: dir });
    const a1 = store.save({ email: 'paid@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'trialPro' });
    const a2 = store.save({ email: 'expired-trial@example.com', accessToken: 't2', refreshToken: 'r2', adminTier: 'trialPro', enabled: false });
    const a3 = store.save({ email: 'upgraded@example.com', accessToken: 't3', refreshToken: 'r3', adminTier: '' });
    const a4 = store.save({ email: 'broken@example.com', accessToken: 't4', refreshToken: 'r4', adminTier: 'paidPro' });
    const a5 = store.save({ email: 'trial-only@example.com', accessToken: 't5', refreshToken: 'r5', adminTier: 'paidPro' });

    const upstreamByEmail = {
      'paid@example.com': { paidTier: { id: 'g1-pro-tier' } },
      'expired-trial@example.com': { currentTier: { id: 'free-tier' } },
      'upgraded@example.com': { paidTier: { id: 'g1-ultra-tier' } },
      'trial-only@example.com': { paidTier: { id: 'g1-pro-tier' } }
    };
    const modelsByEmail = {
      'paid@example.com': {
        models: {
          'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } },
          'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } }
        }
      },
      'expired-trial@example.com': {
        models: {
          'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } }
        }
      },
      'upgraded@example.com': {
        models: {
          'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } }
        }
      },
      'trial-only@example.com': {
        models: {
          'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } }
        }
      }
    };

    process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
    const pool = new AccountPool({
      store,
      stateFile: path.join(dir, 'state', 'account-pool.json'),
      fallbackProvider: {},
      providerFactory: (account) => ({
        baseUrls: () => ['https://mock.local'],
        userAgent: 'test-agent',
        access: async () => {
          if (account.email === 'broken@example.com') throw new Error('invalid_grant');
          return `tok-${account.id}`;
        },
        fetchImpl: async (url) => {
          if (url.endsWith(':loadCodeAssist')) {
            return { ok: true, status: 200, text: async () => JSON.stringify(upstreamByEmail[account.email]) };
          }
          if (url.endsWith(':fetchAvailableModels')) {
            return { ok: true, status: 200, text: async () => JSON.stringify(modelsByEmail[account.email] || { models: {} }) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ groups: [] }) };
        },
        listModels: async () => [],
        modelInfo: () => ({})
      })
    });
    const qm = new QuotaManager({ configDir: dir, accountPool: pool });
    pool.quotaManager = qm;

    const res = await qm.recheckPlans();
    assert.equal(res.total, 5);
    assert.equal(res.checked.length, 4);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].id, a4.id);

    const byId = Object.fromEntries(pool.status().map((x) => [x.id, x]));
    // Pro with Claude models auto-upgrades trialPro -> paidPro
    assert.equal(byId[a1.id].adminTier, 'paidPro');
    assert.equal(byId[a1.id].planName, 'g1-pro-tier');
    // Paused account is also probed and downgraded to free
    assert.equal(byId[a2.id].adminTier, 'free');
    assert.equal(byId[a2.id].planName, 'free-tier');
    assert.equal(byId[a2.id].enabled, false);
    // Unclassified ultra account is auto-classified as ultra5x
    assert.equal(byId[a3.id].adminTier, 'ultra5x');
    assert.equal(byId[a3.id].planName, 'g1-ultra-tier');
    // Failed account keeps previous tier & health untouched
    assert.equal(byId[a4.id].adminTier, 'paidPro');
    assert.equal(byId[a4.id].healthState, 'available');
    // Pro without Claude models is classified as trialPro
    assert.equal(byId[a5.id].adminTier, 'trialPro');
    assert.equal(byId[a5.id].planName, 'g1-pro-tier');

    // Full quota refresh also auto-syncs tier when Claude access appears later
    modelsByEmail['trial-only@example.com'] = {
      models: {
        'claude-sonnet-5-5-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } },
        'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-12-18T08:00:00Z' } }
      }
    };
    await qm.refreshAccount(a5.id, { force: true, summaryOnly: false });
    assert.equal(pool.status().find((x) => x.id === a5.id).adminTier, 'paidPro');

    // Single-account recheck works too
    upstreamByEmail['paid@example.com'] = { currentTier: { id: 'free-tier' } };
    const single = await qm.recheckPlans({ accountIds: [a1.id] });
    assert.equal(single.total, 1);
    assert.equal(single.checked[0].tierChanged, true);
    assert.equal(pool.status().find((x) => x.id === a1.id).adminTier, 'free');

    pool.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
