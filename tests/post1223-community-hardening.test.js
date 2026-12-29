'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LEGACY_CLIENT_ID = 'post1223-legacy-client.example.invalid';
const UNIFIED_CLIENT_ID = 'post1223-unified-client.example.invalid';
const UNIFIED_CLIENT_SECRET = 'post1223-unified-secret';
process.env.ANTIGRAVITY_GOOGLE_CLIENT_ID = LEGACY_CLIENT_ID;
process.env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET = 'post1223-legacy-secret';
process.env.ANTIGRAVITY_UNIFIED_CLIENT_ID = UNIFIED_CLIENT_ID;
process.env.ANTIGRAVITY_UNIFIED_CLIENT_SECRET = UNIFIED_CLIENT_SECRET;

const {
  FLEXIBLE_API_SCOPE,
  AICODE_SCOPE,
  UNIFIED_BUSINESS_SCOPES,
  UNIFIED_CONSUMER_SCOPES,
  UNIFIED_SCOPE_REFUSAL_ERRORS,
  ACCOUNT_TRACK_HEADER,
  ACCOUNT_TRACK_CONSUMER,
  ACCOUNT_TRACK_BUSINESS,
  accountTrackFor,
  unifiedRefreshScopeFor,
  hasAICodeScope,
  isUnifiedOAuthScopeRefusal,
  isCloudCodeV1InternalUrl,
  isTrustedGoogleCloudCodeUrl,
  validateDynamicOnboardingOrigin,
  applyAccountTrackHeader,
  stripAccountTrackOnUntrustedRedirect,
  buildOAuthRefreshForm
} = require('../src/oauth-clients');
const { OAuthFlow } = require('../src/oauth-flow');
const { LocalAgyAuthProvider } = require('../src/local-agy-auth');
const { AccountStore } = require('../src/account-store');
const { AccountPool, reconcilePoolCooldownDetails } = require('../src/account-pool');
const { QuotaManager, hasClaudeQuotaSignal, inferAdminTier } = require('../src/quota-manager');
const {
  DAILY_BASE_URL,
  DEFAULT_BASE_URL,
  DirectAntigravityProvider,
  allowsDummyThoughtSignature,
  buildDirectRequest,
  ensureToolSignatures,
  stripCrossFamilyThoughtSignatures,
  usageFrom
} = require('../src/direct-provider');
const {
  newState,
  contentFingerprint,
  recordResponse,
  isServerSideToolPart,
  isReplayInvalidationError,
  invalidateSessionReplayEntries
} = require('../src/agy-session-state');
const {
  assertToolSchemaDepth,
  MAX_TOOL_DEFINITION_DEPTH,
  SchemaContractError
} = require('../src/schema-contract');
const { cleanToolSchema } = require('../src/legacy-tool-schema');
const {
  normalizeAnthropic,
  anthropicResponse,
  finalizeModelResult
} = require('../src/protocol');
const {
  beginSse,
  createAnthropicTextEmitter,
  emitAnthropicStreamError
} = require('../src/sse-emitters');
const {
  SessionManager,
  extractAntigravitySystemInstructionConversationId
} = require('../src/session-manager');
const { clientError, cooldownSeconds } = require('../src/client-error');

const NOOP_PERMISSIONS = { directory() {}, file() {}, preserveOwner() {} };

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    }
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' }
  });
}

function makeFakeRes() {
  const chunks = [];
  const headers = {};
  const res = {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    statusCode: 0,
    writeHead(status, hdrs = {}) {
      this.statusCode = status;
      this.headersSent = true;
      Object.assign(headers, hdrs);
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk) chunks.push(String(chunk));
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    },
    body: () => chunks.join(''),
    headers
  };
  return res;
}

// =============================================================================
// Item A: CLIProxyAPI 2ce2c93 (#9280) + e87fbc6 + 76f546d
// =============================================================================
test('Item A.1: Unified OAuth refresh scopes, all 8 refusal codes, and buildOAuthRefreshForm', () => {
  assert.equal(UNIFIED_CONSUMER_SCOPES.length, 6);
  assert.equal(UNIFIED_BUSINESS_SCOPES.length, 5);
  assert.equal(hasAICodeScope(UNIFIED_CONSUMER_SCOPES.join(' ')), true);
  assert.equal(hasAICodeScope(UNIFIED_BUSINESS_SCOPES.join(' ')), false);

  // Consumer default vs business track vs aicodeScopeGranted=false
  assert.equal(unifiedRefreshScopeFor({ oauthClient: 'unified' }), UNIFIED_CONSUMER_SCOPES.join(' '));
  assert.equal(unifiedRefreshScopeFor({ oauthClient: 'unified', accountTrack: 'business' }), UNIFIED_BUSINESS_SCOPES.join(' '));
  assert.equal(unifiedRefreshScopeFor({ oauthClient: 'unified', aicodeScopeGranted: false }), UNIFIED_BUSINESS_SCOPES.join(' '));
  assert.equal(unifiedRefreshScopeFor({ oauthClient: 'consumer' }), '');

  assert.equal(accountTrackFor({ oauthClient: 'unified' }), ACCOUNT_TRACK_CONSUMER);
  assert.equal(accountTrackFor({ oauthClient: 'unified', accountTrack: 'business' }), ACCOUNT_TRACK_BUSINESS);
  assert.equal(accountTrackFor({ oauthClient: 'unified', aicodeScopeGranted: false }), ACCOUNT_TRACK_BUSINESS);
  assert.equal(accountTrackFor({ oauthClient: 'consumer' }), '');

  // buildOAuthRefreshForm sends explicit scope for Unified, omits for legacy consumer
  const unifiedForm = buildOAuthRefreshForm('rt-u', { oauthClient: 'unified' });
  assert.equal(unifiedForm.get('scope'), UNIFIED_CONSUMER_SCOPES.join(' '));
  const bizForm = buildOAuthRefreshForm('rt-b', { oauthClient: 'unified', accountTrack: 'business' });
  assert.equal(bizForm.get('scope'), UNIFIED_BUSINESS_SCOPES.join(' '));
  const legacyForm = buildOAuthRefreshForm('rt-c', { oauthClient: 'consumer' });
  assert.equal(legacyForm.get('scope'), null);

  // Verify all exact 8 Google OAuth scope/policy refusal codes (HTTP 400 and 403)
  const expected8 = [
    'org_internal',
    'access_denied',
    'invalid_scope',
    'policy_enforced',
    'restricted_client',
    'access_not_configured',
    'admin_policy_enforced',
    'insufficient_scope_authorize'
  ];
  assert.equal(UNIFIED_SCOPE_REFUSAL_ERRORS.size, 8);
  for (const code of expected8) {
    assert.equal(isUnifiedOAuthScopeRefusal(400, JSON.stringify({ error: code })), true, `400 ${code}`);
    assert.equal(isUnifiedOAuthScopeRefusal(403, JSON.stringify({ error: code.toUpperCase() })), true, `403 ${code}`);
    assert.equal(isUnifiedOAuthScopeRefusal(500, JSON.stringify({ error: code })), false, `500 must not match ${code}`);
    assert.equal(isUnifiedOAuthScopeRefusal(200, JSON.stringify({ error: code })), false, `200 must not match ${code}`);
  }
  assert.equal(isUnifiedOAuthScopeRefusal(400, JSON.stringify({ error: 'invalid_grant' })), false);
  assert.equal(isUnifiedOAuthScopeRefusal(400, 'not-json'), false);
});

