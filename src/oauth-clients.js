'use strict';

// Official Antigravity OAuth client helpers:
// - Legacy Consumer OAuth client (from ANTIGRAVITY_GOOGLE_CLIENT_ID / _SECRET,
//   stored account metadata, or local agy discovery)
// - Unified OAuth client (from ANTIGRAVITY_UNIFIED_CLIENT_ID / _SECRET,
//   stored account metadata, or local agy discovery)
// Never hardcode OAuth client secrets in source control.

const FLEXIBLE_API_SCOPE = 'https://www.googleapis.com/auth/flexible-api';
const AICODE_SCOPE = 'https://www.googleapis.com/auth/aicode';

const OAUTH_CLIENT_CONSUMER = 'consumer';
const OAUTH_CLIENT_UNIFIED = 'unified';

const ACCOUNT_TRACK_HEADER = 'X-Aicode-Account-Track';
const ACCOUNT_TRACK_CONSUMER = 'consumer';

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

function accountTrackFor(meta, env = process.env) {
  return isUnifiedOAuthAccount(meta, env) ? ACCOUNT_TRACK_CONSUMER : '';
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

function isCloudCodeV1InternalUrl(urlString) {
  try {
    const parsed = new URL(String(urlString || ''));
    if (isAICodeHost(parsed.hostname)) return false;
    if (parsed.hostname === 'oauth2.googleapis.com' || parsed.hostname === 'www.googleapis.com') return false;
    return parsed.pathname.startsWith('/v1internal');
  } catch {
    return String(urlString || '').startsWith('/v1internal');
  }
}

function applyAccountTrackHeader(headers, track, url = '') {
  const value = String(track || '').trim();
  if (!value || !headers || typeof headers !== 'object') return headers;
  if (url && !isCloudCodeV1InternalUrl(url)) return headers;
  const existing = Object.keys(headers).some((key) => key.toLowerCase() === ACCOUNT_TRACK_HEADER.toLowerCase());
  if (!existing) headers[ACCOUNT_TRACK_HEADER] = value;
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
  if (String(scope || '').trim()) params.scope = String(scope).trim();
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
  OAUTH_CLIENT_CONSUMER,
  OAUTH_CLIENT_UNIFIED,
  ACCOUNT_TRACK_HEADER,
  ACCOUNT_TRACK_CONSUMER,
  configuredLegacyCredentials,
  configuredUnifiedCredentials,
  configuredUnifiedClientId,
  configuredLegacyClientId,
  normalizeOAuthClient,
  isUnifiedOAuthAccount,
  oauthClientFor,
  oauthClientCredentialsFor,
  accountTrackFor,
  isCloudCodeV1InternalHost,
  isCloudCodeV1InternalUrl,
  isAICodeHost,
  applyAccountTrackHeader,
  hasRequiredAntigravityScopes,
  buildOAuthRefreshForm,
  buildAICodeGrantForm
};
