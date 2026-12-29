'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AccountStoragePermissions } = require('./account-storage-permissions');
const { isUnifiedOAuthAccount, normalizeOAuthClient, normalizeAccountTrack, OAUTH_CLIENT_CONSUMER, OAUTH_CLIENT_UNIFIED } = require('./oauth-clients');
const sourceName = Symbol('sourceName');

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

function accountId(record) {
  const stable = firstString(record?.id, record?.subjectId, record?.subject_id, record?.email, record?.refreshToken, record?.refresh_token, record?.projectId, record?.project_id);
  const providerType = firstString(record?.providerType, record?.provider_type);
  // Older imported JSON could contain arbitrary type labels which were
  // previously ignored. Only the new, known Robin provider gets a namespace;
  // legacy Antigravity account IDs and their persisted affinity stay stable.
  const namespace = providerType === 'robin'
    ? (record.authMethod === 'gemini-windows-session' ? 'gemini-win:' : 'robin:') : '';
  return record?.id || `account-${crypto.createHash('sha256').update(`${namespace}${stable || crypto.randomUUID()}`).digest('hex').slice(0, 16)}`;
}

function accountGrantGeneration(account = {}) {
  if (account.grantGeneration) return String(account.grantGeneration);
  // Legacy records get a deterministic identity until their next atomic save.
  return `legacy:${crypto.createHash('sha256').update(JSON.stringify([
    account.id, account.subjectId, account.email, account.refreshToken || account.accessToken,
    account.clientId, account.clientSecret, account.projectId, account.authMethod
  ])).digest('hex')}`;
}

function credentialFingerprint(account = {}) {
  return JSON.stringify(['subjectId', 'email', 'accessToken', 'refreshToken', 'clientId',
    'clientSecret', 'projectId', 'authMethod', 'oauthClient'].map(key => account[key] || ''));
}

const ADMIN_TIERS = new Set(['', 'ultra20x', 'ultra5x', 'paidPro', 'trialPro', 'free']);

function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const accessToken = firstString(raw.accessToken, raw.access_token);
  const refreshToken = firstString(raw.refreshToken, raw.refresh_token);
  const windowsSession = raw.providerType === 'robin' && raw.accountType === 'gemini-app'
    && raw.authMethod === 'gemini-windows-session' && Array.isArray(raw.providerMetadata?.geminiWindows?.cookies)
    && raw.providerMetadata.geminiWindows.cookies.length > 0 && raw.subjectId && raw.email;
  if (!accessToken && !refreshToken && !windowsSession) return null;
  const expirySource = raw.expiresAt ?? raw.expiry ?? raw.expires_at;
  const expiry = expirySource ? new Date(expirySource) : null;
  const expiresAt = expiry && !Number.isNaN(expiry.valueOf()) ? expiry.toISOString() : '';
  const now = new Date().toISOString();
  const unified = isUnifiedOAuthAccount(raw);
  const oauthClient = unified
    ? OAUTH_CLIENT_UNIFIED
    : (normalizeOAuthClient(raw.oauthClient ?? raw.oauth_client) || OAUTH_CLIENT_CONSUMER);
  const accountTrack = normalizeAccountTrack(raw.accountTrack ?? raw.account_track);
  const rawAicodeGranted = raw.aicodeScopeGranted ?? raw.aicode_scope_granted;
  return {
    id: accountId(raw),
    ...(raw.bindingRevision ? { bindingRevision: String(raw.bindingRevision) } : {}),
    grantGeneration: firstString(raw.grantGeneration),
    providerType: firstString(raw.providerType, raw.provider_type) || 'cloudcode',
    accountType: firstString(raw.accountType, raw.account_type) || 'antigravity',
    subjectId: firstString(raw.subjectId, raw.subject_id),
    email: firstString(raw.email),
    accessToken,
    refreshToken,
    expiresAt,
    projectId: firstString(raw.projectId, raw.project_id),
    clientId: firstString(raw.clientId, raw.client_id),
    clientSecret: firstString(raw.clientSecret, raw.client_secret),
    oauthClient,
    ...(accountTrack ? { accountTrack } : {}),
    ...(typeof rawAicodeGranted === 'boolean' ? { aicodeScopeGranted: rawAicodeGranted } : {}),
    authMethod: firstString(raw.authMethod, raw.auth_method) || 'consumer',
    source: firstString(raw.source),
    enabled: raw.enabled !== false,
    weight: Math.max(1, Number(raw.weight) || 1),
    adminTier: ADMIN_TIERS.has(raw.adminTier) ? raw.adminTier : '',
    keepaliveOnly: raw.keepaliveOnly === true,
    createdAt: firstString(raw.createdAt) || now,
    updatedAt: firstString(raw.updatedAt) || now,
    lastSuccessAt: firstString(raw.lastSuccessAt),
    healthCheckedAt: firstString(raw.healthCheckedAt),
    healthCheckStatus: firstString(raw.healthCheckStatus),
    lastFailureAt: firstString(raw.lastFailureAt),
    lastError: firstString(raw.lastError),
    planName: firstString(raw.planName, raw.plan_name),
    modeVariantId: firstString(raw.modeVariantId, raw.mode_variant_id),
    routingVariantId: firstString(raw.routingVariantId, raw.routing_variant_id),
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.map(String).filter(Boolean) : [],
    providerMetadata: raw.providerMetadata && typeof raw.providerMetadata === 'object'
      ? raw.providerMetadata
      : {}
  };
}