test('Item A.2: OAuthFlow unified login falls back to 5-scope business set on scope refusal and attaches Account-Track on dynamic onboarding + LRO polls', async () => {
  const tokenForms = [];
  const cloudCodeReqs = [];
  const dynamicSandbox = 'https://cloudcode-pa.sandbox.googleapis.com';

  const fetchImpl = async (url, options = {}) => {
    const target = String(url);
    const headers = Object.fromEntries(Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const bodyText = options.body ? String(options.body) : '';
    if (target.includes('/token')) {
      const form = new URLSearchParams(bodyText);
      tokenForms.push(form);
      if (tokenForms.length === 1) {
        return new Response(JSON.stringify({
          access_token: 'narrow-at',
          refresh_token: 'unified-rt',
          expires_in: 3600,
          scope: FLEXIBLE_API_SCOPE
        }), { status: 200 });
      }
      if (tokenForms.length === 2) {
        // Refuse 6-scope consumer set with org policy refusal
        return new Response(JSON.stringify({
          error: 'admin_policy_enforced',
          error_description: 'aicode scope blocked by org admin'
        }), { status: 403 });
      }
      // Accept 5-scope business set and omit scope per RFC 6749 §5.1
      return new Response(JSON.stringify({
        access_token: 'business-at',
        expires_in: 3600
      }), { status: 200 });
    }
    if (target.includes('/userinfo')) {
      return new Response(JSON.stringify({ id: 'sub-biz', email: 'biz@corp.example' }), { status: 200 });
    }
    if (target.includes(':loadCodeAssist')) {
      cloudCodeReqs.push({ method: options.method || 'GET', url: target, track: headers['x-aicode-account-track'] || '' });
      return new Response(JSON.stringify({
        allowedTiers: [{ id: 'free-tier', isDefault: true }],
        endpointUrl: `${dynamicSandbox}:443/`
      }), { status: 200 });
    }
    if (target.includes(':onboardUser')) {
      cloudCodeReqs.push({ method: options.method || 'GET', url: target, track: headers['x-aicode-account-track'] || '' });
      return new Response(JSON.stringify({ done: false, name: 'operations/onboard-1' }), { status: 200 });
    }
    if (target.includes('/v1internal/operations/onboard-1')) {
      cloudCodeReqs.push({ method: options.method || 'GET', url: target, track: headers['x-aicode-account-track'] || '' });
      return new Response(JSON.stringify({ done: true, response: { cloudaicompanionProject: 'proj-biz-1' } }), { status: 200 });
    }
    throw new Error(`unexpected url: ${target}`);
  };

  const flow = new OAuthFlow({
    fetchImpl,
    oauthClient: 'unified',
    openBrowserImpl: async () => false,
    onboardPollMs: 1,
    timeoutMs: 3000
  });
  const account = await flow.start({
    onReady: ({ url }) => {
      const parsed = new URL(url);
      flow.submit(`${parsed.searchParams.get('redirect_uri')}?code=biz-code&state=${parsed.searchParams.get('state')}`);
    }
  });

  assert.equal(tokenForms.length, 3);
  assert.equal(tokenForms[1].get('scope'), UNIFIED_CONSUMER_SCOPES.join(' '));
  assert.equal(tokenForms[2].get('scope'), UNIFIED_BUSINESS_SCOPES.join(' '));
  assert.equal(account.accessToken, 'business-at');
  assert.equal(account.accountTrack, ACCOUNT_TRACK_BUSINESS);
  assert.equal(account.aicodeScopeGranted, false);
  assert.equal(account.scope, UNIFIED_BUSINESS_SCOPES.join(' '));
  assert.equal(account.projectId, 'proj-biz-1');

  // Verify loadCodeAssist, dynamic onboardUser, and dynamic LRO poll all carried X-Aicode-Account-Track: business
  assert.equal(cloudCodeReqs.length, 3);
  assert.equal(cloudCodeReqs[0].track, 'business');
  assert.equal(cloudCodeReqs[1].url, `${dynamicSandbox}/v1internal:onboardUser`);
  assert.equal(cloudCodeReqs[1].track, 'business');
  assert.equal(cloudCodeReqs[2].url, `${dynamicSandbox}/v1internal/operations/onboard-1`);
  assert.equal(cloudCodeReqs[2].track, 'business');

  // Spoofed onboarding endpointUrl is rejected
  assert.equal(validateDynamicOnboardingOrigin('https://cloudcode-pa.sandbox.googleapis.com.example.com'), '');
  assert.equal(validateDynamicOnboardingOrigin('https://cloudcode-pa-eu.googleapis.com'), 'https://cloudcode-pa-eu.googleapis.com');
});

test('Item A.3: LocalAgyAuthProvider & DirectAntigravityProvider refresh send explicit scopes and fall back on refusal; Account-Track guards configured proxy vs untrusted redirects', async () => {
  // 1. LocalAgyAuthProvider refresh fallback
  const localScopes = [];
  const localAuth = new LocalAgyAuthProvider({
    clientCredentials: [{ clientId: UNIFIED_CLIENT_ID, clientSecret: UNIFIED_CLIENT_SECRET }],
    useKeychain: false,
    authFile: '__test__',
    fetchImpl: async (_url, opts) => {
      const form = new URLSearchParams(String(opts.body));
      localScopes.push(form.get('scope'));
      if (localScopes.length === 1) {
        return new Response(JSON.stringify({ error: 'invalid_scope' }), { status: 400 });
      }
      return new Response(JSON.stringify({ access_token: 'biz-refreshed', expires_in: 3600 }), { status: 200 });
    }
  });
  localAuth.last = {
    accessToken: 'expired',
    refreshToken: 'rt-1',
    expiry: new Date('2020-01-01T00:00:00Z'),
    oauthClient: 'unified'
  };
  const refreshed = await localAuth.refresh(undefined, 'rt-1');
  assert.deepEqual(localScopes, [UNIFIED_CONSUMER_SCOPES.join(' '), UNIFIED_BUSINESS_SCOPES.join(' ')]);
  assert.equal(refreshed.accessToken, 'biz-refreshed');
  assert.equal(refreshed.accountTrack, ACCOUNT_TRACK_BUSINESS);
  assert.equal(refreshed.aicodeScopeGranted, false);

  // 2. Account-Track trusted origin & redirect guard (e87fbc6)
  const proxyOrigin = 'https://proxy.example.com:8443';
  assert.equal(isCloudCodeV1InternalUrl(`${proxyOrigin}/v1internal:generateContent`), false, 'unconfigured proxy must not receive track');
  assert.equal(isCloudCodeV1InternalUrl(`${proxyOrigin}/v1internal:generateContent`, { trustedOrigin: proxyOrigin }), true, 'configured proxy receives track');
  assert.equal(isCloudCodeV1InternalUrl('http://127.0.0.1:8090/v1internal:generateContent', { trustedOrigin: 'http://127.0.0.1:8090' }), true, 'loopback proxy allowed');
  assert.equal(isCloudCodeV1InternalUrl('http://proxy.example.com/v1internal:generateContent', { trustedOrigin: 'http://proxy.example.com' }), false, 'insecure remote http rejected');
  assert.equal(isCloudCodeV1InternalUrl(`${proxyOrigin}/v1internal/%2e%2e/v1alpha:rpc`, { trustedOrigin: proxyOrigin }), false, 'path traversal rejected');
  assert.equal(isCloudCodeV1InternalUrl('https://aicode.googleapis.com/v1internal:rpc', { trustedOrigin: 'https://aicode.googleapis.com' }), false, 'AICode host always rejected');

  // Configured proxy works on initial request via DirectAntigravityProvider.cloudCodeHeaders
  const provider = new DirectAntigravityProvider({
    baseUrl: proxyOrigin,
    oauthClient: 'unified',
    accessToken: 'tok',
    localAuth: { isConfigured: () => false, load: () => ({ oauthClient: 'unified', accountTrack: 'business' }) }
  });
  const initialHeaders = provider.cloudCodeHeaders('tok', {}, `${proxyOrigin}/v1internal:generateContent`);
  assert.equal(initialHeaders[ACCOUNT_TRACK_HEADER], 'business');

  // Redirect guard keeps ONLY Google Cloud Code HTTPS hosts as trusted redirect targets
  const h1 = applyAccountTrackHeader({}, 'business', `${proxyOrigin}/v1internal:generateContent`, { trustedOrigin: proxyOrigin });
  assert.equal(h1[ACCOUNT_TRACK_HEADER], 'business');
  stripAccountTrackOnUntrustedRedirect(h1, 'https://cloudcode-pa.googleapis.com/v1internal:generateContent');
  assert.equal(h1[ACCOUNT_TRACK_HEADER], 'business', 'Google host redirect preserves track');
  assert.equal(isTrustedGoogleCloudCodeUrl(`${proxyOrigin}/v1internal:generateContent`), false);
  stripAccountTrackOnUntrustedRedirect(h1, `${proxyOrigin}/v1internal:generateContent`);
  assert.equal(h1[ACCOUNT_TRACK_HEADER], undefined, 'configured proxy is NOT trusted as a redirect target');
  const h2 = { [ACCOUNT_TRACK_HEADER]: 'consumer' };
  stripAccountTrackOnUntrustedRedirect(h2, 'https://evil.example.com/v1internal:generateContent');
  assert.equal(h2[ACCOUNT_TRACK_HEADER], undefined, 'untrusted redirect strips track');
});

// =============================================================================
// Item B: CLIProxyAPI 3fd0027 (#9372) + 8dbe34f + sub2api 7821cc6
// =============================================================================
test('Item B.1: isolates server-side toolCall/toolResponse signatures from functionCall replay and invalidates cache on 400 tool-type mismatch', async () => {
  assert.equal(isServerSideToolPart({ toolCall: { id: 'tc1' }, thoughtSignature: 'sig-tc' }), true);
  assert.equal(isServerSideToolPart({ tool_call: { id: 'tc1' } }), true);
  assert.equal(isServerSideToolPart({ toolResponse: { id: 'tc1' }, thoughtSignature: 'sig-tr' }), true);
  assert.equal(isServerSideToolPart({ tool_response: { id: 'tc1' } }), true);
  assert.equal(isServerSideToolPart({ functionCall: { id: 'fc1', name: 'shell', args: {} } }), false);

  // contentFingerprint ignores server-side tool parts
  const baseContent = { role: 'model', parts: [{ functionCall: { id: 'fc1', name: 'shell', args: { cmd: 'ls' } } }] };
  const withServerTool = {
    role: 'model',
    parts: [
      { toolCall: { id: 'tc1', toolType: 'GOOGLE_SEARCH_WEB' }, thoughtSignature: 'server-sig-1' },
      { functionCall: { id: 'fc1', name: 'shell', args: { cmd: 'ls' } } },
      { toolResponse: { id: 'tc1', response: {} }, thoughtSignature: 'server-sig-2' }
    ]
  };
  assert.equal(contentFingerprint(withServerTool), contentFingerprint(baseContent));

  // recordResponse strips server-side tool parts so their signatures never enter replay cache
  const st = newState('owner', 'key');
  recordResponse(st, [{ role: 'user', parts: [{ text: 'hi' }] }], 'gemini-4-neon-high', withServerTool);
  const stored = Object.values(st.responses)[0];
  assert.equal(stored.content.parts.some(isServerSideToolPart), false);
  assert.equal(stored.content.parts.length, 1);

  // Upstream response interleaving toolCall/toolResponse with thoughtSignature + unsigned functionCall
  // must NOT leak server-side tool signature onto functionCall or textSignature
  const provider = new DirectAntigravityProvider({
    accessToken: 'tok',
    projectId: 'proj',
    maxRetries: 0,
    localAuth: { isConfigured: () => false, load: () => ({ sourcePath: 'managed-account:b1' }) },
    sessionStore: {
      directory: '',
      transact: async (_o, _s, _sig, cb) => cb(st, () => {})
    },
    fetchImpl: async (_url, init) => {
      const sent = JSON.parse(String(init?.body || '{}'));
      const decl = sent?.request?.tools?.[0]?.functionDeclarations?.[0];
      const wireName = decl?.name || 'check_kernel';
      const required = Array.isArray(decl?.parameters?.required) ? decl.parameters.required : [];
      const props = decl?.parameters?.properties || {};
      const wireArgs = Object.hasOwn(props, 'argumentsJson')
        ? { argumentsJson: JSON.stringify({ cmd: 'uname -r' }) }
        : { cmd: 'uname -r' };
      if (required.includes('toolSummary') || Object.hasOwn(props, 'toolSummary')) {
        wireArgs.toolSummary = 'inspect kernel version';
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [
              { toolCall: { id: 'call_744', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['test'] } }, thoughtSignature: 'srv-sig-call' },
              { functionCall: { id: 'call_687', name: wireName, args: wireArgs } },
              { toolResponse: { id: 'call_744', toolType: 'GOOGLE_SEARCH_WEB', response: { results: [] } }, thoughtSignature: 'srv-sig-resp' }
            ]
          },
          finishReason: 'STOP'
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const result = await provider.send({
    protocol: 'responses',
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'search and run' }] }],
    tools: [{ name: 'check_kernel', description: 'inspect kernel version', schema: { type: 'object', properties: { cmd: { type: 'string' } } } }]
  }, 'gemini-4-neon-high', { sessionId: 'sess-b1' });
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].id, 'call_687');
  assert.equal(result.toolCalls[0].thoughtSignature, undefined, 'server-side tool signature must NOT bind to functionCall');

  // 400 tool-type mismatch / signature error invalidates cached replay entries
  assert.equal(isReplayInvalidationError(400, '{"error":{"message":"Function call does not match with tool call context"}}'), true);
  assert.equal(isReplayInvalidationError(400, '{"error":{"message":"Invalid thoughtSignature"}}'), true);
  assert.equal(isReplayInvalidationError(400, '{"error":{"message":"bad json"}}'), false);
  assert.equal(isReplayInvalidationError(500, 'thoughtSignature'), false);

  assert.ok(Object.keys(st.responses).length > 0);
  const removed = invalidateSessionReplayEntries(st);
  assert.equal(removed, true);
  assert.equal(Object.keys(st.responses).length, 0);
});

