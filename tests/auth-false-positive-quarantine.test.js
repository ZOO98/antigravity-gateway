'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AccountStore } = require('../src/account-store');
const { AccountPool, errorCategory, accountHealth } = require('../src/account-pool');
const { DirectAntigravityProvider, DirectProviderError } = require('../src/direct-provider');
const { LocalAgyAuthProvider, LocalAgyAuthError } = require('../src/local-agy-auth');
const { NativeTransportError } = require('../src/agy-native-transport');
const { QuotaManager } = require('../src/quota-manager');

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auth-fp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new AccountStore({ configDir: dir });
}

function sampleAccount(email = 'test@example.com') {
  return {
    email,
    accessToken: 'expired-access-token',
    refreshToken: 'valid-refresh-token',
    expiresAt: '2020-01-01T00:00:00.000Z',
    projectId: 'proj-1',
    clientId: 'test-oauth-client-id.example.invalid',
    clientSecret: 'test-oauth-client-secret-placeholder',
    enabled: true
  };
}

test('network and timeout errors during OAuth refresh are classified as transient, never authentication_error', async () => {
  const cases = [
    new NativeTransportError('native upstream connection failed', 'upstream_network_error'),
    new NativeTransportError('upstream connection timed out', 'upstream_timeout'),
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
  ];

  for (const cause of cases) {
    const localAuth = new LocalAgyAuthProvider({
      authFile: '__test__',
      useKeychain: false,
      clientCredentials: [{ clientId: 'cid', clientSecret: 'csec' }],
      fetchImpl: async () => { throw cause; }
    });
    localAuth.paths = [];
    localAuth.last = {
      accessToken: 'old',
      refreshToken: 'rt',
      expiry: new Date('2020-01-01T00:00:00.000Z')
    };

    const provider = new DirectAntigravityProvider({
      localAuth,
      fetchImpl: async () => { throw cause; }
    });

    let caught;
    try {
      await provider.access();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof DirectProviderError, 'provider.access wraps LocalAgyAuthError in DirectProviderError');
    assert.equal(caught.code, 'local_agy_refresh_failed');
    assert.equal(caught.status, 502);
    assert.ok(caught.details && caught.details.includes(cause.message), `details should preserve root cause: ${caught.details}`);
    assert.equal(errorCategory(caught), 'transient', `expected transient for ${cause.message}`);
  }
});

test('OAuth 5xx responses are transient while OAuth 400 invalid_grant is an account authentication_error', async () => {
  const makeProvider = (status, body) => {
    const localAuth = new LocalAgyAuthProvider({
      authFile: '__test__',
      useKeychain: false,
      clientCredentials: [{ clientId: 'cid', clientSecret: 'csec' }],
      fetchImpl: async () => new Response(JSON.stringify(body), { status })
    });
    localAuth.paths = [];
    localAuth.last = { accessToken: 'old', refreshToken: 'rt', expiry: new Date('2020-01-01T00:00:00.000Z') };
    return new DirectAntigravityProvider({ localAuth });
  };

  for (const status of [500, 502, 503, 504]) {
    let err;
    try { await makeProvider(status, { error: 'server_error' }).access(); } catch (e) { err = e; }
    assert.equal(err.status, status);
    assert.equal(errorCategory(err), 'transient', `OAuth HTTP ${status} must be transient`);
  }

  let err400;
  try {
    await makeProvider(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }).access();
  } catch (e) { err400 = e; }
  assert.equal(err400.status, 400);
  assert.equal(errorCategory(err400), 'account');
  assert.equal(accountHealth(err400).state, 'authentication_error');
  assert.match(err400.details, /expired or revoked/i);
});