function safeName(account) {
  const email = String(account.email || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const name = email || String(account.id);
  if (!name || /[\\/\0]/.test(name)) throw new Error('账号文件名无效。');
  return `${name}.json`;
}

class AccountStore {
  constructor({ configDir, fsImpl = fs, directoryName = 'accounts', platform = process.platform, permissions, readOnly = false } = {}) {
    if (!configDir) throw new Error('AccountStore requires configDir');
    this.fs = fsImpl;
    this.readOnly = readOnly;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(directoryName)) throw new Error('AccountStore directoryName is invalid');
    this.directory = path.join(configDir, directoryName);
    this.permissions = permissions || new AccountStoragePermissions({ fsImpl, platform });
  }

  ensureDirectory() {
    this.fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.permissions.directory(this.directory);
  }

  list() {
    if (this.readOnly) {
      try {
        if (!this.fs.lstatSync(this.directory).isDirectory()) throw Error('账号凭据目录无效。');
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    } else this.ensureDirectory();
    const accounts = [];
    for (const name of this.fs.readdirSync(this.directory)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.directory, name);
      // Permission failures must be visible instead of silently accepting a
      // credential file whose privacy cannot be established.
      if (this.readOnly) {
        if (!this.fs.lstatSync(file).isFile()) throw Error('账号凭据必须是普通文件。');
      } else this.permissions.file(file);
      try {
        const account = normalizeAccount(JSON.parse(this.fs.readFileSync(file, 'utf8')));
        if (account) {
          Object.defineProperty(account, sourceName, { value: name });
          accounts.push(account);
        }
      } catch {
        // One broken account file must not prevent other accounts from loading.
      }
    }
    return accounts.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  }

  attachProxyManager(manager) {
    this.proxies = manager;
    manager.recoverBinding(this);
  }

  hasBindingRevision(name, revision) {
    if (path.basename(name) !== name || !name.endsWith('.json') || !revision) throw Error('账号绑定恢复记录无效。');
    const target = path.join(this.directory, name);
    let committed;
    try {
      this.permissions.file(target);
      committed = JSON.parse(this.fs.readFileSync(target, 'utf8')).bindingRevision === revision;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      committed = false;
    }
    this.fs.rmSync(`${target}.${revision}.tmp`, { force: true });
    return committed;
  }

  save(value, { newGrant = false, expectedGrant = '', proxyId } = {}) {
    if (this.readOnly) throw Error('只读账号快照无法保存。');
    this.proxies?.recoverBinding(this);
    let account = normalizeAccount({ ...value, updatedAt: new Date().toISOString() });
    if (!account) throw new Error('账号凭据缺少 access token 和 refresh token。');
    const matches = this.list().filter(current => current.id === account.id
      || (account.subjectId && current.subjectId === account.subjectId)
      || (account.email && current.email.toLowerCase() === account.email.toLowerCase()));
    const existing = matches[0];
    if (matches.some(other => other.id !== existing.id)) {
      throw Object.assign(new Error('账号 ID、邮箱或用户标识指向不同的账号。'), { status: 409, code: 'account_identity_conflict' });
    }
    if (expectedGrant && (!existing || accountGrantGeneration(existing) !== expectedGrant)) return null;
    const sameCredentials = existing && credentialFingerprint(existing) === credentialFingerprint(account);
    // Normal refresh uses the CAS path. Any other credential replacement,
    // including an explicit reauthorization returning identical tokens, starts
    // a fresh generation that old asynchronous work cannot modify.
    account.grantGeneration = existing && !newGrant && (expectedGrant || sameCredentials)
      ? accountGrantGeneration(existing) : crypto.randomUUID();
    if (existing) {
      account.id = existing.id;
      account.createdAt = existing.createdAt;
      if (newGrant) {
        account.enabled = existing.enabled;
        account.weight = existing.weight;
        account.adminTier = existing.adminTier || '';
        account.keepaliveOnly = existing.keepaliveOnly === true;
      }
    }
    delete account.bindingRevision;
    if (existing?.bindingRevision) account.bindingRevision = existing.bindingRevision;
    // Keep an existing record at its original path across an email change.
    let name = existing?.[sourceName] || safeName(account);
    if (!existing && this.fs.existsSync(path.join(this.directory, name))) {
      name = `account-${crypto.createHash('sha256').update(String(account.id)).digest('hex')}.json`;
      if (this.fs.existsSync(path.join(this.directory, name))) throw Error('账号存储文件冲突，未写入。');
    }
    if (proxyId !== undefined) {
      if (!this.proxies) throw Error('账号出口管理未初始化。');
      return this.proxies.commitBinding(this, account, name, proxyId, (revision) => this.writeAccount(account, name, revision));
    }
    return this.writeAccount(account, name);
  }

  writeAccount(account, name, revision) {
    const target = path.join(this.directory, name);
    const temporary = `${target}.${revision || crypto.randomUUID()}.tmp`;
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      this.permissions.file(temporary);
      this.permissions.preserveOwner?.(temporary, target);
      this.fs.renameSync(temporary, target);
      this.permissions.file(target);
    } finally {
      try { this.fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    // If the account email became known after the first save, remove a stale
    // ID-named duplicate while leaving unrelated files untouched.
    for (const name of this.fs.readdirSync(this.directory)) {
      const file = path.join(this.directory, name);
      if (file === target || !name.endsWith('.json')) continue;
      try {
        const other = normalizeAccount(JSON.parse(this.fs.readFileSync(file, 'utf8')));
        const sameSubject = account.subjectId && other?.subjectId === account.subjectId;
        const sameEmail = account.email && other?.email && other.email.toLowerCase() === account.email.toLowerCase();
        if (other?.id === account.id || sameSubject || sameEmail) this.fs.unlinkSync(file);
      } catch { /* preserve unreadable user files */ }
    }
    return account;
  }

  updateCredentials(expected, updates) {
    const generation = accountGrantGeneration(expected);
    const current = this.list().find(account => account.id === expected.id);
    if (!current || accountGrantGeneration(current) !== generation) return null;
    const tokens = {};
    for (const key of ['accessToken', 'refreshToken', 'expiresAt', 'projectId', 'authMethod', 'oauthClient', 'accountTrack', 'aicodeScopeGranted']) {
      if (Object.hasOwn(updates, key)) tokens[key] = updates[key];
    }
    // No await between compare and atomic replace: concurrent operations in the
    // gateway cannot replace a newer grant or revert enabled/weight metadata.
    return this.save({ ...current, ...tokens }, { expectedGrant: generation });
  }

  update(id, updates, options) {
    const current = this.list().find((account) => account.id === id);
    if (!current) throw new Error(`找不到账号: ${id}`);
    return this.save({ ...current, ...updates, id: current.id, createdAt: current.createdAt }, options);
  }

  delete(id) {
    if (this.readOnly) throw Error('只读账号快照无法删除。');
    this.proxies?.recoverBinding(this);
    this.ensureDirectory();
    let removed = null;
    for (const name of this.fs.readdirSync(this.directory)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.directory, name);
      let account;
      try {
        account = normalizeAccount(JSON.parse(this.fs.readFileSync(file, 'utf8')));
      } catch {
        // Never delete an unreadable or unrelated user file based only on its
        // filename. Account deletion is matched against the stored account ID.
        continue;
      }
      if (account?.id !== id) continue;
      this.fs.unlinkSync(file);
      removed ||= account;
    }
    return removed;
  }
}

module.exports = { AccountStore, ADMIN_TIERS, accountId, normalizeAccount, accountGrantGeneration };
