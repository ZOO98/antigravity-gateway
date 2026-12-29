'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FLEXIBLE_API_SCOPE,
  AICODE_SCOPE,
  UNIFIED_CONSUMER_SCOPES,
  ACCOUNT_TRACK_HEADER,
  ACCOUNT_TRACK_CONSUMER,
  isUnifiedOAuthAccount,
  accountTrackFor,
  isCloudCodeV1InternalHost,
  isCloudCodeV1InternalUrl,
  hasRequiredAntigravityScopes
} = require('../src/oauth-clients');
const LEGACY_CLIENT_ID = 'test-legacy-client-id.example.invalid';
const UNIFIED_CLIENT_ID = 'test-unified-client-id.example.invalid';
const UNIFIED_CLIENT_SECRET = 'test-unified-client-secret';
process.env.ANTIGRAVITY_GOOGLE_CLIENT_ID = LEGACY_CLIENT_ID;
process.env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET = 'test-legacy-client-secret';
process.env.ANTIGRAVITY_UNIFIED_CLIENT_ID = UNIFIED_CLIENT_ID;
process.env.ANTIGRAVITY_UNIFIED_CLIENT_SECRET = UNIFIED_CLIENT_SECRET;
const { OAuthFlow } = require('../src/oauth-flow');
const { AccountStore, ADMIN_TIERS } = require('../src/account-store');
const { ManagedAccountAuthProvider } = require('../src/managed-account-auth');
const { DirectAntigravityProvider } = require('../src/direct-provider');
const { AccountPool, tierPolicyForModel, isTosHealthEntry } = require('../src/account-pool');
const { QuotaManager, creditSnapshot, planFamily, inferAdminTier, synthesizeGroupsFromModels } = require('../src/quota-manager');
const { CAPTURED_MODELS, resolveModelConfiguration, requiresToolSignature } = require('../src/antigravity-model-config');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Unified OAuth metadata detection, AccountStore persistence, and trusted host/URL predicates', (t) => {
  assert.equal(isUnifiedOAuthAccount({ oauthClient: 'unified' }), true);
  assert.equal(isUnifiedOAuthAccount({ oauth_client: 'unified' }), true);
  assert.equal(isUnifiedOAuthAccount({ unified: true }), true);
  assert.equal(isUnifiedOAuthAccount({ clientId: UNIFIED_CLIENT_ID }), true);
  assert.equal(isUnifiedOAuthAccount({ oauthClient: 'consumer' }), false);
  assert.equal(isUnifiedOAuthAccount({ clientId: LEGACY_CLIENT_ID }), false);
  assert.equal(isUnifiedOAuthAccount({}), false);

  assert.equal(accountTrackFor({ oauthClient: 'unified' }), ACCOUNT_TRACK_CONSUMER);
  assert.equal(accountTrackFor({ oauthClient: 'consumer' }), '');

  assert.equal(isCloudCodeV1InternalHost('daily-cloudcode-pa.googleapis.com'), true);
  assert.equal(isCloudCodeV1InternalHost('cloudcode-pa.googleapis.com'), true);
  assert.equal(isCloudCodeV1InternalHost('evil.example.com'), false);
  assert.equal(isCloudCodeV1InternalUrl('https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'), true);
  assert.equal(isCloudCodeV1InternalUrl('https://aicode.googleapis.com/v1internal:fetchQuotaStatus'), false);
  assert.equal(isCloudCodeV1InternalUrl('https://oauth2.googleapis.com/token'), false);

  assert.equal(hasRequiredAntigravityScopes('https://www.googleapis.com/auth/flexible-api'), false);
  assert.equal(hasRequiredAntigravityScopes('https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email'), true);

  const dir = makeTempDir(t, 'agy-unified-store-');
  const store = new AccountStore({ configDir: dir });
  const importedUnified = store.save({ email: 'u@example.com', accessToken: 'a1', refreshToken: 'r1', unified: true });
  const legacyConsumer = store.save({ email: 'c@example.com', accessToken: 'a2', refreshToken: 'r2', clientId: LEGACY_CLIENT_ID });
  const list = store.list();
  assert.equal(list.find((a) => a.id === importedUnified.id).oauthClient, 'unified');
  assert.equal(list.find((a) => a.id === legacyConsumer.id).oauthClient, 'consumer');
});

