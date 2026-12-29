'use strict';

// Official Antigravity OAuth client helpers:
// - Legacy Consumer OAuth client (from ANTIGRAVITY_GOOGLE_CLIENT_ID / _SECRET,
//   stored account metadata, or local agy discovery)
// - Unified OAuth client (from ANTIGRAVITY_UNIFIED_CLIENT_ID / _SECRET,
//   stored account metadata, or local agy discovery)
// Never hardcode OAuth client secrets in source control.

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode';

const UNIFIED_BUSINESS_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs'
]);

const UNIFIED_CONSUMER_SCOPES = Object.freeze([
  ...UNIFIED_BUSINESS_SCOPES,
  AICODE_SCOPE
]);

// Exact 8 Google OAuth /token scope & policy refusal error codes (CLIProxyAPI #9280).
const UNIFIED_SCOPE_REFUSAL_ERRORS = Object.freeze(new Set([
  'org_internal',
  'access_denied',
  'invalid_scope',
  'policy_enforced',
  'restricted_client',
  'access_not_configured',
  'admin_policy_enforced',
  'insufficient_scope_authorize'
]));

const OAUTH_CLIENT_CONSUMER = 'consumer';
const OAUTH_CLIENT_UNIFIED = 'unified';

const ACCOUNT_TRACK_HEADER = 'X-Aicode-Account-Track';
const ACCOUNT_TRACK_CONSUMER = 'consumer';
const ACCOUNT_TRACK_BUSINESS = 'business';

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function configuredLegacyCredentials(env = process.env) {
  const clientId = firstString(env?.ANTIGRAVITY_GOOGLE_CLIENT_ID);
  const clientSecret = firstString(env?.ANTIGRAVITY_GOOGLE_CLIENT_SECRET);
  if (clientId && clientSecret) return { clientId, clientSecret, oauthClient: OAUTH_CLIENT_CONSUMER };
  return null;
}

function configuredUnifiedCredentials(env = process.env) {
  const clientId = firstString(env?.ANTIGRAVITY_UNIFIED_CLIENT_ID);
  const clientSecret = firstString(env?.ANTIGRAVITY_UNIFIED_CLIENT_SECRET);
  if (clientId && clientSecret) return { clientId, clientSecret, oauthClient: OAUTH_CLIENT_UNIFIED };
  return null;
}

function configuredUnifiedClientId(env = process.env) {
  return firstString(env?.ANTIGRAVITY_UNIFIED_CLIENT_ID);
}

function configuredLegacyClientId(env = process.env) {
  return firstString(env?.ANTIGRAVITY_GOOGLE_CLIENT_ID);
}

function normalizeOAuthClient(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw === OAUTH_CLIENT_UNIFIED || raw === 'enterprise' || raw === 'gcp') return OAUTH_CLIENT_UNIFIED;
  if (raw === OAUTH_CLIENT_CONSUMER || raw === 'legacy') return OAUTH_CLIENT_CONSUMER;
  return '';
}

function isUnifiedOAuthAccount(meta, env = process.env) {
  if (!meta || typeof meta !== 'object') return false;
  const declared = normalizeOAuthClient(meta.oauthClient ?? meta.oauth_client);
  if (declared === OAUTH_CLIENT_UNIFIED) return true;
  if (declared === OAUTH_CLIENT_CONSUMER) return false;
  if (meta.unified === true) return true;
  const cid = firstString(meta.clientId, meta.client_id);
  const unifiedId = configuredUnifiedClientId(env);
  if (unifiedId && cid === unifiedId) return true;
  return false;
}

function oauthClientFor(meta, env = process.env) {
  return isUnifiedOAuthAccount(meta, env) ? OAUTH_CLIENT_UNIFIED : OAUTH_CLIENT_CONSUMER;
}

function oauthClientCredentialsFor(meta, env = process.env) {
  const explicitId = firstString(meta?.clientId, meta?.client_id);
  const explicitSecret = firstString(meta?.clientSecret, meta?.client_secret);
  const unifiedId = configuredUnifiedClientId(env);
  if (explicitId && explicitSecret) {
    return {
      clientId: explicitId,
      clientSecret: explicitSecret,
      oauthClient: unifiedId && explicitId === unifiedId ? OAUTH_CLIENT_UNIFIED : oauthClientFor(meta, env)
    };
  }
  if (isUnifiedOAuthAccount(meta, env)) {
    return configuredUnifiedCredentials(env);
  }
  return configuredLegacyCredentials(env);
}

function normalizeAccountTrack(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === ACCOUNT_TRACK_BUSINESS) return ACCOUNT_TRACK_BUSINESS;
  if (raw === ACCOUNT_TRACK_CONSUMER) return ACCOUNT_TRACK_CONSUMER;
  return '';
}