test('Item B.2 & B.3: sibling functionCalls never get bypass sentinel while valid sibling Gemini signatures & Claude thought signatures are preserved', () => {
  // 8dbe34f: parallel functionCalls -> only FIRST gets fallback sentinel; sibling bypass sentinel is stripped; valid sibling Gemini signature is preserved
  const contents = [{
    role: 'model',
    parts: [
      { functionCall: { id: 'c1', name: 'tool_a', args: {} } },
      { functionCall: { id: 'c2', name: 'tool_b', args: {} }, thoughtSignature: 'skip_thought_signature_validator' },
      { functionCall: { id: 'c3', name: 'tool_c', args: {} }, thoughtSignature: 'real-gemini-sibling-sig-xyz' }
    ]
  }];
  ensureToolSignatures(contents, 'gemini-helium-high');
  assert.equal(contents[0].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  assert.equal(contents[0].parts[1].thoughtSignature, undefined, 'redundant sibling bypass sentinel must be stripped');
  assert.equal(contents[0].parts[2].thoughtSignature, 'real-gemini-sibling-sig-xyz', 'valid sibling Gemini signature must be preserved');

  // 7821cc6: Claude models never accept dummy Gemini sentinel and preserve genuine Claude thought signatures
  assert.equal(allowsDummyThoughtSignature('claude-opus-5-6-high'), false);
  assert.equal(allowsDummyThoughtSignature('gemini-4-hydrogen-high'), true);

  const claudeContents = [{
    role: 'model',
    parts: [
      { text: 'plan', thought: true, thoughtSignature: 'claude-real-sig-1' },
      { functionCall: { id: 'toolu_1', name: 'read_file', args: { path: 'README.md' } }, thoughtSignature: 'claude-real-sig-2' }
    ]
  }];
  stripCrossFamilyThoughtSignatures(claudeContents, 'claude-opus-5-6-high', { previousModel: 'claude-sonnet-5-6-high' });
  ensureToolSignatures(claudeContents, 'claude-opus-5-6-high');
  assert.equal(claudeContents[0].parts[0].thoughtSignature, 'claude-real-sig-1');
  assert.equal(claudeContents[0].parts[1].thoughtSignature, 'claude-real-sig-2');
  assert.equal(JSON.stringify(claudeContents).includes('skip_thought_signature_validator'), false);
});

// =============================================================================
// Item C: sub2api 5b41ffb (Free accounts prefer daily endpoint)
// =============================================================================
test('Item C: Free and paid accounts prefer daily-cloudcode-pa.googleapis.com with cloudcode-pa fallback', () => {
  const provider = new DirectAntigravityProvider({
    localAuth: { isConfigured: () => false, load: () => ({ authMethod: 'consumer' }) }
  });
  assert.deepEqual(provider.baseUrls(), [DAILY_BASE_URL, DEFAULT_BASE_URL]);
  assert.equal(DAILY_BASE_URL, 'https://daily-cloudcode-pa.googleapis.com');

  const custom = new DirectAntigravityProvider({ baseUrl: 'https://custom-proxy.example.com/' });
  assert.deepEqual(custom.baseUrls(), ['https://custom-proxy.example.com']);
});

// =============================================================================
// Item D: antigravity-claude-proxy d208770, 2a30fea (#440), 85821fb (#441), e732890 (#439)
// =============================================================================
test('Item D.1: caps tool schema nesting depth at 128 levels up front (400) and cleans schemas in single pass', () => {
  assert.equal(MAX_TOOL_DEFINITION_DEPTH, 128);

  let deep = { type: 'string' };
  for (let i = 0; i < MAX_TOOL_DEFINITION_DEPTH + 10; i += 1) {
    deep = { type: 'object', properties: { child: deep } };
  }
  assert.throws(
    () => assertToolSchemaDepth([{ name: 'deep_tool', input_schema: deep }]),
    (err) => err instanceof SchemaContractError && err.status === 400 && err.code === 'invalid_tool_schema'
  );
  // Also enforced up front in normalizeAnthropic
  assert.throws(
    () => normalizeAnthropic({
      model: 'claude-opus-5-6-high',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'deep_tool', input_schema: deep }]
    }),
    (err) => err.status === 400 && err.code === 'invalid_tool_schema'
  );

  // Single-pass cleaning preserves nested enum without duplicating description hints
  const nestedEnum = {
    type: 'object',
    properties: {
      a: {
        type: 'object',
        properties: {
          mode: { type: 'string', description: 'Select mode', enum: ['fast', 'slow'] }
        }
      }
    }
  };
  const cleaned = cleanToolSchema(nestedEnum);
  assert.equal(cleaned.properties.a.properties.mode.description, 'Select mode');
  assert.deepEqual(cleaned.properties.a.properties.mode.enum, ['fast', 'slow']);
});