test('OAuthFlow unified mode uses flexible-api + PKCE S256, broad-refresh fallback on narrow scope, and X-Aicode-Account-Track only on v1internal', async () => {
  const requests = [];
  let tokenCall = 0;
  let observedChallenge = '';
  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const bodyText = options.body ? String(options.body) : '';
    requests.push({ url: target, headers, body: bodyText });
    if (target.includes('/token')) {
      tokenCall += 1;
      const form = new URLSearchParams(bodyText);
      assert.equal(form.get('client_id'), UNIFIED_CLIENT_ID);
      assert.equal(form.get('client_secret'), UNIFIED_CLIENT_SECRET);
      assert.equal(headers['x-aicode-account-track'], undefined);
      if (tokenCall === 1) {
        assert.equal(form.get('grant_type'), 'authorization_code');
        const verifier = form.get('code_verifier');
        const expectedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        assert.equal(expectedChallenge, observedChallenge);
        // Simulate narrow flexible-api scope returned by initial code exchange
        return new Response(JSON.stringify({
          access_token: 'narrow-access',
          refresh_token: 'unified-refresh',
          expires_in: 3600,
          scope: FLEXIBLE_API_SCOPE
        }), { status: 200 });
      }
      // Second call must be automatic broad refresh with explicit consumer scopes (CLIProxyAPI #9280)
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'unified-refresh');
      assert.equal(form.get('scope'), UNIFIED_CONSUMER_SCOPES.join(' '));
      return new Response(JSON.stringify({
        access_token: 'broad-access',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/aicode'
      }), { status: 200 });
    }
    if (target.includes('/userinfo')) {
      assert.equal(headers.authorization, 'Bearer broad-access');
      assert.equal(headers['x-aicode-account-track'], undefined);
      return new Response(JSON.stringify({ id: 'sub-unified', email: 'unified@example.com' }), { status: 200 });
    }
    if (target.includes('/v1internal:loadCodeAssist')) {
      assert.equal(headers.authorization, 'Bearer broad-access');
      assert.equal(headers['x-aicode-account-track'], 'consumer');
      return new Response(JSON.stringify({ cloudaicompanionProject: { id: 'aicode-consumers' } }), { status: 200 });
    }
    throw new Error(`unexpected url: ${target}`);
  };

  const flow = new OAuthFlow({
    fetchImpl,
    oauthClient: 'unified',
    openBrowserImpl: async () => false,
    timeoutMs: 3000
  });
  const account = await flow.start({
    onReady: ({ url }) => {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('client_id'), UNIFIED_CLIENT_ID);
      assert.equal(parsed.searchParams.get('scope'), FLEXIBLE_API_SCOPE);
      assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
      observedChallenge = parsed.searchParams.get('code_challenge');
      assert.ok(observedChallenge);
      const redirect = parsed.searchParams.get('redirect_uri');
      const state = parsed.searchParams.get('state');
      flow.submit(`${redirect}?code=unified-code-123&state=${state}`);
    }
  });

  assert.equal(tokenCall, 2);
  assert.equal(account.oauthClient, 'unified');
  assert.equal(account.clientId, UNIFIED_CLIENT_ID);
  assert.equal(account.accessToken, 'broad-access');
  assert.equal(account.projectId, 'aicode-consumers');
});

