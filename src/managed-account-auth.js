'use strict';

const { nativeCloudCodeFetch } = require('./agy-native-transport');
const crypto = require('node:crypto');
const { errorDetails } = require('./diagnostic-log');
const { LocalAgyAuthProvider } = require('./local-agy-auth');
const {
  configuredUnifiedCredentials,
  OAUTH_CLIENT_UNIFIED,
  isUnifiedOAuthAccount,
  oauthClientFor
} = require('./oauth-clients');

function privateAccountIdentity(account) {
  const subject = String(account.subjectId || '').trim();
  const email = String(account.email || '').trim().toLowerCase();
  // A local record ID can survive a credential import/replacement. Bind the
  // private native history to the actual identity, not only to that record.
  // Known identities stay stable through ordinary token refresh/rotation.
  // Without identity metadata, a different grant must not inherit old state.
  const identity = subject ? ['subject', subject] : email ? ['email', email]
    : account.refreshToken ? ['refresh-token', account.refreshToken]
    : account.accessToken ? ['access-token', account.accessToken]
    : ['unidentified', crypto.randomUUID()];
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function authRecord(account) {
  return {
    accessToken: account.accessToken || '',
    refreshToken: account.refreshToken || '',
    expiry: account.expiresAt ? new Date(account.expiresAt) : null,
    projectId: account.projectId || '',
    authMethod: account.authMethod || 'consumer',
    oauthClient: oauthClientFor(account),
    ...(account.accountTrack ? { accountTrack: account.accountTrack } : {}),
    ...(typeof account.aicodeScopeGranted === 'boolean' ? { aicodeScopeGranted: account.aicodeScopeGranted } : {}),
    ...(account.clientId ? { clientId: account.clientId } : {}),
    // This identifier is local-only. Do not migrate unbound legacy state: its
    // contents cannot prove which Google identity originally produced it.
    sourcePath: `managed-account:${account.id}:identity:${privateAccountIdentity(account)}`
  };
}

class ManagedAccountAuthProvider {
  constructor({ account, store, fetchImpl = nativeCloudCodeFetch, agyPath = '', diagnosticReporter } = {}) {
    this.account = account;
    this.store = store;
    this.disabled = false;
    this.diagnosticReporter = typeof diagnosticReporter === 'function' ? diagnosticReporter : null;
    const configuredUnified = isUnifiedOAuthAccount(account) ? configuredUnifiedCredentials() : null;
    const explicitCredentials = account.clientId && account.clientSecret
      ? [{ clientId: account.clientId, clientSecret: account.clientSecret }]
      : configuredUnified
        ? [{ clientId: configuredUnified.clientId, clientSecret: configuredUnified.clientSecret }]
        : [];
    this.provider = new LocalAgyAuthProvider({
      fetchImpl,
      agyPath,
      clientCredentials: explicitCredentials,
      useKeychain: false,
      authFile: '__managed_account__'
    });
    this.provider.paths = [];
    this.provider.last = authRecord(account);
  }

  isConfigured() { return true; }

  disable() { this.disabled = true; }

  load() { return this.provider.last; }

  async refreshAICodeToken(signal) {
    if (this.disabled) throw new Error('账号已从账号池删除。');
    return this.provider.refreshAICodeToken(signal, this.account.refreshToken, { oauthClient: oauthClientFor(this.account) });
  }

  async get(signal, options) {
    if (this.disabled) throw new Error('账号已从账号池删除。');
    const before = this.provider.last;
    const forceRefresh = Boolean(options?.forceRefresh);
    const expiry = before?.expiry instanceof Date ? before.expiry.valueOf() : Date.parse(before?.expiry || '');
    const refreshExpected = forceRefresh || !before?.accessToken || !Number.isFinite(expiry) || expiry <= Date.now() + 60_000;
    const startedAt = Date.now();
    if (refreshExpected) this.report('managed_token_refresh_started', {
      forceRefresh,
      previousExpiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : '',
      hasAccessToken: Boolean(before?.accessToken),
      hasRefreshToken: Boolean(before?.refreshToken)
    });
    let record;
    try {
      record = await this.provider.get(signal, options);
    } catch (error) {
      if (refreshExpected) this.report('managed_token_refresh_failed', {
        durationMs: Date.now() - startedAt,
        ...errorDetails(error)
      });
      throw error;
    }
    if (this.disabled) throw new Error('账号已从账号池删除。');
    if (record !== before || record.accessToken !== this.account.accessToken || record.refreshToken !== this.account.refreshToken) {
      const saved = this.store.updateCredentials(this.account, {
        accessToken: record.accessToken,
        refreshToken: record.refreshToken,
        expiresAt: record.expiry instanceof Date ? record.expiry.toISOString() : '',
        projectId: record.projectId || this.account.projectId,
        authMethod: record.authMethod || this.account.authMethod,
        oauthClient: record.oauthClient === OAUTH_CLIENT_UNIFIED ? OAUTH_CLIENT_UNIFIED : oauthClientFor(this.account),
        ...(record.accountTrack ? { accountTrack: record.accountTrack } : {}),
        ...(typeof record.aicodeScopeGranted === 'boolean' ? { aicodeScopeGranted: record.aicodeScopeGranted } : {})
      });
      if (!saved) {
        this.disabled = true;
        throw Object.assign(new Error('账号授权已更新，旧刷新结果已丢弃。'), { code: 'account_credentials_changed', status: 409 });
      }
      this.account = saved;
    }
    if (refreshExpected) this.report('managed_token_refresh_succeeded', {
      durationMs: Date.now() - startedAt,
      refreshed: record !== before || record.accessToken !== before?.accessToken,
      refreshTokenChanged: Boolean(before?.refreshToken && record.refreshToken && record.refreshToken !== before.refreshToken),
      expiresAt: record.expiry instanceof Date && !Number.isNaN(record.expiry.valueOf()) ? record.expiry.toISOString() : ''
    });
    return record;
  }

  report(event, fields) {
    try { this.diagnosticReporter?.(event, fields); }
    catch { /* diagnostics are best effort */ }
  }
}

module.exports = { ManagedAccountAuthProvider };