test('Item D.2: flushes trailing SSE decoder and line buffer on clean EOF without trailing newline (#440)', async () => {
  const payload = 'data: ' + JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ text: 'héllo ✓' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 }
    }
  });
  const bytes = new TextEncoder().encode(payload);
  const splitAt = bytes.length - 4; // inside multi-byte UTF-8 checkmark, NO trailing newline!

  for (const model of ['gemini-3.8-flash-high', 'gemini-4-hydrogen-high']) {
    const provider = new DirectAntigravityProvider({
      accessToken: 'tok',
      projectId: 'proj',
      maxRetries: 0,
      localAuth: { isConfigured: () => false, load: () => ({ sourcePath: `managed-account:eof-${model}` }) },
      sessionStore: { directory: '', transact: async (_o, _s, _sig, cb) => cb(newState('o', 'k'), () => {}) },
      fetchImpl: async () => sseResponse([bytes.slice(0, splitAt), bytes.slice(splitAt)])
    });
    const out = await provider.send({
      protocol: 'anthropic',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      tools: []
    }, model, { sessionId: `eof-${model}` });
    assert.equal(out.text, 'héllo ✓', model);
    assert.equal(out.finishReason, 'STOP', model);
    assert.equal(out.usage.input_tokens, 10, model);
    assert.equal(out.usage.output_tokens, 4, model);
  }
});