test('Unified credentials select Unified OAuth client on refresh/aicode exchange and attach X-Aicode-Account-Track on v1internal while legacy consumer omits it', async (t) => {
  const dir = makeTempDir(t, 'agy-dual-client-');
  const store = new AccountStore({ configDir: dir });
  const unifiedAccount = store.save({
    email: 'unified@example.com',
    accessToken: 'expired-u',
    refreshToken: 'rt-u',
    expiresAt: '2020-01-01T00:00:00.000Z',
    projectId: 'aicode-consumers',
    oauthClient: 'unified'
  });
  const consumerAccount = store.save({
    email: 'legacy@example.com',
    accessToken: 'valid-c',
    refreshToken: 'rt-c',
    expiresAt: '2099-01-01T00:00:00.000Z',
    projectId: 'legacy-proj',
    clientId: LEGACY_CLIENT_ID,
    clientSecret: 'legacy-secret',
    oauthClient: 'consumer'
  });

  const seenUnified = [];
  const unifiedFetch = async (url, options = {}) => {
    const target = String(url);
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = options.body ? String(options.body) : '';
    seenUnified.push({ url: target, headers, body });
    if (target.includes('/token')) {
      const form = new URLSearchParams(body);
      assert.equal(form.get('client_id'), UNIFIED_CLIENT_ID);
      assert.equal(form.get('client_secret'), UNIFIED_CLIENT_SECRET);
      assert.equal(headers['x-aicode-account-track'], undefined);
      const isAICode = form.get('scope') === AICODE_SCOPE;
      return new Response(JSON.stringify({ access_token: isAICode ? 'aicode-tok' : 'fresh-u-tok', expires_in: 3600 }), { status: 200 });
    }
    if (target.includes(':fetchAvailableModels')) {
      return new Response(JSON.stringify({ models: { 'gemini-helium-medium': { quotaInfo: { remainingFraction: 0.9 } } } }), { status: 200 });
    }
    if (target.includes(':retrieveUserQuotaSummary')) {
      return new Response(JSON.stringify({ groups: [] }), { status: 200 });
    }
    if (target.includes(':loadCodeAssist')) {
      return new Response(JSON.stringify({ paidTier: { id: 'g1-plus-tier' } }), { status: 200 });
    }
    if (target.includes(':streamGenerateContent')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`unexpected unified url: ${target}`);
  };

  const unifiedProvider = new DirectAntigravityProvider({
    fetchImpl: unifiedFetch,
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    localAuth: new ManagedAccountAuthProvider({ account: unifiedAccount, store, fetchImpl: unifiedFetch }),
    sessionStore: { directory: '', transact: async (_o, _s, _sig, cb) => cb({ version: 2, cascadeId: crypto.randomUUID(), trajectoryId: crypto.randomUUID(), requestIndex: 0, at: Date.now(), responses: {} }, () => {}) }
  });

  // Downscoped aicode exchange uses Unified client + aicode scope
  const aicodeTok = await unifiedProvider.exchangeAICodeToken();
  assert.equal(aicodeTok, 'aicode-tok');

  // Probe, listModels, streamGenerateContent, and QuotaManager calls all carry X-Aicode-Account-Track: consumer
  await unifiedProvider.probeAuthentication();
  await unifiedProvider.send({ protocol: 'chat', model: 'gemini-helium-medium', system: '', messages: [{ role: 'user', text: 'hi', parts: [{ type: 'text', text: 'hi' }] }], tools: [] }, 'gemini-helium-medium');

  const qm = new QuotaManager({
    configDir: dir,
    accountPool: {
      hasManagedAccounts: () => true,
      entries: new Map([[unifiedAccount.id, { account: unifiedAccount, provider: unifiedProvider, healthState: 'available' }]]),
      isAccountHealthy: () => true
    }
  });
  await qm.refresh();

  const v1Calls = seenUnified.filter((c) => c.url.includes('/v1internal:'));
  assert.ok(v1Calls.length >= 4);
  for (const call of v1Calls) {
    assert.equal(call.headers[ACCOUNT_TRACK_HEADER.toLowerCase()], 'consumer', `expected track header on ${call.url}`);
  }
  const tokenCalls = seenUnified.filter((c) => c.url.includes('/token'));
  assert.ok(tokenCalls.length >= 2);
  for (const call of tokenCalls) {
    assert.equal(call.headers[ACCOUNT_TRACK_HEADER.toLowerCase()], undefined);
  }

  // Legacy consumer account must NEVER attach X-Aicode-Account-Track
  const seenLegacy = [];
  const legacyFetch = async (url, options = {}) => {
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    seenLegacy.push({ url: String(url), headers });
    return new Response(JSON.stringify({ models: {} }), { status: 200 });
  };
  const legacyProvider = new DirectAntigravityProvider({
    fetchImpl: legacyFetch,
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com',
    localAuth: new ManagedAccountAuthProvider({ account: consumerAccount, store, fetchImpl: legacyFetch })
  });
  await legacyProvider.probeAuthentication();
  assert.equal(seenLegacy.length, 1);
  assert.equal(seenLegacy[0].headers['x-aicode-account-track'], undefined);
});