test('errorCategory separates bare 502 refresh errors, geo-blocks, proxy 407, AbortError vs TimeoutError', () => {
  // Even without cause or details, a 502 local_agy_refresh_failed must NEVER quarantine
  assert.equal(errorCategory({
    status: 502,
    code: 'local_agy_refresh_failed',
    message: '本地 agy 登录态刷新请求失败。'
  }), 'transient');

  // Geo-blocked proxy exit IP returning 403 is transient, not an account ban
  assert.equal(errorCategory({
    status: 403,
    code: 'direct_upstream_error',
    message: 'Antigravity 上游请求失败：User location is not supported for the API use.'
  }), 'transient');

  // Proxy 407 is transient
  assert.equal(errorCategory({ status: 407, message: 'Proxy Authentication Required' }), 'transient');

  // Caller AbortError is request; internal TimeoutError is transient
  assert.equal(errorCategory(new DOMException('The request was aborted.', 'AbortError')), 'request');
  assert.equal(errorCategory(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'transient');
});

test('model discovery & recheck network refresh failures do not quarantine or overwrite access_denied', async (t) => {
  const store = tempStore(t);
  const acc1 = store.save(sampleAccount('netfail@example.com'));
  const acc2 = store.save(sampleAccount('tos@example.com'));

  const makeRefreshTimeoutError = () => new DirectProviderError('本地 agy 登录态刷新请求失败。', {
    code: 'local_agy_refresh_failed',
    status: 502,
    details: 'upstream connection timed out',
    cause: new LocalAgyAuthError('本地 agy 登录态刷新请求失败。', {
      code: 'local_agy_refresh_failed',
      status: 502,
      details: 'upstream connection timed out',
      cause: new NativeTransportError('upstream connection timed out', 'upstream_timeout')
    })
  });

  const pool = new AccountPool({
    store,
    fallbackProvider: {},
    providerFactory: () => ({
      listModels: async () => { throw makeRefreshTimeoutError(); },
      probeAuthentication: async () => { throw makeRefreshTimeoutError(); },
      modelInfo: () => null
    })
  });
  t.after(() => pool.stop());

  // Model discovery hits 502 refresh timeout -> account stays available!
  await pool.ensureModelCatalogs();
  assert.equal(pool.status().find((a) => a.id === acc1.id).state, 'available');

  // Mark acc2 as TOS access_denied; recheck hits 502 refresh timeout -> stays access_denied (not overwritten to authentication_error)
  const entry2 = pool.entries.get(acc2.id);
  pool.markAccountIssue(entry2, Object.assign(new Error('This service has been disabled in this account for violation of Terms of Service.'), { status: 403 }));
  assert.equal(entry2.healthState, 'access_denied');
  await assert.rejects(pool.recheckAccount(acc2.id), /本地 agy 登录态刷新请求失败/);
  assert.equal(pool.entries.get(acc2.id).healthState, 'access_denied');
});

test('discoverModels retries HTTP 401 once with forceRefresh before failing', async () => {
  let accessCalls = [];
  let modelCalls = 0;
  const provider = new DirectAntigravityProvider({
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    localAuth: {
      isConfigured: () => true,
      load: () => ({ accessToken: 'stale', refreshToken: 'rt', projectId: 'proj-1' }),
      get: async (_signal, opts) => {
        accessCalls.push(Boolean(opts?.forceRefresh));
        return {
          accessToken: opts?.forceRefresh ? 'fresh-token' : 'stale-token',
          refreshToken: 'rt',
          projectId: 'proj-1'
        };
      }
    },
    fetchImpl: async (_url, init) => {
      modelCalls += 1;
      const auth = init.headers.authorization;
      if (auth === 'Bearer stale-token') {
        return new Response(JSON.stringify({ error: { message: 'UNAUTHENTICATED' } }), { status: 401 });
      }
      return new Response(JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Flash' } } }), { status: 200 });
    }
  });

  const models = await provider.discoverModels();
  assert.deepEqual(models, ['gemini-3.8-flash-tiered']);
  assert.deepEqual(accessCalls, [false, true]);
  assert.equal(modelCalls, 2);
});

test('QuotaManager.refreshEntry retries HTTP 401 once with forceRefresh instead of falsely quarantining', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qm-401-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AccountStore({ configDir: dir });
  const acc = store.save(sampleAccount('quota401@example.com'));

  let forceRefreshes = 0;
  const provider = {
    baseUrls: () => ['https://daily-cloudcode-pa.googleapis.com'],
    userAgent: 'test',
    projectRequestBody: () => ({ project: 'proj-1' }),
    access: async (_signal, force) => {
      if (force) { forceRefreshes += 1; return 'fresh-token'; }
      return 'stale-token';
    },
    fetchImpl: async (_url, init) => {
      if (init.headers.authorization === 'Bearer stale-token') {
        return new Response('UNAUTHENTICATED', { status: 401 });
      }
      return new Response(JSON.stringify({
        paidTier: { id: 'free-tier' },
        models: { 'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 1 } } },
        groups: []
      }), { status: 200 });
    }
  };

  const pool = new AccountPool({
    store,
    fallbackProvider: {},
    providerFactory: () => provider
  });
  t.after(() => pool.stop());

  const qm = new QuotaManager({ configDir: dir, accountPool: pool });
  const snap = await qm.refreshAccount(acc.id, { force: true, summaryOnly: false });
  assert.ok(snap, 'quota snapshot should succeed after 401 forceRefresh');
  assert.equal(forceRefreshes, 1);
  assert.equal(pool.status()[0].state, 'available');
});

test('runAuthAutoRecheck recovers authentication_error accounts and backs off hard invalid_grant longer', async (t) => {
  const store = tempStore(t);
  const softAcc = store.save(sampleAccount('soft401@example.com'));
  const hardAcc = store.save(sampleAccount('hardrevoke@example.com'));
  let now = Date.parse('2026-12-31T10:00:00.000Z');
  let recheckIds = [];

  const pool = new AccountPool({
    store,
    fallbackProvider: {},
    now: () => now,
    providerFactory: (record) => ({
      probeAuthentication: async () => {
        recheckIds.push(record.id);
        if (record.id === hardAcc.id) {
          throw new DirectProviderError('本地 agy 登录态刷新失败。', {
            code: 'local_agy_refresh_failed',
            status: 400,
            details: 'Token has been expired or revoked.'
          });
        }
        return { ok: true };
      },
      listModels: async () => ['gemini-3.8-flash-low'],
      send: async () => ({ text: 'OK', toolCalls: [], usage: {} }),
      modelInfo: () => null
    })
  });
  t.after(() => pool.stop());

  pool.markAccountIssue(pool.entries.get(softAcc.id), Object.assign(new Error('UNAUTHENTICATED'), { status: 401 }));
  pool.markAccountIssue(pool.entries.get(hardAcc.id), new DirectProviderError('本地 agy 登录态刷新失败。', {
    code: 'local_agy_refresh_failed',
    status: 400,
    details: 'Token has been expired or revoked.'
  }));
  assert.match(pool.entries.get(hardAcc.id).lastError || pool.health.get(hardAcc.id).lastError, /expired or revoked/i);

  // After 31 minutes: soft 401 is auto-rechecked and recovers; hard invalid_grant waits for 6h cooldown
  now += 31 * 60_000;
  const res1 = await pool.runAuthAutoRecheck();
  assert.deepEqual(recheckIds, [softAcc.id]);
  assert.equal(res1.checked.length, 1);
  assert.equal(res1.checked[0].recovered, true);
  assert.equal(pool.status().find((a) => a.id === softAcc.id).state, 'available');
  assert.equal(pool.status().find((a) => a.id === hardAcc.id).state, 'authentication_error');

  // After 6h total: hard invalid_grant gets one gentle recheck attempt
  now += 6 * 60 * 60_000;
  await pool.runAuthAutoRecheck();
  assert.deepEqual(recheckIds, [softAcc.id, hardAcc.id]);
});