test('Item D.3 & D.4: maps content filter finishReasons and promptFeedback.blockReason to Anthropic refusal; preserves tool_result is_error on Gemini', async () => {
  const filterReasons = ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION'];
  for (const reason of filterReasons) {
    const resp = anthropicResponse('gemini-4-hydrogen-high', { text: '', toolCalls: [], finishReason: reason, usage: {} });
    assert.equal(resp.stop_reason, 'refusal', `finishReason=${reason}`);
  }
  const blockedResp = anthropicResponse('gemini-4-hydrogen-high', { text: '', toolCalls: [], promptBlockReason: 'PROHIBITED_CONTENT', usage: {} });
  assert.equal(blockedResp.stop_reason, 'refusal');

  // Streaming filtered empty reply still emits message_start + message_delta(stop_reason=refusal) + message_stop
  const res = makeFakeRes();
  const emitter = createAnthropicTextEmitter(res, 'gemini-4-hydrogen-high');
  emitter.finish(blockedResp);
  const rawSse = res.body();
  assert.match(rawSse, /event: message_start/);
  assert.match(rawSse, /"stop_reason":"refusal"/);
  assert.match(rawSse, /event: message_stop/);

  // Structured output lets refusal through without throwing invalid_structured_output
  const normalizedStructured = normalizeAnthropic({
    model: 'gemini-4-hydrogen-high',
    messages: [{ role: 'user', content: 'hi' }],
    output_format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } }
  });
  const finalized = finalizeModelResult(normalizedStructured, { text: '', toolCalls: [], finishReason: 'SAFETY', usage: {} });
  assert.equal(finalized.finishReason, 'SAFETY');

  // D.4: tool_result is_error: true produces distinct error payload for Gemini models
  const prevContract = process.env.ANTIGRAVITY_TOOL_CONTRACT;
  process.env.ANTIGRAVITY_TOOL_CONTRACT = 'legacy';
  try {
    const makeToolReq = (isError) => buildDirectRequest(normalizeAnthropic({
      model: 'gemini-4-hydrogen-high',
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'false' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: isError, content: 'command failed' }] }
      ]
    }), 'gemini-4-hydrogen-high', 'proj', 'sess');
    const errReq = makeToolReq(true);
    const okReq = makeToolReq(false);
    const errOut = errReq.request.contents.at(-1).parts[0].functionResponse.response;
    const okOut = okReq.request.contents.at(-1).parts[0].functionResponse.response;
    assert.notDeepEqual(errOut, okOut);
    assert.match(String(errOut.output), /Encountered error in tool execution: command failed/);
  } finally {
    if (prevContract === undefined) delete process.env.ANTIGRAVITY_TOOL_CONTRACT;
    else process.env.ANTIGRAVITY_TOOL_CONTRACT = prevContract;
  }
});