function accountTrackFor(meta, env = process.env) {
  if (!isUnifiedOAuthAccount(meta, env)) return '';
  const explicit = normalizeAccountTrack(meta?.accountTrack ?? meta?.account_track);
  if (explicit) return explicit;
  if (meta?.aicodeScopeGranted === false || meta?.aicode_scope_granted === false) {
    return ACCOUNT_TRACK_BUSINESS;
  }
  return ACCOUNT_TRACK_CONSUMER;
}

function hasAICodeScope(scope) {
  return String(scope || '').trim().split(/\s+/).includes(AICODE_SCOPE);
}

function unifiedRefreshScopeFor(meta, env = process.env) {
  if (!isUnifiedOAuthAccount(meta, env)) return '';
  if (meta?.aicodeScopeGranted === false || meta?.aicode_scope_granted === false) {
    return UNIFIED_BUSINESS_SCOPES.join(' ');
  }
  if (accountTrackFor(meta, env) === ACCOUNT_TRACK_BUSINESS) {
    return UNIFIED_BUSINESS_SCOPES.join(' ');
  }
  return UNIFIED_CONSUMER_SCOPES.join(' ');
}

function isUnifiedOAuthScopeRefusal(status, body) {
  const code = Number(status);
  if (code !== 400 && code !== 403) return false;
  let parsed = body;
  if (Buffer.isBuffer(parsed)) parsed = parsed.toString('utf8');
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed) return false;
    try { parsed = JSON.parse(trimmed); } catch { return false; }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (typeof parsed.error !== 'string') return false;
  return UNIFIED_SCOPE_REFUSAL_ERRORS.has(parsed.error.trim().toLowerCase());
}

function isCloudCodeV1InternalHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  if (h === 'cloudcode-pa.googleapis.com') return true;
  return h.endsWith('-cloudcode-pa.googleapis.com')
    || h.endsWith('.cloudcode-pa.googleapis.com')
    || h.endsWith('-cloudcode-pa.sandbox.googleapis.com')
    || h.endsWith('.cloudcode-pa.sandbox.googleapis.com');
}

function isAICodeHost(urlOrHost) {
  try {
    const host = String(urlOrHost || '').includes('://') ? new URL(urlOrHost).hostname : String(urlOrHost || '');
    const h = host.trim().toLowerCase().replace(/\.$/, '');
    return h === 'aicode.googleapis.com' || h.endsWith('-aicode.googleapis.com') || h.endsWith('.aicode.googleapis.com');
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isCloudCodePath(rawPath) {
  const p = String(rawPath || '');
  if (!p) return false;
  // Reject dot-segment traversal in both raw and percent-encoded forms.
  if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(p)) return false;
  return p === '/v1internal' || p.startsWith('/v1internal:') || p.startsWith('/v1internal/');
}

function validateDynamicOnboardingOrigin(endpointUrl) {
  const raw = firstString(endpointUrl);
  if (!raw) return '';
  let parsed;
  try { parsed = new URL(raw); } catch { return ''; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return '';
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || isAICodeHost(host)) return '';
  if (!/^(?:[a-z0-9-]+-)?cloudcode-pa(?:-[a-z0-9-]+)?(?:\.sandbox)?\.googleapis\.com$/i.test(host)) {
    return '';
  }
  return parsed.origin;
}

function isTrustedGoogleCloudCodeUrl(urlString, { hostOverride = '' } = {}) {
  let parsed;
  try { parsed = new URL(String(urlString || '')); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (isAICodeHost(parsed.hostname) || !isCloudCodeV1InternalHost(parsed.hostname)) return false;
  const override = firstString(hostOverride);
  if (override && override.toLowerCase() !== parsed.host.toLowerCase()) {
    const overrideHost = override.replace(/:\d+$/, '');
    if (!isCloudCodeV1InternalHost(overrideHost)) return false;
  }
  return isCloudCodePath(parsed.pathname);
}

function isAllowedConfiguredOrigin(parsed, trustedOrigin, hostOverride = '') {
  const rawTrusted = firstString(trustedOrigin);
  if (!rawTrusted) return false;
  let trusted;
  try { trusted = new URL(rawTrusted); } catch { return false; }
  if (trusted.username || trusted.password) return false;
  if (trusted.protocol !== 'https:' && !(trusted.protocol === 'http:' && isLoopbackHost(trusted.hostname))) {
    return false;
  }
  if (isAICodeHost(trusted.hostname)) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.origin.toLowerCase() !== trusted.origin.toLowerCase()) return false;
  const override = firstString(hostOverride);
  if (override && override.toLowerCase() !== parsed.host.toLowerCase()) return false;
  return isCloudCodePath(parsed.pathname);
}

function isCloudCodeV1InternalUrl(urlString, { trustedOrigin = '', hostOverride = '' } = {}) {
  const raw = String(urlString || '');
  if (raw.startsWith('/')) return isCloudCodePath(raw.split('?')[0]);
  let parsed;
  try { parsed = new URL(raw); } catch { return false; }
  if (isAICodeHost(parsed.hostname)) return false;
  if (parsed.hostname === 'oauth2.googleapis.com' || parsed.hostname === 'www.googleapis.com') return false;
  if (isTrustedGoogleCloudCodeUrl(raw, { hostOverride })) return true;
  return isAllowedConfiguredOrigin(parsed, trustedOrigin, hostOverride);
}

function applyAccountTrackHeader(headers, track, url = '', options = {}) {
  const value = normalizeAccountTrack(track);
  if (!value || !headers || typeof headers !== 'object') return headers;
  if (url && !isCloudCodeV1InternalUrl(url, options)) return headers;
  const existing = Object.keys(headers).some((key) => key.toLowerCase() === ACCOUNT_TRACK_HEADER.toLowerCase());
  if (!existing) headers[ACCOUNT_TRACK_HEADER] = value;
  return headers;
}

// Redirect guard (CLIProxyAPI e87fbc6): configured proxy origins are valid for
// initial requests only; Google Cloud Code HTTPS hosts remain the sole trusted
// redirect targets.
function stripAccountTrackOnUntrustedRedirect(headers, redirectUrl, { hostOverride = '' } = {}) {
  if (!headers || typeof headers !== 'object') return headers;
  if (isTrustedGoogleCloudCodeUrl(redirectUrl, { hostOverride })) return headers;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === ACCOUNT_TRACK_HEADER.toLowerCase()) {
      delete headers[key];
    }
  }
  return headers;
}