test('g1-plus-tier, Workspace ws-*/isWorkspaceUser, gemini-helium routing & metadata preserve 5-tier ADMIN_TIERS', (t) => {
  // ZOO98's 5-tier ADMIN_TIERS must remain strictly unchanged
  assert.deepEqual([...ADMIN_TIERS], ['', 'ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free']);

  // g1-plus-tier (Google AI Plus) -> paidPro when unannotated/free, preserves paidPro/trialPro
  assert.equal(planFamily('g1-plus-tier'), 'plus');
  assert.equal(inferAdminTier('g1-plus-tier', ''), 'paidPro');
  assert.equal(inferAdminTier('g1-plus-tier', 'free'), 'paidPro');
  assert.equal(inferAdminTier('g1-plus-tier', 'paidPro'), 'paidPro');
  assert.equal(inferAdminTier('g1-plus-tier', 'trialPro'), 'trialPro');

  // Workspace (ws-* and isWorkspaceUser) -> preserves raw ws-* in snapshot.plan, maps to paid family
  const wsSnap = creditSnapshot({ paidTier: { id: 'ws-enterprise-tier' }, isWorkspaceUser: true });
  assert.equal(wsSnap.plan, 'ws-enterprise-tier');
  assert.equal(wsSnap.isWorkspaceUser, true);
  assert.equal(planFamily('ws-enterprise-tier'), 'workspace');
  assert.equal(planFamily('', { isWorkspaceUser: true }), 'workspace');
  assert.equal(inferAdminTier('ws-enterprise-tier', ''), 'paidPro');
  assert.equal(inferAdminTier('ws-standard-tier', 'free'), 'paidPro');
  assert.equal(inferAdminTier('ws-standard-tier', 'ultra20x'), 'ultra20x');
  assert.equal(inferAdminTier('free-tier', '', { isWorkspaceUser: true }), 'paidPro');

  // synthesizeGroupsFromModels maps gemini-helium to gemini group
  const groups = synthesizeGroupsFromModels({
    'gemini-helium': { remainingFraction: 0.6, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() },
    'gemini-helium-high': { remainingFraction: 0.4, resetTime: new Date(Date.now() + 3 * 24 * 3600_000).toISOString() }
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, 'gemini');
  assert.equal(groups[0].buckets.find((b) => b.window === '5h').remainingFraction, 0.6);
  assert.equal(groups[0].buckets.find((b) => b.window === 'weekly').remainingFraction, 0.4);

  // tierPolicyForModel routes gemini-helium family to HYDROGEN_TIERS (trialPro/free)
  for (const slug of ['gemini-helium', 'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh']) {
    const policy = tierPolicyForModel(slug);
    assert.equal(policy.kind, 'hydrogen', `expected hydrogen policy for ${slug}`);
    assert.equal(policy.tiers.has('trialPro'), true);
    assert.equal(policy.tiers.has('free'), true);
    assert.equal(policy.tiers.has('paidPro'), false);
    assert.ok(CAPTURED_MODELS[slug], `expected CAPTURED_MODELS metadata for ${slug}`);
    assert.equal(requiresToolSignature(slug), true);
  }

  // Claude Opus/Sonnet 5.6 metadata present and routed to premium
  for (const slug of ['claude-opus-5-6-low', 'claude-opus-5-6-medium', 'claude-opus-5-6-high', 'claude-sonnet-5-6-low', 'claude-sonnet-5-6-medium', 'claude-sonnet-5-6-high']) {
    assert.equal(tierPolicyForModel(slug).kind, 'premium');
    const resolved = resolveModelConfiguration(slug);
    assert.equal(resolved.profile.maxOutputTokens, 128000);
    assert.ok(resolved.thinkingConfig);
  }

  // AccountPool routes gemini-helium-high to trialPro/free over paidPro/ultra20x
  const dir = makeTempDir(t, 'agy-helium-pool-');
  const store = new AccountStore({ configDir: dir });
  store.save({ email: 'paid@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'paidPro' });
  store.save({ email: 'trial@example.com', accessToken: 't2', refreshToken: 'r2', adminTier: 'trialPro' });
  store.save({ email: 'free@example.com', accessToken: 't3', refreshToken: 'r3', adminTier: 'free' });
  process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
  const pool = new AccountPool({
    store,
    stateFile: path.join(dir, 'state', 'account-pool.json'),
    fallbackProvider: {},
    providerFactory: () => ({ listModels: async () => [], modelInfo: () => ({}) })
  });
  t.after(() => pool.stop());
  for (const entry of pool.entries.values()) {
    entry.supportedModels = new Set(['gemini-helium', 'gemini-helium-high', 'claude-opus-5-6-high']);
  }
  pool.rebuildModelSupporters();
  assert.deepEqual(pool.eligible('gemini-helium-high').map((e) => e.account.adminTier).sort(), ['free', 'trialPro']);
  assert.deepEqual(pool.eligible('gemini-helium').map((e) => e.account.adminTier).sort(), ['free', 'trialPro']);
  assert.deepEqual(pool.eligible('claude-opus-5-6-high').map((e) => e.account.adminTier).sort(), ['paidPro']);
});

test('QuotaManager staggered periodic refresh spreads usable accounts evenly, skips disabled/unhealthy, and cleans up on stop', async (t) => {
  const dir = makeTempDir(t, 'agy-stagger-');
  const refreshed = [];
  const entries = new Map([
    ['a1', { account: { id: 'a1', email: '1@e.com', enabled: true }, healthState: 'available', provider: { access: async () => 't', baseUrls: () => ['https://x.test'], userAgent: 'u', fetchImpl: async () => { refreshed.push('a1'); return new Response('{}', { status: 200 }); } } }],
    ['a2', { account: { id: 'a2', email: '2@e.com', enabled: true }, healthState: 'available', provider: { access: async () => 't', baseUrls: () => ['https://x.test'], userAgent: 'u', fetchImpl: async () => { refreshed.push('a2'); return new Response('{}', { status: 200 }); } } }],
    ['a3', { account: { id: 'a3', email: '3@e.com', enabled: false }, healthState: 'available', provider: { access: async () => 't', baseUrls: () => ['https://x.test'], userAgent: 'u', fetchImpl: async () => { refreshed.push('a3'); return new Response('{}', { status: 200 }); } } }],
    ['a4', { account: { id: 'a4', email: '4@e.com', enabled: true }, healthState: 'access_denied', provider: { access: async () => 't', baseUrls: () => ['https://x.test'], userAgent: 'u', fetchImpl: async () => { refreshed.push('a4'); return new Response('{}', { status: 200 }); } } }],
    ['a5', { account: { id: 'a5', email: '5@e.com', enabled: false, keepaliveOnly: true }, healthState: 'available', provider: { access: async () => 't', baseUrls: () => ['https://x.test'], userAgent: 'u', fetchImpl: async () => { refreshed.push('a5'); return new Response('{}', { status: 200 }); } } }]
  ]);
  const accountPool = {
    hasManagedAccounts: () => true,
    entries,
    isAccountHealthy: (entry) => entry.healthState === 'available'
  };
  const qm = new QuotaManager({
    configDir: dir,
    accountPool,
    intervalMs: 1000,
    random: () => 0.5
  });
  t.after(() => qm.stop());

  const scheduled = qm.scheduleStaggeredRefresh();
  // Only a1, a2, a5 (keepaliveOnly) are usable; disabled a3 and TOS-banned a4 are skipped
  assert.deepEqual(scheduled.map((s) => s.accountId), ['a1', 'a2', 'a5']);
  assert.ok(scheduled[0].delayMs < scheduled[1].delayMs, 'accounts must be staggered across the window');
  assert.ok(scheduled[1].delayMs < scheduled[2].delayMs, 'accounts must be staggered across the window');
  assert.ok(scheduled[2].delayMs < 1000, 'all staggered slots fit within interval');
  assert.equal(qm.staggerTimers.size, 3);

  qm.stop();
  assert.equal(qm.staggerTimers.size, 0);
});

test('TOS ban hardening classifies 2.38+ contact-support errors and never clears access_denied without explicit inference recheck', async (t) => {
  const dir = makeTempDir(t, 'agy-tos-harden-');
  const store = new AccountStore({ configDir: dir });
  const acc = store.save({ email: 'restricted@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'paidPro' });
  process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
  let modelsToReturn = [];
  let inferenceShouldSucceed = false;
  let inferenceCalls = 0;

  const pool = new AccountPool({
    store,
    stateFile: path.join(dir, 'state', 'account-pool.json'),
    fallbackProvider: {},
    providerFactory: () => ({
      probeAuthentication: async () => ({ ok: true }),
      listModels: async () => modelsToReturn,
      send: async () => {
        inferenceCalls += 1;
        if (!inferenceShouldSucceed) {
          throw Object.assign(new Error('Your account has been restricted. Please contact support.'), { status: 403 });
        }
        return { text: 'OK' };
      },
      modelInfo: () => ({})
    })
  });
  t.after(() => pool.stop());

  const entry = pool.entries.get(acc.id);
  // 2.38+ "contact support" error even without HTTP 403 status classifies as account/access_denied
  const observed = pool.observeAccountFailure(entry, {
    status: 400,
    message: 'This account is not eligible for service. Please contact Google support.'
  }, { source: 'generation' });
  assert.equal(observed, true);
  assert.equal(entry.healthState, 'access_denied');
  assert.equal(isTosHealthEntry(entry), true);

  // Normal quota refresh / model discovery / keepalive MUST NOT clear access_denied
  assert.equal(pool.clearAccountIssue(entry, { source: 'quota_full_refresh' }), false);
  assert.equal(pool.clearAccountIssue(entry, { source: 'model_discovery' }), false);
  assert.equal(pool.clearAccountIssue(entry, { source: 'keepalive' }), false);
  assert.equal(entry.healthState, 'access_denied');

  // Explicit recheckAccount with empty model list (no real inference probe possible) MUST NOT clear access_denied
  modelsToReturn = [];
  await assert.rejects(pool.recheckAccount(acc.id), /tos_inference_probe_required|真实推理探针/);
  assert.equal(entry.healthState, 'access_denied');
  assert.equal(inferenceCalls, 0);

  // Explicit recheckAccount where inference still fails 403 MUST NOT clear access_denied
  modelsToReturn = ['gemini-2.5-flash'];
  inferenceShouldSucceed = false;
  await assert.rejects(pool.recheckAccount(acc.id), /contact support/i);
  assert.equal(entry.healthState, 'access_denied');
  assert.equal(inferenceCalls, 1);

  // Explicit recheckAccount / runTosAutoRecheck with real passing inference probe DOES recover
  inferenceShouldSucceed = true;
  const out = await pool.runTosAutoRecheck({ force: true });
  assert.equal(out.checked.length, 1);
  assert.equal(out.checked[0].recovered, true);
  assert.equal(entry.healthState, 'available');
  assert.equal(inferenceCalls, 2);
});