// =============================================================================
// Item E: sub2api 7156419, 519d618; CLIProxyAPI a78e23b (#9313), a0d7e29 (#9365)
// =============================================================================
test('Item E.1 & E.2: Anthropic SSE stream error emits single event: error frame; cumulative usage (camelCase & snake_case) preserved on message_delta', async () => {
  // E.1a: error after beginSse keepalive ping
  const res1 = makeFakeRes();
  const stopPing = beginSse(res1);
  stopPing();
  const ok1 = emitAnthropicStreamError(res1, Object.assign(new Error('Upstream exploded'), { status: 502, code: 'direct_upstream_error' }));
  const ok2 = emitAnthropicStreamError(res1, Object.assign(new Error('Second error ignored'), { status: 502, code: 'direct_upstream_error' }));
  assert.equal(ok1, true);
  assert.equal(ok2, false, 'second error must never be double-emitted');
  const body1 = res1.body();
  assert.equal((body1.match(/event: error\n/g) || []).length, 1);
  assert.match(body1, /event: error\ndata: \{"type":"error","error":\{/);
  assert.equal(res1.writableEnded, true);

  // E.1b: error mid-stream after text_delta via emitter.fail()
  const res2 = makeFakeRes();
  const emitter = createAnthropicTextEmitter(res2, 'claude-opus-5-6-high');
  emitter.onDelta('partial ');
  emitter.fail(Object.assign(new Error('Stream dropped'), { status: 502, code: 'upstream_read_error' }));
  emitter.onDelta('late delta ignored');
  emitter.finish({ content: [{ type: 'text', text: 'late finish ignored' }], stop_reason: 'end_turn', usage: {} });
  const body2 = res2.body();
  assert.match(body2, /event: content_block_delta/);
  assert.equal((body2.match(/event: error\n/g) || []).length, 1);
  assert.doesNotMatch(body2, /late delta ignored|late finish ignored/);

  // E.2: cumulative usage across partial frames (including snake_case usage_metadata)
  const chunk1 = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'hi' }] } }], usage_metadata: { prompt_token_count: 100, cached_content_token_count: 20 } } })}\n\n`;
  const chunk2 = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '!' }] }, finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 45 } } })}\n\n`;
  const provider = new DirectAntigravityProvider({
    accessToken: 'tok',
    projectId: 'proj',
    maxRetries: 0,
    localAuth: { isConfigured: () => false, load: () => ({ sourcePath: 'managed-account:usage-e2' }) },
    sessionStore: { directory: '', transact: async (_o, _s, _sig, cb) => cb(newState('o', 'k'), () => {}) },
    fetchImpl: async () => sseResponse([chunk1, chunk2])
  });
  const out = await provider.send({
    protocol: 'anthropic',
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: []
  }, 'gemini-4-hydrogen-high', { sessionId: 'sess-e2' });
  const anth = anthropicResponse('gemini-4-hydrogen-high', out);
  assert.deepEqual(anth.usage, {
    input_tokens: 80,
    output_tokens: 45,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 20
  });
  const res3 = makeFakeRes();
  const em3 = createAnthropicTextEmitter(res3, 'gemini-4-hydrogen-high');
  em3.onDelta('hi');
  em3.finish(anth);
  const deltaFrame = res3.body().split('\n\n').find((f) => f.startsWith('event: message_delta'));
  assert.ok(deltaFrame);
  const deltaJson = JSON.parse(deltaFrame.split('data: ')[1]);
  assert.deepEqual(deltaJson.usage, anth.usage);

  // Direct usageFrom check for snake_case
  assert.deepEqual(usageFrom({ usage_metadata: { prompt_token_count: 50, candidates_token_count: 12, thoughts_token_count: 8, cached_content_token_count: 10 } }, { partial: true }), {
    input_tokens: 50,
    output_tokens: 12,
    thinking_tokens: 8,
    cache_read_tokens: 10
  });
});