function hasRequiredAntigravityScopes(scope) {
  let hasCloudPlatform = false;
  let hasEmail = false;
  for (const token of String(scope || '').trim().split(/\s+/)) {
    if (token === 'https://www.googleapis.com/auth/cloud-platform') hasCloudPlatform = true;
    else if (token === 'https://www.googleapis.com/auth/userinfo.email') hasEmail = true;
  }
  return hasCloudPlatform && hasEmail;
}

function buildOAuthRefreshForm(refreshToken, meta = null, { scope = '', env = process.env } = {}) {
  const creds = oauthClientCredentialsFor(meta, env);
  if (!creds) throw new Error('缺少 OAuth 客户端凭据（请配置环境变量或通过本地 agy 自动发现）。');
  const params = {
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: String(refreshToken || '').trim()
  };
  const effectiveScope = firstString(scope) || unifiedRefreshScopeFor(meta, env);
  if (effectiveScope) params.scope = effectiveScope;
  const form = new URLSearchParams(params);
  form.sort();
  return form;
}

function buildAICodeGrantForm(refreshToken, meta = null, options = {}) {
  return buildOAuthRefreshForm(refreshToken, meta, { ...options, scope: AICODE_SCOPE });
}

module.exports = {
  FLEXIBLE_API_SCOPE,
  AICODE_SCOPE,
  UNIFIED_BUSINESS_SCOPES,
  UNIFIED_CONSUMER_SCOPES,
  UNIFIED_SCOPE_REFUSAL_ERRORS,
  OAUTH_CLIENT_CONSUMER,
  OAUTH_CLIENT_UNIFIED,
  ACCOUNT_TRACK_HEADER,
  ACCOUNT_TRACK_CONSUMER,
  ACCOUNT_TRACK_BUSINESS,
  configuredLegacyCredentials,
  configuredUnifiedCredentials,
  configuredUnifiedClientId,
  configuredLegacyClientId,
  normalizeOAuthClient,
  normalizeAccountTrack,
  isUnifiedOAuthAccount,
  oauthClientFor,
  oauthClientCredentialsFor,
  accountTrackFor,
  hasAICodeScope,
  unifiedRefreshScopeFor,
  isUnifiedOAuthScopeRefusal,
  isCloudCodeV1InternalHost,
  isCloudCodeV1InternalUrl,
  isTrustedGoogleCloudCodeUrl,
  validateDynamicOnboardingOrigin,
  isAICodeHost,
  applyAccountTrackHeader,
  stripAccountTrackOnUntrustedRedirect,
  hasRequiredAntigravityScopes,
  buildOAuthRefreshForm,
  buildAICodeGrantForm
};
