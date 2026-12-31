'use strict';
const { nativeCloudCodeFetch } = require('./agy-native-transport');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  configuredUnifiedCredentials,
  configuredUnifiedClientId,
  AICODE_SCOPE,
  UNIFIED_BUSINESS_SCOPES,
  OAUTH_CLIENT_CONSUMER,
  OAUTH_CLIENT_UNIFIED,
  ACCOUNT_TRACK_BUSINESS,
  isUnifiedOAuthAccount,
  normalizeOAuthClient,
  normalizeAccountTrack,
  unifiedRefreshScopeFor,
  hasAICodeScope,
  isUnifiedOAuthScopeRefusal
} = require('./oauth-clients');

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const KEYCHAIN_PREFIX = 'go-keyring-base64:';
const DEFAULT_KEYCHAIN_SERVICE = 'gemini';
const DEFAULT_KEYCHAIN_ACCOUNT = 'antigravity';
const DEFAULT_WINDOWS_CREDENTIAL_TARGET = 'LegacyGeneric:target=gemini:antigravity';
let discoveredClientCredentials;

class LocalAgyAuthError extends Error {
  constructor(message, { code = 'local_agy_auth_error', status = 401, details, cause } = {}) {
    super(message, { cause });
    this.name = 'LocalAgyAuthError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function expiryDate(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
    return new Date(milliseconds);
  }
  const text = firstString(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.valueOf()) ? null : date;
}

function normalizeRecord(raw, sourcePath) {
  if (!raw || typeof raw !== 'object') return null;
  // agy/Antigravity standalone currently stores this shape in
  // ~/.gemini/jetski-standalone-oauth-token.
  const token = raw.token && typeof raw.token === 'object' ? raw.token : raw;
  const accessToken = firstString(token.access_token, token.accessToken);
  const refreshToken = firstString(token.refresh_token, token.refreshToken);
  if (!accessToken && !refreshToken) return null;
  const meta = {
    oauthClient: raw.oauthClient ?? raw.oauth_client ?? token.oauthClient ?? token.oauth_client,
    unified: raw.unified === true || token.unified === true,
    clientId: firstString(raw.clientId, raw.client_id, token.clientId, token.client_id)
  };
  const oauthClient = isUnifiedOAuthAccount(meta)
    ? OAUTH_CLIENT_UNIFIED
    : (normalizeOAuthClient(meta.oauthClient) || OAUTH_CLIENT_CONSUMER);
  const accountTrack = normalizeAccountTrack(raw.accountTrack ?? raw.account_track ?? token.accountTrack ?? token.account_track);
  const rawAicodeGranted = raw.aicodeScopeGranted ?? raw.aicode_scope_granted ?? token.aicodeScopeGranted ?? token.aicode_scope_granted;
  return {
    accessToken,
    refreshToken,
    expiry: expiryDate(token.expiry ?? token.expiry_date ?? token.expires_at ?? token.expiresAt ?? raw.expiry_date),
    projectId: firstString(raw.project_id, raw.projectId, token.project_id, token.projectId),
    authMethod: firstString(raw.auth_method, raw.authMethod) || 'consumer',
    ...(oauthClient === OAUTH_CLIENT_UNIFIED ? { oauthClient } : {}),
    ...(accountTrack ? { accountTrack } : {}),
    ...(typeof rawAicodeGranted === 'boolean' ? { aicodeScopeGranted: rawAicodeGranted } : {}),
    ...(meta.clientId ? { clientId: meta.clientId } : {}),
    sourcePath
  };
}