test('Item E.3: extracts verified official Antigravity CLI <user_information> triplet as session-affinity fallback (#9313)', () => {
  const uuid1 = '719b1cd4-4dae-42ce-99fd-f779c348ccd8';
  const uuid2 = '22222222-2222-2222-2222-222222222222';

  // Windows CRLF & mixed case
  const winPayload = {
    systemInstruction: {
      parts: [{
        text: 'You are Antigravity.\r\n<user_information>\r\n'
          + 'App Data Directory: C:\\Users\\dev\\.gemini\\antigravity-cli\r\n'
          + `Conversation ID: ${uuid1.toUpperCase()}\r\n`
          + `Artifact Directory Path: C:\\Users\\dev\\.gemini\\antigravity-cli\\BRAIN\\${uuid1}\\\r\n`
          + '</user_information>'
      }]
    }
  };
  assert.equal(extractAntigravitySystemInstructionConversationId(winPayload), uuid1);

  // Last valid triplet wins over earlier quoted example
  const multiTripletPayload = {
    system: 'Example:\nApp Data Directory: /ex\nConversation ID: 11111111-1111-1111-1111-111111111111\n'
      + 'Artifact Directory Path: /ex/brain/11111111-1111-1111-1111-111111111111\n'
      + 'filler\n'.repeat(25)
      + `<user_information>\nApp Data Directory: /real\nConversation ID: ${uuid2}\nArtifact Directory Path: /real/brain/${uuid2}/\n</user_information>`
  };
  assert.equal(extractAntigravitySystemInstructionConversationId(multiTripletPayload), uuid2);

  // Rejection cases: missing fields, mismatched UUID, non-UUID, missing separator before brain, >20-line span, empty reset
  const rejectPayloads = [
    { system: `Conversation ID: ${uuid1}\nArtifact Directory Path: /a/brain/${uuid1}` },
    { system: `App Data Directory: /a\nConversation ID: ${uuid1}` },
    { system: `App Data Directory: /a\nConversation ID: ${uuid1}\nArtifact Directory Path: /a/brain/${uuid2}` },
    { system: 'App Data Directory: /a\nConversation ID: not-a-uuid\nArtifact Directory Path: /a/brain/not-a-uuid' },
    { system: `App Data Directory: /a\nConversation ID: ${uuid1}\nArtifact Directory Path: /a/mybrain/${uuid1}` },
    { system: `App Data Directory: /a\n${'gap\n'.repeat(21)}Conversation ID: ${uuid1}\nArtifact Directory Path: /a/brain/${uuid1}` },
    { system: `App Data Directory: /stale\nApp Data Directory:   \nConversation ID: ${uuid1}\nArtifact Directory Path: /stale/brain/${uuid1}` }
  ];
  for (const bad of rejectPayloads) {
    assert.equal(extractAntigravitySystemInstructionConversationId(bad), '', `expected reject for ${bad.system.slice(0, 60)}`);
  }

  // SessionManager fallback vs explicit transport header precedence
  const sm = new SessionManager();
  const reqNoHeaders = { headers: { 'user-agent': 'agy-cli/1.6.4' }, socket: { remoteAddress: '127.0.0.1' } };
  const idA = sm.resolveIdentity(reqNoHeaders, winPayload, { messages: [{ role: 'user', text: 'turn 1' }] });
  const idB = sm.resolveIdentity(reqNoHeaders, winPayload, { messages: [{ role: 'user', text: 'different first message' }] });
  assert.equal(idA.sessionId, idB.sessionId, 'same verified triplet keeps stable sessionId even when messages change');
  assert.equal(idA.routingKey, idB.routingKey, 'same verified triplet keeps stable routingKey');
  assert.equal(idA.sessionSource, 'antigravity_system_instruction');
  assert.equal(idA.affinitySource, 'antigravity_system_instruction');
  assert.equal(idA.reuseConversation, true);

  // Explicit transport header overrides systemInstruction fallback
  const reqWithHeader = { headers: { 'user-agent': 'agy-cli/1.6.4', 'x-session-id': 'explicit-hdr-1' }, socket: { remoteAddress: '127.0.0.1' } };
  const idExplicit = sm.resolveIdentity(reqWithHeader, winPayload, { messages: [{ role: 'user', text: 'turn 1' }] });
  assert.equal(idExplicit.sessionSource, 'explicit');
  assert.notEqual(idExplicit.sessionId, idA.sessionId);
});