function defaultPaths(homeDir = os.homedir(), platform = process.platform) {
  const paths = [
    path.join(homeDir, '.gemini', 'jetski-standalone-oauth-token'),
    path.join(homeDir, '.gemini', 'oauth_creds.json')
  ];
  if (platform === 'win32') {
    // The Windows agy CLI owns this file. Read it in place and never write a
    // refreshed token back; the official CLI remains the credential owner.
    paths.unshift(path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  } else if (platform === 'linux') {
    // The Linux agy CLI uses the same official session-file location.
    paths.unshift(path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  }
  return paths;
}

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function decodeKeychainRecord(secret, sourcePath = `keychain:${DEFAULT_KEYCHAIN_SERVICE}/${DEFAULT_KEYCHAIN_ACCOUNT}`) {
  try {
    let text = String(secret || '').trim();
    if (!text) return null;
    if (text.startsWith(KEYCHAIN_PREFIX)) {
      text = Buffer.from(text.slice(KEYCHAIN_PREFIX.length), 'base64').toString('utf8');
    }
    return normalizeRecord(JSON.parse(text), sourcePath);
  } catch {
    return null;
  }
}

function readWindowsCredentialRecord({
  platform = process.platform,
  target = process.env.ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET || DEFAULT_WINDOWS_CREDENTIAL_TARGET,
  execFileSyncImpl = execFileSync
} = {}) {
  if (platform !== 'win32') return null;
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class AntigravityCredentialReader {',
    '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL { public UInt32 Flags, Type; public IntPtr TargetName, Comment, LastWritten, CredentialBlobSize, CredentialBlob, Persist, AttributeCount, Attributes, TargetAlias, UserName; }',
    '  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredRead(string target, UInt32 type, UInt32 flags, out IntPtr credential);',
    '  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr credential);',
    '  public static string Read(string target) { IntPtr p; if(!CredRead(target,1,0,out p)) return ""; try { var c=Marshal.PtrToStructure<CREDENTIAL>(p); var b=new byte[(int)c.CredentialBlobSize]; if(b.Length>0) Marshal.Copy(c.CredentialBlob,b,0,b.Length); return Convert.ToBase64String(b); } finally { CredFree(p); } }',
    '}',
    '"@',
    `$value = [AntigravityCredentialReader]::Read(${JSON.stringify(String(target))})`,
    'if ($value) { [Console]::Write($value) }'
  ].join('\n');
  try {
    const encoded = execFileSyncImpl('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script
    ], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    const text = String(encoded || '').trim();
    if (!text) return null;
    return decodeKeychainRecord(Buffer.from(text, 'base64').toString('utf8'), `windows-credential:${target}`);
  } catch {
    return null;
  }
}

function readMacKeychainRecord({
  platform = process.platform,
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = DEFAULT_KEYCHAIN_ACCOUNT,
  execFileSyncImpl = execFileSync
} = {}) {
  if (platform !== 'darwin') return null;
  try {
    const secret = execFileSyncImpl('/usr/bin/security', [
      'find-generic-password', '-s', service, '-a', account, '-w'
    ], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return decodeKeychainRecord(secret, `keychain:${service}/${account}`);
  } catch {
    return null;
  }
}

function readLinuxKeyringRecord({
  platform = process.platform,
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = DEFAULT_KEYCHAIN_ACCOUNT,
  execFileSyncImpl = execFileSync
} = {}) {
  if (platform !== 'linux') return null;
  for (const accountAttribute of ['username', 'account']) {
    try {
      const secret = execFileSyncImpl('secret-tool', [
        'lookup', 'service', service, accountAttribute, account
      ], {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const record = decodeKeychainRecord(secret, `secret-service:${service}/${account}`);
      if (record) return record;
    } catch {
      // secret-tool may be unavailable or the requested record may not exist.
    }
  }
  return null;
}

function newestRecord(first, second) {
  if (!first) return second || null;
  if (!second) return first;
  const firstExpiry = first.expiry instanceof Date ? first.expiry.valueOf() : 0;
  const secondExpiry = second.expiry instanceof Date ? second.expiry.valueOf() : 0;
  return secondExpiry > firstExpiry ? second : first;
}

function normalizeClientCredentials(value) {
  const source = Array.isArray(value) ? value : value ? [value] : [];
  return source.map((item) => ({
    clientId: firstString(item?.clientId, item?.client_id),
    clientSecret: firstString(item?.clientSecret, item?.client_secret)
  })).filter((item) => item.clientId && item.clientSecret);
}

function agyBinaryPaths(homeDir = os.homedir(), platform = process.platform, env = process.env) {
  const platformPaths = platform === 'win32'
    ? [
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
        path.join(homeDir, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
        path.join(homeDir, '.local', 'bin', 'agy.exe')
      ]
    : [
        path.join(homeDir, '.local', 'bin', 'agy'),
        path.join(homeDir, '.antigravity', 'antigravity', 'bin', 'agy'),
        '/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity'
      ];
  return [env.ANTIGRAVITY_CLI_PATH, ...platformPaths]
    .filter(Boolean)
    .map((item) => path.resolve(item));
}

function scanClientMetadata(file) {
  const clientIds = new Set();
  const clientSecrets = new Set();
  const descriptor = fs.openSync(file, 'r');
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  let carry = '';
  try {
    while (true) {
      const bytes = fs.readSync(descriptor, chunk, 0, chunk.length, null);
      if (!bytes) break;
      const text = carry + chunk.subarray(0, bytes).toString('latin1');
      for (const value of text.match(/[0-9]{8,}-[a-z0-9-]{20,}\.apps\.googleusercontent\.com/gi) || []) clientIds.add(value);
      for (const value of text.match(/GOCSPX-[A-Za-z0-9_-]{28}/g) || []) clientSecrets.add(value);
      carry = text.slice(-256);
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return { clientIds: [...clientIds], clientSecrets: [...clientSecrets] };
}

function discoverClientCredentials({ homeDir = os.homedir(), agyPath = '', platform = process.platform, env = process.env } = {}) {
  if (discoveredClientCredentials) return discoveredClientCredentials;
  const configured = normalizeClientCredentials(
    env.ANTIGRAVITY_GOOGLE_CLIENT_ID && env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET
      ? [{ clientId: env.ANTIGRAVITY_GOOGLE_CLIENT_ID, clientSecret: env.ANTIGRAVITY_GOOGLE_CLIENT_SECRET }]
      : []
  );
  if (configured.length) return (discoveredClientCredentials = configured);
  const paths = agyPath
    ? [path.resolve(agyPath), ...agyBinaryPaths(homeDir, platform, env)]
    : agyBinaryPaths(homeDir, platform, env);
  const candidates = [];
  for (const file of [...new Set(paths)]) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      // The official agy binary contains the installed OAuth client metadata.
      // Scan it incrementally: the current Windows executable is large enough
      // that converting the whole binary to a string can exhaust Node's heap.
      // Google desktop OAuth secrets use exactly 28 characters after GOCSPX-;
      // an open-ended match can absorb adjacent binary bytes.
      const { clientIds, clientSecrets } = scanClientMetadata(file);
      for (const clientId of clientIds) for (const clientSecret of clientSecrets) candidates.push({ clientId, clientSecret });
      if (candidates.length) break;
    } catch { /* another installation path may exist */ }
  }
  return (discoveredClientCredentials = candidates);
}

class LocalAgyAuthProvider {
  constructor({
    homeDir = os.homedir(),
    agyPath = '',
    authFile = process.env.ANTIGRAVITY_LOCAL_AUTH_FILE || '',
    fetchImpl = nativeCloudCodeFetch,
    tokenEndpoint = TOKEN_ENDPOINT,
    clientCredentials = [],
    platform = process.platform,
    keychainService = process.env.ANTIGRAVITY_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE,
    keychainAccount = process.env.ANTIGRAVITY_KEYCHAIN_ACCOUNT || DEFAULT_KEYCHAIN_ACCOUNT,
    execFileSyncImpl = execFileSync,
    useKeychain = !authFile
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.tokenEndpoint = tokenEndpoint;
    this.clientCredentials = normalizeClientCredentials(clientCredentials);
    this.platform = platform;
    this.homeDir = homeDir;
    this.agyPath = agyPath;
    this.paths = authFile ? [path.resolve(authFile)] : defaultPaths(homeDir, platform);
    this.keychainService = keychainService;
    this.keychainAccount = keychainAccount;
    this.execFileSyncImpl = execFileSyncImpl;
    this.useKeychain = Boolean(useKeychain);
    this.last = null;
  }

  find() {
    if (this.useKeychain) {
      const keychain = this.platform === 'win32'
        ? readWindowsCredentialRecord({
          platform: this.platform,
          target: process.env.ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET || DEFAULT_WINDOWS_CREDENTIAL_TARGET,
          execFileSyncImpl: this.execFileSyncImpl
        })
        : this.platform === 'darwin'
          ? readMacKeychainRecord({
            platform: this.platform,
            service: this.keychainService,
            account: this.keychainAccount,
            execFileSyncImpl: this.execFileSyncImpl
          })
          : readLinuxKeyringRecord({
            platform: this.platform,
            service: this.keychainService,
            account: this.keychainAccount,
            execFileSyncImpl: this.execFileSyncImpl
          });
      if (keychain) return keychain;
    }
    for (const file of this.paths) {
      if (!fs.existsSync(file)) continue;
      const record = normalizeRecord(safeReadJson(file), file);
      if (record) return record;
    }
    return null;
  }

  isConfigured() {
    return Boolean(this.last || this.load());
  }

  load() {
    const record = this.find();
    this.last = newestRecord(record, this.last);
    return this.last;
  }

  refreshCandidates(oauthClient = '') {
    const unifiedId = configuredUnifiedClientId();
    const unifiedCreds = configuredUnifiedCredentials();
    const unified = isUnifiedOAuthAccount({ oauthClient: oauthClient || this.last?.oauthClient, clientId: this.last?.clientId });
    if (this.clientCredentials.length) {
      if (!unified || !unifiedId) return this.clientCredentials;
      const matching = this.clientCredentials.filter((item) => item.clientId === unifiedId);
      if (matching.length) return matching;
      return this.clientCredentials;
    }
    const discovered = discoverClientCredentials({ homeDir: this.homeDir, platform: this.platform, agyPath: this.agyPath });
    if (unified && unifiedCreds) {
      const rest = discovered.filter((item) => item.clientId !== unifiedCreds.clientId || item.clientSecret !== unifiedCreds.clientSecret);
      return [{ clientId: unifiedCreds.clientId, clientSecret: unifiedCreds.clientSecret }, ...rest];
    }
    return discovered;
  }

  async refresh(signal, refreshToken, { scope = '', oauthClient = '', updateLast = true } = {}) {
    if (!refreshToken) throw new LocalAgyAuthError('本地 agy 登录态缺少 refresh token。', { code: 'local_agy_refresh_missing' });
    const candidates = this.refreshCandidates(oauthClient);
    if (!candidates.length) throw new LocalAgyAuthError('无法从本地 agy 安装中发现 OAuth 客户端配置。', { code: 'local_agy_client_credentials_missing' });
    const previous = this.last || this.load() || {};
    const effectiveMeta = {
      oauthClient: oauthClient || previous.oauthClient,
      clientId: previous.clientId,
      accountTrack: previous.accountTrack,
      aicodeScopeGranted: previous.aicodeScopeGranted
    };
    const isUnified = isUnifiedOAuthAccount(effectiveMeta);
    const explicitScope = String(scope || '').trim();
    const initialScope = explicitScope || (isUnified ? unifiedRefreshScopeFor(effectiveMeta) : '');
    let lastStatus = 401;
    let lastDetails = '';
    const postToken = async (candidate, reqScope) => {
      const params = { client_id: candidate.clientId, client_secret: candidate.clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken };
      if (reqScope) params.scope = reqScope;
      const form = new URLSearchParams(params);
      form.sort();
      let response;
      let text;
      try {
        response = await this.fetchImpl(this.tokenEndpoint, { method: 'POST', headers: { 'user-agent': 'Go-http-client/2.0', 'content-type': 'application/x-www-form-urlencoded' }, body: form, signal });
        text = await response.text();
      } catch (cause) {
        const detail = firstString(cause?.message, cause?.code, cause?.name);
        throw new LocalAgyAuthError('本地 agy 登录态刷新请求失败。', {
          code: 'local_agy_refresh_failed',
          status: 502,
          ...(detail ? { details: detail } : {}),
          cause
        });
      }
      let body = {};
      try { body = JSON.parse(text); } catch { /* try the next embedded client */ }
      return { response, text, body };
    };
    for (const candidate of candidates) {
      let requestedScope = initialScope;
      let { response, text, body } = await postToken(candidate, requestedScope);
      let fellBackToBusiness = false;
      if (!response.ok && isUnified && !explicitScope && hasAICodeScope(requestedScope) && isUnifiedOAuthScopeRefusal(response.status, text)) {
        requestedScope = UNIFIED_BUSINESS_SCOPES.join(' ');
        fellBackToBusiness = true;
        ({ response, text, body } = await postToken(candidate, requestedScope));
      }
      lastStatus = response.status;
      lastDetails = firstString(body.error_description, body.error);
      const accessToken = firstString(body.access_token, body.accessToken);
      if (response.ok && accessToken) {
        const unifiedId = configuredUnifiedClientId();
        const grantedScope = firstString(body.scope) || requestedScope;
        const nextRecord = {
          ...previous,
          accessToken,
          refreshToken: firstString(body.refresh_token, refreshToken),
          expiry: body.expires_in ? new Date(Date.now() + Number(body.expires_in) * 1000) : null,
          ...(grantedScope ? { scope: grantedScope } : {}),
          ...(unifiedId && candidate.clientId === unifiedId ? { oauthClient: OAUTH_CLIENT_UNIFIED } : {}),
          ...(fellBackToBusiness ? { accountTrack: ACCOUNT_TRACK_BUSINESS, aicodeScopeGranted: false } : {})
        };
        if (updateLast) {
          this.last = nextRecord;
        }
        // Do not write the refreshed plaintext token back. agy remains the owner
        // of its credential store; this process keeps the refreshed value in memory.
        return nextRecord;
      }
      if (response.status >= 500) break;
    }
    throw new LocalAgyAuthError('本地 agy 登录态刷新失败。', {
      code: 'local_agy_refresh_failed',
      status: lastStatus,
      details: lastDetails
    });
  }

  async refreshAICodeToken(signal, refreshToken = '', { oauthClient = '' } = {}) {
    const token = refreshToken || this.last?.refreshToken || this.load()?.refreshToken || '';
    return this.refresh(signal, token, { scope: AICODE_SCOPE, oauthClient, updateLast: false });
  }

  async get(signal, { forceRefresh = false } = {}) {
    if (signal?.aborted) throw signal.reason;
    if (!this.pendingGet) {
      // One expiring session must not trigger parallel refresh-token exchanges.
      // A cancelled caller must not cancel refresh for other callers.
      this.pendingGet = this.getRecord(AbortSignal.timeout(30_000), { forceRefresh });
      this.pendingGet.finally(() => { this.pendingGet = null; }).catch(() => {});
    }
    const pending = this.pendingGet;
    if (!signal) return pending;
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  async getRecord(signal, { forceRefresh = false } = {}) {
    let record = this.last || this.load();
    if (!record) throw new LocalAgyAuthError('未找到本地 agy 登录态。请先在 agy/Antigravity 中完成登录。', { code: 'local_agy_auth_missing' });
    if (!forceRefresh && record.accessToken && (!record.expiry || record.expiry > new Date(Date.now() + 60_000))) return record;
    // Re-read the official store at expiry in case Antigravity refreshed it
    // after this gateway process started.
    record = newestRecord(this.find(), record);
    this.last = record;
    if (!forceRefresh && record.accessToken && (!record.expiry || record.expiry > new Date(Date.now() + 60_000))) return record;
    if (record.refreshToken) return this.refresh(signal, record.refreshToken);
    if (record.accessToken) return record;
    throw new LocalAgyAuthError('本地 agy 登录态没有可用 token。', { code: 'local_agy_auth_invalid' });
  }
}

module.exports = {
  LocalAgyAuthError,
  LocalAgyAuthProvider,
  TOKEN_ENDPOINT,
  agyBinaryPaths,
  decodeKeychainRecord,
  discoverClientCredentials,
  defaultPaths,
  normalizeRecord,
  readLinuxKeyringRecord,
  readMacKeychainRecord,
  readWindowsCredentialRecord,
  scanClientMetadata
};