test('Item E.4: pool-wide 429 cooldown aligns Retry-After, resets_in_seconds, and resets_at with earliest recovering account (#9365)', async (t) => {
  const dir = makeTempDir(t, 'agy-pool-9365-');
  const store = new AccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const aShort = store.save({ email: 'short@example.com', accessToken: 't1', refreshToken: 'r1' });
  const aLong = store.save({ email: 'long@example.com', accessToken: 't2', refreshToken: 'r2' });

  const nowMs = Date.UTC(2026, 11, 29, 10, 0, 0);
  const shortWaitMs = 8 * 60_000; // 8 minutes
  const longWaitMs = 4 * 60 * 60_000; // 4 hours

  process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
  const pool = new AccountPool({
    store,
    stateFile: path.join(dir, 'state', 'account-pool.json'),
    now: () => nowMs,
    fallbackProvider: {},
    providerFactory: (account) => ({
      listModels: async () => ['gemini-4-hydrogen-high'],
      modelCatalog: () => ['gemini-4-hydrogen-high'],
      modelInfo: () => ({}),
      send: async () => {
        if (account.id === aLong.id) {
          const err = new Error('The usage limit has been reached');
          err.status = 429;
          err.code = 'direct_upstream_error';
          err.retryAfterMs = longWaitMs;
          err.accountRateLimit = true;
          err.details = JSON.stringify({
            error: {
              type: 'usage_limit_reached',
              message: 'The usage limit has been reached',
              resets_at: Math.ceil((nowMs + longWaitMs) / 1000),
              resets_in_seconds: Math.ceil(longWaitMs / 1000)
            }
          });
          throw err;
        }
        throw new Error('short account should already be in cooldown');
      }
    })
  });
  t.after(() => pool.stop());

  // Mark both accounts as supporting the model and put aShort into an 8-minute cooldown
  for (const entry of pool.entries.values()) {
    entry.supportedModels = new Set(['gemini-4-hydrogen-high']);
    entry.modelCatalogChecked = true;
  }
  pool.rebuildModelSupporters();
  pool.modelCatalogsReady = true;
  pool.entries.get(aShort.id).modelCooldowns.set('gemini-4-hydrogen-high', { until: nowMs + shortWaitMs });

  let caught;
  try {
    await pool.sendOnce({ protocol: 'chat', messages: [{ role: 'user', text: 'hi' }], tools: [] }, 'gemini-4-hydrogen-high', { sessionId: 's-9365' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected pool-wide 429 error');
  assert.equal(caught.status, 429);
  // Must align to aShort's 8-minute recovery (480s), NOT aLong's 4-hour 429 (14400s)!
  assert.equal(caught.retryAfterMs, shortWaitMs);
  assert.equal(cooldownSeconds(caught), 480);
  const projected = clientError(caught);
  assert.equal(projected.resets_in_seconds, 480);
  assert.equal(projected.resets_at, Math.ceil((nowMs + shortWaitMs) / 1000));

  // Embedded JSON body fields were also reconciled to earliest pool deadline
  const parsedDetails = JSON.parse(caught.details);
  assert.equal(parsedDetails.error.resets_in_seconds, 480);
  assert.equal(parsedDetails.error.resets_at, Math.ceil((nowMs + shortWaitMs) / 1000));

  // Direct unit check on reconcilePoolCooldownDetails for root quota error
  const rootBody = JSON.stringify({ type: 'usage_limit_reached', resets_at: 9999999999, resets_in_seconds: 99999 });
  const rewritten = JSON.parse(reconcilePoolCooldownDetails(rootBody, nowMs + 60_000, nowMs));
  assert.equal(rewritten.resets_in_seconds, 60);
  assert.equal(rewritten.resets_at, Math.ceil((nowMs + 60_000) / 1000));
});

// =============================================================================
// Bonus: hasClaudeQuotaSignal + Workspace/Plus synergy (no Windows ACL friction)
// =============================================================================
test('QuotaManager hasClaudeQuotaSignal integrates cleanly with Workspace/Plus inference', async (t) => {
  assert.equal(hasClaudeQuotaSignal({ models: { 'claude-opus-5-6-high': { remainingFraction: 0 } } }), true);
  assert.equal(hasClaudeQuotaSignal({ models: { 'gemini-helium-medium': { remainingFraction: 1 } } }), false);
  assert.equal(inferAdminTier('g1-pro-tier', 'trialPro', { models: { 'claude-opus-5-6-high': { remainingFraction: 0 } } }), 'paidPro');
  assert.equal(inferAdminTier('g1-pro-tier', 'paidPro', { models: { 'gemini-helium-medium': { remainingFraction: 1 } } }), 'trialPro');
  assert.equal(inferAdminTier('ws-enterprise-tier', '', { isWorkspaceUser: true, models: { 'gemini-helium-medium': { remainingFraction: 1 } } }), 'paidPro');
  assert.equal(inferAdminTier('g1-plus-tier', '', { models: { 'gemini-helium-medium': { remainingFraction: 1 } } }), 'paidPro');

  const dir = makeTempDir(t, 'agy-qm-synergy-');
  const store = new AccountStore({ configDir: dir, permissions: NOOP_PERMISSIONS });
  const proPaid = store.save({ email: 'pro-paid@example.com', accessToken: 't1', refreshToken: 'r1', adminTier: 'trialPro' });
  const proTrial = store.save({ email: 'pro-trial@example.com', accessToken: 't2', refreshToken: 'r2', adminTier: 'paidPro' });
  const wsAcc = store.save({ email: 'ws@corp.example', accessToken: 't3', refreshToken: 'r3', adminTier: '' });

  process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK = '1';
  const pool = new AccountPool({
    store,
    stateFile: path.join(dir, 'state', 'account-pool.json'),
    fallbackProvider: {},
    providerFactory: (account) => ({
      baseUrls: () => ['https://daily-cloudcode-pa.googleapis.com'],
      userAgent: 'test',
      access: async () => 'tok',
      fetchImpl: async (url) => {
        if (url.endsWith(':loadCodeAssist')) {
          if (account.email === 'ws@corp.example') {
            return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'ws-standard-tier' }, isWorkspaceUser: true }) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { id: 'g1-pro-tier' } }) };
        }
        if (url.endsWith(':fetchAvailableModels')) {
          const models = account.email === 'pro-paid@example.com'
            ? { 'claude-opus-5-6-high': { quotaInfo: { remainingFraction: 1 } }, 'gemini-helium-medium': { quotaInfo: { remainingFraction: 1 } } }
            : { 'gemini-helium-medium': { quotaInfo: { remainingFraction: 1 } } };
          return { ok: true, status: 200, text: async () => JSON.stringify({ models }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ groups: [] }) };
      },
      listModels: async () => [],
      modelInfo: () => ({})
    })
  });
  t.after(() => pool.stop());

  const qm = new QuotaManager({ configDir: dir, accountPool: pool });
  pool.quotaManager = qm;
  await qm.recheckPlans();

  const statusById = Object.fromEntries(pool.status().map((x) => [x.id, x]));
  assert.equal(statusById[proPaid.id].adminTier, 'paidPro');
  assert.equal(statusById[proTrial.id].adminTier, 'trialPro');
  assert.equal(statusById[wsAcc.id].adminTier, 'paidPro');
});
