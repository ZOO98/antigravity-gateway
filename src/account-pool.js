'use strict';

// 上游内容过滤（伪成功）识别，供降级链使用。
const { isFilteredClientText, filteredReplyError } = require('./upstream-content-filter');

const crypto = require('node:crypto');
const { isConversionError } = require('./conversion-errors');
const { isUnspecifiedResourceExhaustion, isModelCapacityFailure, hasAccountRateLimitEvidence, upstreamError, publicUpstreamMessage } = require('./agy-upstream-error');
const { executionSlots, waitBudget } = require('./admission-control');
const fs = require('node:fs');
const path = require('node:path');
const { DirectAntigravityProvider, DirectProviderError } = require('./direct-provider');
const { imageModelName, CAPTURED_IMAGE_MODEL, ImageModelError } = require('./image-model-config');
const { nativeCloudCodeFetch } = require('./agy-native-transport');
const { errorDetails, maskEmail } = require('./diagnostic-log');
const { ADMIN_TIERS, accountGrantGeneration } = require('./account-store');
const { ManagedAccountAuthProvider } = require('./managed-account-auth');
const { recheckSignal, probeAccountInference } = require('./account-recheck');
const { ModelRouteTable, ROUTE_FILE_NAME } = require('./model-routing');
const { requestContext } = require('./request-log');

const { SESSION_TTL_MS, TRANSIENT_COOLDOWN_MS, durationMs, retryDelay, geminiWeeklyPressure,
  geminiFiveHourResetTime, quotaRank, compareQuotaRanks, weightedPickWithRanks,
  quotaReserveReached, quotaRefreshInterval, boundedQuotaRefreshMs, LOW_QUOTA_REFRESH_MS, affinityTurnLimit } = require('./account-scheduling');
const { normalizeAffinity, affinityBinding, withinAffinity, reserveAffinity, deleteAffinity, pruneAffinities } = require('./session-affinity');
const ACCOUNT_HEALTH_STATES = new Set(['verification_required', 'authentication_error', 'access_denied']);
const PREMIUM_TIERS = new Set(['ultra20x', 'ultra5x', 'paidPro']);
const HYDROGEN_TIERS = new Set(['trialPro', 'free']);
const TOS_RECHECK_INTERVAL_MS = Math.max(60_000, Number(process.env.ANTIGRAVITY_TOS_RECHECK_INTERVAL_MS) || 30 * 60_000);
const TOS_RECHECK_COOLDOWN_MS = Math.max(60_000, Number(process.env.ANTIGRAVITY_TOS_RECHECK_COOLDOWN_MS) || 6 * 60 * 60_000);
const AUTH_RECHECK_COOLDOWN_MS = Math.max(60_000, Number(process.env.ANTIGRAVITY_AUTH_RECHECK_COOLDOWN_MS) || 30 * 60_000);
const AUTH_HARD_RECHECK_COOLDOWN_MS = Math.max(60_000, Number(process.env.ANTIGRAVITY_AUTH_HARD_RECHECK_COOLDOWN_MS) || 6 * 60 * 60_000);
const KEEPALIVE_INTERVAL_MS = Math.max(60_000, Number(process.env.ANTIGRAVITY_KEEPALIVE_INTERVAL_MS) || 25 * 60_000);

const TOS_RESTRICTION_PATTERN = /tos|terms\s+of\s+service|tos_violation|violation|access_denied|contact\s+(?:google\s+)?support|account\s+(?:has\s+been\s+)?(?:restricted|suspended|disabled|terminated|banned)|account_(?:restricted|disabled|suspended)|permanently_suspended|policy\s+violation|service_disabled|not\s+eligible\s+for/i;
const TRANSIENT_NETWORK_PATTERN = /fetch failed|network|upstream_network_error|native_transport_|native upstream connection|connection\s+(?:failed|refused|reset|closed|aborted|timed?\s*out)|connect\s+error|timeout|timed?\s*out|etimedout|econnreset|econnrefused|econnaborted|ehostunreach|enetunreach|enotfound|eai_again|epipe|socket|tls|ssl|dns|proxy\s+(?:error|timeout|connect|auth)|bad\s+gateway|service\s+unavailable|gateway\s+timeout/i;
const GEO_RESTRICTION_PATTERN = /user\s+location\s+is\s+not\s+supported/i;

function collectErrorChain(error, maxDepth = 5) {
  const parts = [];
  const seen = new Set();
  let cur = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < maxDepth && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (cur.name) parts.push(String(cur.name));
    if (cur.code !== undefined && cur.code !== '') parts.push(String(cur.code));
    if (cur.message) parts.push(String(cur.message));
    if (cur.details) parts.push(String(cur.details));
    cur = cur.cause;
  }
  return parts.join(' ');
}

function tierPolicyForModel(model) {
  const id = String(model || '').replace(/^models\//, '').trim().toLowerCase();
  if (!id) return null;
  if (/^(?:gemini-4-hydrogen|gemini-3\.8-flash|gemini-helium)(?:[-.]|$)/.test(id)) return { kind: 'hydrogen', tiers: HYDROGEN_TIERS };
  if (/^(?:gemini-4-(?:neon|carbon|argon)|claude-)/.test(id)) return { kind: 'premium', tiers: PREMIUM_TIERS };
  return null;
}

function isTosHealthEntry(entry) {
  if (!entry || (entry.account?.enabled === false && entry.account?.keepaliveOnly !== true)) return false;
  if (entry.healthState === 'access_denied') return true;
  const text = `${entry.healthReason || ''} ${entry.healthMessage || ''} ${entry.lastError || ''}`;
  return TOS_RESTRICTION_PATTERN.test(text);
}
function quotaReserveError() {
  return new DirectProviderError('对应模型组已进入额度保留区（5h保留10%，周保留5%），请等待额度恢复后重试。', {
    code: 'quota_reserve_reached', status: 429
  });
}

function errorCategory(error) {
  if (isConversionError(error)) return 'request';
  const status = Number(error?.status) || 0;
  const source = collectErrorChain(error);
  if (error?.code === 'request_timeout' || error?.code === 'request_aborted' || error?.name === 'AbortError'
    || /请求已取消|网关请求超时/i.test(source)
    || (/\babort(?:ed|error)\b/i.test(source) && !/timeout|timed?\s*out/i.test(source))) {
    return 'request';
  }
  if (isModelCapacityFailure(status, error?.details)) return 'capacity';
  if (status === 429 || /resource.*exhausted|quota|rate.?limit/i.test(source)) return 'quota';
  // 5xx / 407 / 408 / 425 and network/proxy/timeout failures are NEVER account
  // credential invalidation, even when raised during OAuth token refresh.
  if (status === 407 || status === 408 || status === 425 || status >= 500) return 'transient';
  if (GEO_RESTRICTION_PATTERN.test(source)) return 'transient';
  if (TRANSIENT_NETWORK_PATTERN.test(source)) return 'transient';
  if (status === 401 || status === 403
    || (status >= 400 && status < 500 && /(?:direct_refresh_failed|local_agy_refresh_failed)/i.test(source))
    || /invalid_grant|refresh[_ ]token|local_agy_auth_missing|local_agy_auth_invalid|local_agy_refresh_missing|local_agy_client_credentials_missing|direct_auth_missing|direct_refresh_token_missing|direct_client_credentials_missing|auth.*missing|未找到本地\s*agy\s*登录态|本地\s*agy\s*登录态(?:缺少|没有可用)|unauthenticated|permission.?denied|forbidden|verify\s*your\s*account|account.*verif|security.*challenge/i.test(source)
    || TOS_RESTRICTION_PATTERN.test(source)) {
    return 'account';
  }
  return 'request';
}

function accountHealth(error) {
  const status = Number(error?.status) || 0;
  const source = collectErrorChain(error);
  if (/verify\s*your\s*account|account.*verif|security.*challenge|安全核验|验证.*账号/i.test(source)) {
    return {
      state: 'verification_required',
      reason: 'google_account_verification',
      message: 'Google 要求完成账号安全核验；该账号已暂停路由，请完成核验或重新授权。'
    };
  }
  if (TOS_RESTRICTION_PATTERN.test(source)) {
    return {
      state: 'access_denied',
      reason: 'account_access_denied',
      message: 'Google 拒绝该账号访问（TOS/风控受限）；该账号已暂停路由，仅在显式推理重检通过后恢复。'
    };
  }
  if (status === 401 || /direct_refresh_failed|local_agy_refresh_failed|invalid_grant|refresh[_ ]token|auth.*missing|登录态|unauthenticated/i.test(source)) {
    return {
      state: 'authentication_error',
      reason: 'authentication_failed',
      message: '账号凭据已失效或认证失败；该账号已暂停路由，请重新授权。'
    };
  }
  return {
    state: 'access_denied',
    reason: 'account_access_denied',
    message: 'Google 拒绝该账号访问；该账号已暂停路由，请检查账号状态后重新授权。'
  };
}

function normalizedPersistentState(raw = {}) {
  const affinities = raw?.affinities && typeof raw.affinities === 'object' ? raw.affinities : {};
  const health = raw?.health && typeof raw.health === 'object' ? raw.health : {};
  const removedIdentities = Array.isArray(raw?.removedIdentities) ? raw.removedIdentities.map(String).filter(Boolean) : [];
  return { affinities, health, removedIdentities };
}

function accountIdentityKeys(account = {}) {
  return [
    account.subjectId ? `subject:${String(account.subjectId).trim()}` : '',
    account.email ? `email:${String(account.email).trim().toLowerCase()}` : ''
  ].filter(Boolean).map((value) => crypto.createHash('sha256').update(value).digest('hex'));
}

function accountFingerprint(account = {}) {
  return crypto.createHash('sha256').update([
    account.id,
    account.refreshToken,
    account.projectId,
    account.clientId
  ].map((value) => String(value || '')).join('\0')).digest('hex');
}

// 只有「池子无候选 / 上游配额或限流」这类错误才值得换一个模型再试一次。
// 参数错误、鉴权失败、来源禁用、取消/超时都不在此列，避免掩盖真实缺陷。
function fallbackEligible(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === 'model_route_denied' || code === 'request_aborted' || code === 'request_timeout'
    || code === 'account_changed' || code === 'invalid_request') return false;
  if (code === 'account_pool_unavailable') return true;
  // 内容过滤命中 → 允许走 model-routes.json 的 fallbacks 链。
  if (code === 'upstream_content_filtered') return true;
  const status = Number(error.status || 0);
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  return /RESOURCE_EXHAUSTED|exhausted|quota|rate.?limit|no (?:available |usable )?account|model.?busy/i.test(String(error.message || ''));
}

// Align existing numeric resets_at / resets_in_seconds JSON fields in an
// upstream 429 error body with the pool's earliest recovering account deadline
// (CLIProxyAPI #9365 / a0d7e29).
function reconcilePoolCooldownDetails(details, deadlineMs, nowMs = Date.now()) {
  if (typeof details !== 'string' || !details.trim() || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    return details;
  }
  let parsed;
  try { parsed = JSON.parse(details); } catch { return details; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return details;
  const resetsAt = Math.ceil(deadlineMs / 1000);
  const resetsInSeconds = Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
  let changed = false;
  const rewrite = (container) => {
    if (!container || typeof container !== 'object' || Array.isArray(container)) return;
    if (typeof container.resets_at === 'number' && Number.isFinite(container.resets_at)) {
      container.resets_at = resetsAt;
      changed = true;
    }
    if (typeof container.resets_in_seconds === 'number' && Number.isFinite(container.resets_in_seconds)) {
      container.resets_in_seconds = resetsInSeconds;
      changed = true;
    }
  };
  const rootType = String(parsed.type || parsed.error_type || '').trim().toLowerCase();
  const rootCode = String(parsed.code || '').trim().toLowerCase();
  if (rootType === 'usage_limit_reached' || rootCode === 'usage_limit_reached' || rootCode === 'subscription_sharing_usage_limit_exceeded') {
    rewrite(parsed);
  }
  if (parsed.error && typeof parsed.error === 'object') rewrite(parsed.error);
  if (parsed.body?.error && typeof parsed.body.error === 'object') rewrite(parsed.body.error);
  if (parsed.response?.error && typeof parsed.response.error === 'object') rewrite(parsed.response.error);
  return changed ? JSON.stringify(parsed) : details;
}

class AccountPool {
  constructor({ store, fallbackProvider, usageStore, agyPath = '', fetchImpl = nativeCloudCodeFetch, providerFactory, fsImpl = fs, stateFile = '', now = () => Date.now(), proxyManager, diagnosticReporter, directoryGuard = null, capacityWaitBudget = waitBudget } = {}) {
    this.store = store;
    if (proxyManager) store.attachProxyManager(proxyManager);
    this.fallbackProvider = fallbackProvider;
    this.usageStore = usageStore;
    this.agyPath = agyPath;
    this.fetchImpl = fetchImpl;
    this.fs = fsImpl;
    this.now = now;
    this.capacityWaitBudget = capacityWaitBudget;
    this.modelCapacity = new Map();
    this.diagnosticReporter = typeof diagnosticReporter === 'function' ? diagnosticReporter : null;
    this.directoryGuard = directoryGuard;
    this.lastUnavailableDiagnosticAt = -Infinity;
    this.stateFile = stateFile || path.join(path.dirname(this.store.directory), 'state', 'account-pool.json');
    this.providerFactory = providerFactory || ((account) => {
      const report = (event, fields) => this.reportDiagnostic(event, account, fields);
      const accountFetch = proxyManager ? proxyManager.accountFetch(account.id, this.fetchImpl) : this.fetchImpl;
      return new DirectAntigravityProvider({
        fetchImpl: accountFetch,
        diagnosticReporter: report,
        directoryGuard: this.directoryGuard,
        localAuth: new ManagedAccountAuthProvider({
          account,
          store: this.store,
          fetchImpl: accountFetch,
          agyPath: this.agyPath,
          diagnosticReporter: report
        })
      });
    });
    this.entries = new Map();
    this.sessions = new Map();
    this.health = new Map();
    this.rechecks = new Map();
    this.removedIdentities = new Set();
    this.weights = new Map();
    this.admission = executionSlots;
    this.modelSupporters = new Map();
    // 显式模型白名单：命中时是路由权威，目录探测结果只作参考。
    this.modelRoutes = new ModelRouteTable(path.join(path.dirname(this.stateFile), ROUTE_FILE_NAME), { fsImpl: this.fs, now: this.now });
    this.modelRoutes.load(true);
    this.reportDiagnostic('model_routes_loaded', null, this.modelRoutes.describe());
    // 单支撑模型的串行闸门（同账号同时只发一个上游请求，避开上游并发限流）。
    this.modelLocks = new Map();
    this.softAvoid429 = new Map();
    this.modelCatalogsReady = false;
    this.modelCatalogDiscovery = null;
    this.tosRecheckTimer = null;
    this.tosRecheckRunning = false;
    this.lastTosAutoRecheckAt = new Map();
    this.authRecheckRunning = false;
    this.lastAuthAutoRecheckAt = new Map();
    this.loadState();
    this.reload();
    this.saveAccountTiersSnapshot();
    this.keepaliveTimer = null;
    this.keepaliveRunning = false;
    if (!this.store?.readOnly && process.env.ANTIGRAVITY_DISABLE_TOS_AUTO_RECHECK !== '1') {
      this.startTosRecheckTimer();
      this.startKeepaliveTimer();
    }
  }

  startKeepaliveTimer() {
    if (this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => {
      this.runKeepaliveTick().catch(() => {});
    }, KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref?.();
  }

  async runKeepaliveTick() {
    if (this.keepaliveRunning) return { checked: [], skipped: 'already_running' };
    this.keepaliveRunning = true;
    const checked = [];
    try {
      const targets = [...this.entries.values()].filter((entry) => entry.account?.keepaliveOnly === true);
      for (const entry of targets) {
        const id = entry.account.id;
        if (!this.isAccountHealthy(entry)) {
          // Unhealthy/TOS keepalive accounts are handled by TOS auto-recheck
          checked.push({ id, email: entry.account.email, ok: false, skipped: entry.healthState });
          continue;
        }
        try {
          if (typeof entry.provider?.probeAuthentication === 'function') {
            await entry.provider.probeAuthentication(AbortSignal.timeout(25_000));
          }
          this.refreshAccountQuota(entry, { force: true, summaryOnly: false });
          checked.push({ id, email: entry.account.email, ok: true });
          this.reportDiagnostic('keepalive_tick_ok', entry.account, {});
        } catch (err) {
          checked.push({ id, email: entry.account.email, ok: false, error: err?.message || String(err) });
          this.reportDiagnostic('keepalive_tick_failed', entry.account, { error: err?.message || String(err) });
        }
      }
      return { checked };
    } finally {
      this.keepaliveRunning = false;
    }
  }

  startTosRecheckTimer() {
    if (this.tosRecheckTimer) return;
    this.tosRecheckTimer = setInterval(() => {
      this.runTosAutoRecheck().catch(() => {});
      this.runAuthAutoRecheck().catch(() => {});
    }, TOS_RECHECK_INTERVAL_MS);
    this.tosRecheckTimer.unref?.();
  }

  async runAuthAutoRecheck({ force = false } = {}) {
    if (this.authRecheckRunning) return { checked: [], skipped: 'already_running' };
    this.authRecheckRunning = true;
    const checked = [];
    try {
      const now = this.now();
      const targets = [...this.entries.values()].filter((entry) => {
        if (!entry || (entry.account?.enabled === false && entry.account?.keepaliveOnly !== true)) return false;
        if (entry.healthState !== 'authentication_error') return false;
        if (force) return true;
        const persistedLastError = this.health.get(entry.account.id)?.lastError || '';
        const hardRevoked = /invalid_grant|expired\s+or\s+revoked|\brevoked\b/i.test(`${entry.lastError || ''} ${persistedLastError}`);
        const cooldown = hardRevoked ? AUTH_HARD_RECHECK_COOLDOWN_MS : AUTH_RECHECK_COOLDOWN_MS;
        const lastAttempt = this.lastAuthAutoRecheckAt.get(entry.account.id) || 0;
        const sinceTs = Date.parse(entry.healthSince || '') || 0;
        const last = Math.max(lastAttempt, sinceTs);
        return !last || (now - last) >= cooldown;
      });
      for (const entry of targets) {
        const id = entry.account.id;
        this.lastAuthAutoRecheckAt.set(id, this.now());
        try {
          const res = await this.recheckAccount(id);
          checked.push({ id, email: entry.account.email, recovered: Boolean(res?.recovered), unchanged: Boolean(res?.unchanged) });
          this.reportDiagnostic('auth_auto_recheck_completed', entry.account, { recovered: Boolean(res?.recovered) });
        } catch (err) {
          checked.push({ id, email: entry.account.email, recovered: false, error: err?.message || String(err) });
          this.reportDiagnostic('auth_auto_recheck_failed', entry.account, { error: err?.message || String(err) });
        }
      }
      return { checked };
    } finally {
      this.authRecheckRunning = false;
    }
  }

  async runTosAutoRecheck({ force = false } = {}) {
    if (this.tosRecheckRunning) return { checked: [], skipped: 'already_running' };
    this.tosRecheckRunning = true;
    const checked = [];
    try {
      const now = this.now();
      const targets = [...this.entries.values()].filter((entry) => {
        if (!isTosHealthEntry(entry)) return false;
        if (force) return true;
        const lastAttempt = this.lastTosAutoRecheckAt.get(entry.account.id) || 0;
        const checkedTs = Date.parse(entry.account.healthCheckedAt || '') || 0;
        const last = Math.max(lastAttempt, checkedTs);
        return !last || (now - last) >= TOS_RECHECK_COOLDOWN_MS;
      });
      for (const entry of targets) {
        const id = entry.account.id;
        this.lastTosAutoRecheckAt.set(id, this.now());
        try {
          const res = await this.recheckAccount(id);
          checked.push({ id, email: entry.account.email, recovered: Boolean(res?.recovered), unchanged: Boolean(res?.unchanged) });
          this.reportDiagnostic('tos_auto_recheck_completed', entry.account, { recovered: Boolean(res?.recovered) });
        } catch (err) {
          checked.push({ id, email: entry.account.email, recovered: false, error: err?.message || String(err) });
          this.reportDiagnostic('tos_auto_recheck_failed', entry.account, { error: err?.message || String(err) });
        }
      }
      return { checked };
    } finally {
      this.tosRecheckRunning = false;
    }
  }

  bindDirectoryGuard(guard) {
    this.directoryGuard = guard;
    this.fallbackProvider?.bindDirectoryGuard?.(guard);
    for (const entry of this.entries.values()) {
      entry.provider?.bindDirectoryGuard?.(guard);
    }
  }

  reportDiagnostic(event, account, fields = {}) {
    if (!this.diagnosticReporter) return;
    try {
      this.diagnosticReporter(event, {
        ...(account ? {
          accountId: String(account.id || ''),
          account: maskEmail(account.email),
          accountSource: String(account.source || 'managed-account')
        } : {}),
        ...fields
      });
    } catch {
      // Diagnostics must never affect routing or authentication.
    }
  }

  loadState() {
    let state;
    try { state = normalizedPersistentState(JSON.parse(this.fs.readFileSync(this.stateFile, 'utf8'))); }
    catch { state = normalizedPersistentState(); }
    for (const [routingKey, value] of Object.entries(state.affinities)) {
      const at = Number(value?.at);
      if (routingKey && value?.accountId && Number.isFinite(at)) {
        this.sessions.set(routingKey, normalizeAffinity({ ...value, at }, this.now()));
      }
    }
    for (const [accountId, value] of Object.entries(state.health)) {
      if (accountId && ACCOUNT_HEALTH_STATES.has(value?.state)) this.health.set(accountId, { ...value });
    }
    for (const key of state.removedIdentities) this.removedIdentities.add(key);
  }

  saveAccountTiersSnapshot() {
    try {
      const tiersFile = path.join(path.dirname(this.stateFile), 'account-tiers.json');
      const tiers = {};
      const keepalive = [];
      const excluded = [];
      for (const entry of this.entries.values()) {
        tiers[entry.account.id] = entry.account.adminTier || '';
        if (entry.account.keepaliveOnly === true) keepalive.push(entry.account.id);
        else if (entry.account.enabled === false || !this.isAccountHealthy(entry)) excluded.push(entry.account.id);
      }
      this.fs.mkdirSync(path.dirname(tiersFile), { recursive: true });
      this.fs.writeFileSync(tiersFile, JSON.stringify({ tiers, keepalive, excluded }, null, 2) + '\n', { mode: 0o600 });
    } catch {}
  }

  saveState() {
    this.saveAccountTiersSnapshot();
    if (this.store.readOnly) return;
    clearTimeout(this.affinitySaveTimer);
    this.affinitySaveTimer = null;
    try {
      this.fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const affinities = Object.fromEntries([...this.sessions].map(([routingKey, value]) => [routingKey, normalizeAffinity(value)]));
      const health = Object.fromEntries(this.health);
      const temporary = `${this.stateFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
      this.fs.writeFileSync(temporary, `${JSON.stringify({
        version: 1,
        affinityTtlHours: SESSION_TTL_MS / 3_600_000,
        savedAt: new Date(this.now()).toISOString(),
        affinities,
        health,
        removedIdentities: [...this.removedIdentities]
      }, null, 2)}\n`);
      this.fs.renameSync(temporary, this.stateFile);
      for (const value of this.sessions.values()) value.persistedAt = value.at;
    } catch {
      // Routing persistence is an optimization. A read-only or full disk must
      // never prevent the gateway from serving requests with in-memory state.
    }
  }

  reload() {
    const old = this.entries;
    const next = new Map();
    let stateChanged = false;
    const changedEntries = [];
    for (const account of this.store.list()) {
      // Directory separation is not enough if a credential file was copied
      // or imported into the wrong store. Never hand a Robin grant to the
      // Cloud Code auth/provider path; legacy accounts remain Cloud Code.
      if (account.providerType === 'robin' || account.accountType === 'gemini-app') continue;
      const previous = old.get(account.id);
      const generation = accountGrantGeneration(account);
      const sameGrant = previous?.grantGeneration === generation;
      const persistedHealth = this.health.get(account.id);
      const healthMatches = persistedHealth?.grantGeneration
        ? persistedHealth.grantGeneration === generation
        : Boolean(persistedHealth);
      // First upgrade must preserve an existing quarantine even if the old
      // token-inclusive fingerprint changed. Bind it to the current generation
      // conservatively; only explicit recovery or a new grant can clear it.
      if (persistedHealth && !persistedHealth.grantGeneration && (!previous || sameGrant)) {
        persistedHealth.grantGeneration = generation;
        persistedHealth.accountFingerprint = accountFingerprint(account);
        stateChanged = true;
      }
      if (persistedHealth && (!healthMatches || (previous && !sameGrant))) {
        this.health.delete(account.id);
        this.reportDiagnostic('account_health_cleared', account, {
          trigger: 'credential_fingerprint_changed',
          previousState: persistedHealth.state || ''
        });
        stateChanged = true;
      }
      const activeHealth = this.health.get(account.id);
      // An in-flight callback keeps this exact object. Ordinary reloads and
      // enabled/weight edits must not detach health or cooldown from routing.
      if (previous && !sameGrant) previous.provider?.localAuth?.disable?.();
      const entry = sameGrant ? previous : {
            account,
            grantGeneration: generation,
            provider: this.providerFactory(account),
            cooldownUntil: 0,
            modelCooldowns: new Map(),
            supportedModels: null,
            modelCatalogChecked: false,
            lastSuccessAt: account.lastSuccessAt || '',
            lastFailureAt: account.lastFailureAt || '',
            lastError: account.lastError || ''
          };
      entry.account = { ...account, grantGeneration: generation };
      entry.healthState = activeHealth?.state || 'available';
      entry.healthReason = activeHealth?.reason || '';
      entry.healthSince = activeHealth?.since || '';
      entry.healthMessage = activeHealth?.message || '';
      if (activeHealth?.lastError && !entry.lastError) entry.lastError = activeHealth.lastError;
      if (activeHealth?.lastError) entry.lastError = activeHealth.lastError;
      next.set(account.id, entry);
      if (!previous || previous.provider !== entry.provider) changedEntries.push(entry);
    }
    for (const [accountId, entry] of old) {
      if (!next.has(accountId)) entry.provider?.localAuth?.disable?.();
    }
    for (const accountId of this.health.keys()) {
      if (!next.has(accountId)) { this.health.delete(accountId); stateChanged = true; }
    }
    this.entries = next;
    this.rebuildModelSupporters();
    this.modelCatalogsReady = [...this.entries.values()]
      .filter((entry) => entry.account.enabled !== false && this.isAccountHealthy(entry))
      .every((entry) => entry.modelCatalogChecked);
    if (this.cleanupSessions({ persist: false })) stateChanged = true;
    if (stateChanged) this.saveState();
    for (const entry of changedEntries) this.refreshAccountQuota(entry, { force: true, summaryOnly: false });
    this.reportDiagnostic('account_pool_loaded', null, {
      accountCount: this.entries.size,
      availableCount: [...this.entries.values()].filter((entry) => entry.healthState === 'available').length,
      unhealthyCount: [...this.entries.values()].filter((entry) => entry.healthState !== 'available').length,
      persistedAffinityCount: this.sessions.size
    });
    return this.status();
  }

  hasManagedAccounts() { return this.entries.size > 0; }

  canUseFallback() { return this.removedIdentities.size === 0; }

  noAccountError(model = '', retry) {
    if (model && [...this.entries.values()].some(entry => entry.account.enabled !== false
      && this.isAccountHealthy(entry) && this.quotaProtected(entry, model))) return quotaReserveError();
    const now = this.now();
    if (now - this.lastUnavailableDiagnosticAt >= 10_000) {
      this.lastUnavailableDiagnosticAt = now;
      const states = {};
      for (const entry of this.entries.values()) {
        const state = entry.account.enabled === false ? 'disabled'
          : entry.healthState !== 'available' ? entry.healthState
            : entry.cooldownUntil > now ? 'cooldown' : 'available';
        states[state] = (states[state] || 0) + 1;
      }
      this.reportDiagnostic('account_pool_unavailable', null, { model, states });
    }
    const { remainingMs, modelCooldown } = this.cooldownState(model, now);
    const error = new DirectProviderError(model
      ? `当前没有可用于模型 ${model} 的 Antigravity 账号。`
      : '当前账号池没有可用的 Antigravity 账号。', {
      code: 'account_pool_unavailable', status: 429, retryAfterMs: remainingMs
    });
    error.localCooldownMs = remainingMs;
    if (remainingMs > 0) error.poolCooldownDeadlineMs = now + remainingMs;
    const original = modelCooldown?.retry;
    if (retry?.id && original?.id === retry.id && original.scope === retry.scope()) {
      error.firstUpstream429 = original.firstUpstream429;
      error.rateLimitRetryId = original.id;
    }
    return error;
  }

  cooldownState(model, now = this.now()) {
    if (!model) return { remainingMs: 0 };
    let first = Infinity;
    let modelCooldown;
    for (const entry of this.entries.values()) {
      if (!this.isModelCandidate(entry, model, now)) continue;
      const cooldown = entry.modelCooldowns.get(model);
      const until = Math.max(entry.cooldownUntil, cooldown?.until || 0);
      if (until <= now) return { remainingMs: 0 };
      if (until < first) {
        first = until;
        modelCooldown = entry.cooldownUntil <= now ? cooldown : undefined;
      } else if (until === first) {
        // Two accounts can make the same wait applicable. Neither alone owns it.
        modelCooldown = undefined;
      }
    }
    return { remainingMs: Number.isFinite(first) ? first - now : 0, modelCooldown };
  }

  describeRateLimit(error, remainingMs, cooldown, retry) {
    const now = this.now();
    const poolRemainingMs = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;
    error.localCooldownMs = poolRemainingMs;
    // Align terminal pool-wide 429 cooldown Retry-After / resets_in_seconds /
    // resets_at with the earliest recovering account deadline in the pool,
    // while preserving upstream Retry-After headers on explicit upstream 429
    // evidence responses that already carry local_cooldown_seconds separately
    // (CLIProxyAPI #9365 + Bailey upstream-429-http contract).
    if (poolRemainingMs > 0) {
      error.poolCooldownDeadlineMs = now + poolRemainingMs;
      const reconciledDetails = error.details
        ? reconcilePoolCooldownDetails(error.details, error.poolCooldownDeadlineMs, now)
        : error.details;
      const detailsReconciled = reconciledDetails !== error.details;
      if (detailsReconciled) error.details = reconciledDetails;
      if (error.firstUpstream429 && !detailsReconciled) {
        error.retryAfterMs = Math.max(Number(error.retryAfterMs) || 0, poolRemainingMs);
      } else {
        error.retryAfterMs = poolRemainingMs;
      }
    } else {
      error.retryAfterMs = Math.max(Number(error.retryAfterMs) || 0, 0);
    }
    if (retry && cooldown?.until > now && error.firstUpstream429) {
      cooldown.retry = {
        id: crypto.randomUUID(), scope: retry.scope(), firstUpstream429: error.firstUpstream429
      };
      error.rateLimitRetryId = cooldown.retry.id;
    }
    return error;
  }

  cleanupSessions({ persist = true } = {}) {
    const changed = pruneAffinities(this.sessions, this.entries, this.now());
    if (changed && persist) this.saveState();
    return changed;
  }

  bindSession(routingKey, accountId, model = '') {
    if (!routingKey) return;
    this.reserveSession(routingKey, accountId, model)(true);
    this.saveAccountTiersSnapshot();
    this.saveState();
  }

  scheduleAffinitySave() {
    if (this.affinitySaveTimer) return;
    this.affinitySaveTimer = setTimeout(() => this.saveState(), 1000);
    this.affinitySaveTimer.unref?.();
  }

  reserveSession(routingKey, accountId, model, { bindRouting = true } = {}) {
    const bound = affinityBinding(this.sessions.get(routingKey), model, 'cloudcode');
    // An auxiliary image on the parent's account consumes its turn budget,
    // but auxiliary fallback cannot create or migrate the parent binding.
    if (!bindRouting && bound?.accountId !== accountId) return () => {};
    const entry = this.entries.get(accountId);
    const limit = affinityTurnLimit(entry && this.reserveSnapshot(entry), this.now(), model, 'cloudcode');
    return reserveAffinity(this.sessions, routingKey, accountId, model, 'cloudcode', this.now(), limit, () => this.scheduleAffinitySave());
  }

  deleteSession(routingKey, model, expectedAccountId) {
    if (routingKey && deleteAffinity(this.sessions, routingKey, model, 'cloudcode', expectedAccountId)) this.saveState();
  }

  isCurrentEntry(entry) {
    return Boolean(entry && this.entries.get(entry.account.id) === entry
      && entry.grantGeneration === accountGrantGeneration(entry.account));
  }

  markAccountIssue(entry, error, context = {}) {
    if (!this.isCurrentEntry(entry)) return false;
    const health = accountHealth(error);
    const previousState = entry.healthState;
    const currentAccount = entry.provider?.localAuth?.account || entry.account;
    if (currentAccount?.id === entry.account.id && accountGrantGeneration(currentAccount) === entry.grantGeneration) {
      // Authentication refresh owns credential fields only, never dashboard
      // enable/weight settings that may have changed during its await.
      for (const key of ['accessToken', 'refreshToken', 'expiresAt', 'projectId', 'authMethod']) {
        entry.account[key] = currentAccount[key];
      }
    }
    const baseErrorText = String(publicUpstreamMessage(error) || error || '');
    const detailText = error?.details ? String(error.details).trim() : '';
    const lastErrorText = detailText && !baseErrorText.includes(detailText)
      ? `${baseErrorText} (${detailText})`
      : baseErrorText;
    const record = {
      ...health,
      since: new Date(this.now()).toISOString(),
      accountFingerprint: accountFingerprint(entry.account),
      grantGeneration: entry.grantGeneration,
      lastError: lastErrorText.slice(0, 1000)
    };
    entry.healthState = record.state;
    entry.healthReason = record.reason;
    entry.healthSince = record.since;
    entry.healthMessage = record.message;
    entry.lastError = record.lastError;
    entry.cooldownUntil = 0;
    this.health.set(entry.account.id, record);
    this.saveState();
    this.reportDiagnostic('account_health_quarantined', entry.account, {
      trigger: context.source || 'unknown',
      previousState,
      state: record.state,
      reason: record.reason,
      category: errorCategory(error),
      ...errorDetails(error)
    });
  }

  observeAccountFailure(entry, error, context = {}) {
    if (!this.isCurrentEntry(entry) || errorCategory(error) !== 'account') return false;
    entry.lastFailureAt = new Date(this.now()).toISOString();
    entry.lastError = String(publicUpstreamMessage(error) || error || '');
    this.markAccountIssue(entry, error, context);
    return true;
  }

  isAccountHealthy(entry) {
    return entry?.healthState === 'available';
  }

  isRemovedIdentity(identity) {
    return accountIdentityKeys(identity).some((key) => this.removedIdentities.has(key));
  }

  clearAccountIssue(entry, context = {}) {
    if (!this.isCurrentEntry(entry)) return false;
    const previousState = entry.healthState;
    const source = String(context.source || 'unknown');
    // TOS ban hardening: normal quota refresh, catalog discovery, keepalive or
    // cross-model probes must NEVER clear access_denied. Only explicit
    // recheckAccount (manual or runTosAutoRecheck with real inference probe)
    // or explicit credential replacement may recover a TOS-marked account.
    if (previousState === 'access_denied' && source !== 'manual_recheck' && source !== 'credential_replacement') {
      return false;
    }
    if (previousState === 'access_denied' && source === 'manual_recheck' && context.inferenceVerified === false) {
      return false;
    }
    this.health.delete(entry.account.id);
    entry.healthState = 'available';
    entry.healthReason = '';
    entry.healthSince = '';
    entry.healthMessage = '';
    entry.lastError = '';
    entry.cooldownUntil = 0;
    entry.supportedModels = null;
    entry.modelCatalogChecked = false;
    this.rebuildModelSupporters();
    this.modelCatalogsReady = false;
    this.saveState();
    this.reportDiagnostic('account_health_cleared', entry.account, {
      trigger: source,
      previousState
    });
    return true;
  }

  currentRecheckEntry(entry) {
    const current = this.entries.get(entry.account.id);
    const latest = this.store.list().find(account => account.id === entry.account.id);
    const owned = entry.provider.localAuth?.account || entry.account;
    if (current !== entry || !latest || (latest.enabled === false && latest.keepaliveOnly !== true)
      || accountGrantGeneration(latest) !== entry.grantGeneration
      || accountFingerprint(latest) !== accountFingerprint(owned)) {
      throw new DirectProviderError('账号已删除、停用或凭据已更换，请重新检测当前账号。', {
        code: 'account_recheck_changed', status: 409
      });
    }
    current.account = { ...latest, grantGeneration: entry.grantGeneration };
    // Token renewal during a failed recheck is not service recovery. Keep the
    // quarantine bound to the renewed credential instead of clearing on reload.
    const health = this.health.get(latest.id);
    if (health && health.accountFingerprint !== accountFingerprint(latest)) {
      health.accountFingerprint = accountFingerprint(latest);
      health.grantGeneration = entry.grantGeneration;
      this.saveState();
    }
    return current;
  }

  async recheckAccount(accountId, { signal } = {}) {
    // v1.7.4 backport (LeeFeee): 同一账号的重复检测合并为一次在途请求。
    if (this.rechecks.has(String(accountId))) return this.rechecks.get(String(accountId));
    const entry = this.entries.get(String(accountId || ''));
    if (!entry) throw new DirectProviderError('账号不存在或已被删除。', { code: 'account_not_found', status: 404 });
    if (entry.account.enabled === false && entry.account.keepaliveOnly !== true) throw new DirectProviderError('账号已停用，无法重新检测。', { code: 'account_disabled', status: 409 });
    if (!ACCOUNT_HEALTH_STATES.has(entry.healthState)) {
      this.reportDiagnostic('account_recheck_skipped', entry.account, { state: entry.healthState, reason: 'account_not_unhealthy' });
      return { account: this.status().find((item) => item.id === entry.account.id), unchanged: true };
    }
    const pending = Promise.resolve().then(() => this.recheckEntry(entry, recheckSignal(signal))).finally(() => {
      if (this.rechecks.get(entry.account.id) === pending) this.rechecks.delete(entry.account.id);
    });
    this.rechecks.set(entry.account.id, pending);
    return pending;
  }

  // 上游 .48 删除了旧版 currentRecheckEntry，统一使用上面带 grantGeneration
  // 校验的新版；本地 0008「真实推理重检」只保留 recheckEntry 与 recheckAccount 入口。
  async recheckEntry(entry, signal) {
    const startedAt = this.now();
    const isTos = isTosHealthEntry(entry);
    this.reportDiagnostic('account_recheck_started', entry.account, {
      state: entry.healthState,
      reason: entry.healthReason,
      credentialExpiresAt: String(entry.account.expiresAt || ''),
      hasAccessToken: Boolean(entry.account.accessToken),
      hasRefreshToken: Boolean(entry.account.refreshToken)
    });
    try {
      await entry.provider.probeAuthentication(signal);
      // 鉴权 200 ≠ 推理可用：目录正常但推理 403/TOS_VIOLATION 的软封禁只有真实
      // 推理才能抓出。探针走最便宜的 flash 模型，独立会话、不进池、不落请求日志。
      const models = await entry.provider.listModels(signal, { force: true });
      this.currentRecheckEntry(entry);
      this.reportDiagnostic('account_recheck_inference_started', entry.account);
      const probeResult = await probeAccountInference(entry.provider, models, signal);
      const inferenceVerified = !probeResult?.skipped;
      if (isTos && !inferenceVerified) {
        throw new DirectProviderError('TOS 受限账号缺少可执行真实推理探针的可用模型，保持 access_denied 状态。', {
          code: 'tos_inference_probe_required', status: 503
        });
      }
      const { model } = probeResult || { model: '' };
      const current = this.currentRecheckEntry(entry);
      current.lastSuccessAt = new Date(this.now()).toISOString();
      this.clearAccountIssue(current, { source: 'manual_recheck', inferenceVerified });
      this.refreshAccountQuota(current, { force: true, summaryOnly: false });
      this.reportDiagnostic('account_recheck_succeeded', current.account, { durationMs: this.now() - startedAt, model, inferenceVerified });
      return { account: this.status().find((item) => item.id === entry.account.id), recovered: true };
    } catch (error) {
      const current = this.currentRecheckEntry(entry);
      const category = errorCategory(error);
      if (category === 'account') this.observeAccountFailure(current, error, { source: 'manual_recheck' });
      this.reportDiagnostic('account_recheck_failed', entry.account, {
        durationMs: this.now() - startedAt,
        category,
        retainedState: current.healthState,
        ...errorDetails(error)
      });
      // Network and upstream failures deliberately keep the previous health
      // state: an unreachable network is not evidence that verification failed.
      throw error;
    }
  }

  removeAccount(accountId) {
    const id = String(accountId || '');
    const entry = this.entries.get(id);
    const removed = this.store.delete(id);
    if (!entry && !removed) throw new DirectProviderError('账号不存在或已被删除。', { code: 'account_not_found', status: 404 });
    const account = removed || entry.account;
    entry?.provider?.localAuth?.disable?.();
    for (const key of accountIdentityKeys(account)) this.removedIdentities.add(key);
    this.entries.delete(id);
    this.rebuildModelSupporters();
    this.modelCatalogsReady = [...this.entries.values()]
      .filter((candidate) => candidate.account.enabled !== false && this.isAccountHealthy(candidate))
      .every((candidate) => candidate.modelCatalogChecked);
    this.health.delete(id);
    this.weights.delete(id);
    this.cleanupSessions({ persist: false });
    try { this.quotaManager?.remove?.(id); } catch { /* stale quota data is non-authoritative */ }
    this.saveState();
    return { id, email: account.email || '', deleted: true };
  }

  updateAccount(accountId, { enabled, weight, proxyId, adminTier, keepaliveOnly } = {}) {
    const id = String(accountId || '');
    const entry = this.entries.get(id);
    if (!entry) throw new DirectProviderError('账号不存在或已被删除。', { code: 'account_not_found', status: 404 });
    const patch = {};
    if (typeof enabled === 'boolean') patch.enabled = enabled;
    if (weight !== undefined) {
      const value = Number(weight);
      if (!Number.isFinite(value) || value < 1 || value > 100) {
        throw new DirectProviderError('权重必须是 1-100 的整数。', { code: 'invalid_weight', status: 400 });
      }
      patch.weight = Math.max(1, Math.round(value));
    }
    if (adminTier !== undefined) {
      if (typeof adminTier !== 'string' || !ADMIN_TIERS.has(adminTier)) {
        throw new DirectProviderError('账号类型无效。', { code: 'invalid_admin_tier', status: 400 });
      }
      patch.adminTier = adminTier;
    }
    if (typeof keepaliveOnly === 'boolean') {
      patch.keepaliveOnly = keepaliveOnly;
    }
    if (!Object.keys(patch).length && proxyId === undefined) {
      return { account: this.status().find((item) => item.id === id), unchanged: true };
    }
    const saved = this.store.update(id, patch, { proxyId });
    entry.account = saved;
    if (saved.enabled === false || saved.keepaliveOnly === true) {
      entry.cooldownUntil = 0;
      entry.modelCooldowns.clear();
    }
    this.rebuildModelSupporters();
    this.modelCatalogsReady = [...this.entries.values()]
      .filter((candidate) => candidate.account.enabled !== false && this.isAccountHealthy(candidate))
      .every((candidate) => candidate.modelCatalogChecked);
    this.saveState();
    this.reportDiagnostic('account_updated', saved, { enabled: saved.enabled, weight: saved.weight });
    return { account: this.status().find((item) => item.id === id), ...(proxyId !== undefined ? { proxyId } : {}) };
  }

  applyDetectedPlan(accountId, { planName, adminTier } = {}) {
    const id = String(accountId || '');
    const entry = this.entries.get(id);
    if (!entry) return { changed: false };
    const patch = {};
    if (typeof planName === 'string' && planName && planName !== (entry.account.planName || '')) {
      patch.planName = planName;
    }
    if (typeof adminTier === 'string' && ADMIN_TIERS.has(adminTier) && adminTier !== (entry.account.adminTier || '')) {
      patch.adminTier = adminTier;
    }
    if (!Object.keys(patch).length) return { changed: false };
    if (this.store.readOnly) {
      entry.account = { ...entry.account, ...patch };
    } else {
      entry.account = this.store.update(id, patch);
    }
    if (Object.hasOwn(patch, 'adminTier')) {
      this.rebuildModelSupporters();
    }
    this.saveState();
    this.reportDiagnostic('account_plan_detected', entry.account, patch);
    return { changed: true, ...patch };
  }

  eligible(model, excluded = new Set(), allowedIds) {
    const now = this.now();
    return [...this.entries.values()].filter(entry => (!allowedIds || allowedIds.has(entry.account.id)) && this.isEntryEligible(entry, model, excluded, now));
  }

  // 路由白名单命中时是权威：只允许名单内账号，且名单内账号
  // 不再受 supportedModels 约束。目录探测失败会把 supportedModels 置 null，
  // 而 null 在下面的判断里等价于「全模型支持」，这是氢模型请求被打到无权限
  // 账号的唯一窗口；有了白名单，探测再怎么失败也不会误路由。
  routeFor(model) {
    if (this.modelRoutes.load()) this.rebuildModelSupporters();
    return this.modelRoutes.match(model);
  }

  routeSupporters(rule) {
    const ids = new Set();
    if (!rule) return ids;
    for (const entry of this.entries.values()) {
      if (entry.account.enabled !== false && entry.account.keepaliveOnly !== true && this.modelRoutes.allows(rule, entry.account)) ids.add(entry.account.id);
    }
    return ids;
  }

  // 声明了降级的模型只做 1 次原地重试：既然有可用替身，就没必要把唯一账号的
  // 分钟级限流窗口硬等 1.5s + 5s + 12s（约 19 秒）才换模型。
  hasDeclaredFallback(model) {
    return Boolean(this.modelRoutes?.fallbackFor?.(model));
  }

  isEntryEligible(entry, model, excluded = new Set(), now = this.now()) {
    return this.isModelCandidate(entry, model, now)
      && !excluded.has(entry.account.id)
      && entry.cooldownUntil <= now
      && (entry.modelCooldowns.get(model)?.until || 0) <= now;
  }

  matchesTierPolicy(entry, model) {
    const policy = tierPolicyForModel(model);
    if (!policy) return true;
    const tier = entry.account?.adminTier || '';
    if (policy.kind === 'hydrogen') {
      const hasHydrogenPool = [...this.entries.values()].some((cand) =>
        cand.account?.enabled !== false && cand.account?.keepaliveOnly !== true && this.isAccountHealthy(cand) && HYDROGEN_TIERS.has(cand.account?.adminTier || ''));
      if (!hasHydrogenPool) return true;
      if (PREMIUM_TIERS.has(tier)) return false;
      return HYDROGEN_TIERS.has(tier) || tier === '';
    }
    if (policy.kind === 'premium') {
      if (HYDROGEN_TIERS.has(tier)) return false;
      return PREMIUM_TIERS.has(tier) || tier === '';
    }
    return true;
  }

  isModelCandidate(entry, model, now) {
    const route = this.routeFor(model);
    const routedIds = route ? this.routeSupporters(route) : null;
    const knownSupporters = routedIds?.size ? routedIds : this.modelSupporters.get(model);
    return Boolean(entry
      && entry.account
      && entry.account.enabled !== false
      && entry.account.keepaliveOnly !== true
      && this.isAccountHealthy(entry)
      && (route ? routedIds.has(entry.account.id) : this.matchesTierPolicy(entry, model))
      && (!knownSupporters?.size || knownSupporters.has(entry.account.id))
      && (route ? true : (!(entry.supportedModels instanceof Set) || entry.supportedModels.has(model)))
      && !this.quotaProtected(entry, model, now)
    );
  }

  rebuildModelSupporters() {
    this.modelSupporters.clear();
    for (const entry of this.entries.values()) {
      if (!(entry.supportedModels instanceof Set)) continue;
      for (const model of entry.supportedModels) {
        const supporters = this.modelSupporters.get(model) || new Set();
        supporters.add(entry.account.id);
        this.modelSupporters.set(model, supporters);
      }
    }
  }

  recordModelCatalog(entry, models) {
    if (!this.isCurrentEntry(entry)) return [];
    const listed = [...new Set((Array.isArray(models) ? models : [])
      .map((model) => String(model || '').replace(/^models\//, '').trim())
      .filter(Boolean))];
    const authoritative = typeof entry.provider.modelCatalog === 'function'
      ? entry.provider.modelCatalog()
      : listed.length || entry.supportedModels instanceof Set ? listed : null;
    if (Array.isArray(authoritative)) {
      entry.supportedModels = new Set(authoritative.map(model => String(model || '').replace(/^models\//, '').trim()).filter(Boolean));
      entry.modelCatalogChecked = true;
      entry.catalogRetryAt = 0;
      this.rebuildModelSupporters();
    } else {
      entry.modelCatalogChecked = false;
      entry.catalogRetryAt = this.now() + 5000;
    }
    return listed;
  }

  async discoverEntryModels(entry, signal, options = {}) {
    const models = await entry.provider.listModels(signal, options);
    return this.recordModelCatalog(entry, models);
  }

  async ensureModelCatalogs(signal) {
    if (this.modelCatalogsReady) return;
    if (this.modelCatalogDiscovery) return this.modelCatalogDiscovery;
    const entries = [...this.entries.values()].filter((entry) => (
      entry.account.enabled !== false
      && this.isAccountHealthy(entry)
      && !entry.modelCatalogChecked && (entry.catalogRetryAt || 0) <= this.now()
    ));
    if (!entries.length) return;
    this.modelCatalogDiscovery = Promise.allSettled(entries.map(async (entry) => {
      try { return await this.discoverEntryModels(entry, signal); }
      catch (error) {
        this.observeAccountFailure(entry, error, { source: 'model_discovery' });
        entry.catalogRetryAt = this.now() + 5000;
        return [];
      }
    })).then(() => {
      this.modelCatalogsReady = [...this.entries.values()].filter(entry => entry.account.enabled !== false && this.isAccountHealthy(entry))
        .every(entry => entry.modelCatalogChecked);
    }).finally(() => {
      this.modelCatalogDiscovery = null;
    });
    return this.modelCatalogDiscovery;
  }

  weightedPickWithRanks(ranks) {
    return weightedPickWithRanks(ranks, this.weights);
  }

  refreshAccountQuota(entry, options = {}) {
    // Scheduling never waits for quota I/O. QuotaManager coalesces and limits
    // targeted refreshes; older custom managers can continue without them.
    if (!this.quotaManager?.refreshAccount || !this.isCurrentEntry(entry) || !this.isAccountHealthy(entry)) return;
    const minimum = boundedQuotaRefreshMs(options.minIntervalMs);
    const now = this.now();
    if (!options.force && now - (entry.quotaRefreshRequestedAt ?? -Infinity) < minimum) return;
    entry.quotaRefreshRequestedAt = now;
    void this.quotaManager.refreshAccount(entry.account.id, { ...options, minIntervalMs: minimum }).catch(() => {});
  }

  reserveSnapshot(entry) {
    // peek retains known low readings even after cache expiry, until their
    // own reset or a newer reading. No I/O or account scan on the sticky path.
    return this.quotaManager?.peek?.(entry.account.id)
      ?? this.quotaManager?.getSchedulingSnapshot?.(entry.account.id, this.now())
      ?? this.quotaManager?.get?.(entry.account.id) ?? null;
  }

  quotaProtected(entry, model, now = this.now()) {
    const blocked = quotaReserveReached(this.reserveSnapshot(entry), now, model, 'cloudcode');
    if (blocked) this.refreshAccountQuota(entry, { minIntervalMs: LOW_QUOTA_REFRESH_MS });
    return blocked;
  }

  refreshSelectedAccount(entry, model) {
    if (entry) this.refreshAccountQuota(entry, {
      minIntervalMs: quotaRefreshInterval(this.reserveSnapshot(entry), this.now(), model, 'cloudcode')
    });
    return entry;
  }

  geminiFiveHourResetTime(snapshot, now) {
    return geminiFiveHourResetTime(snapshot, now);
  }

  quotaRanks(model, candidates) {
    const now = this.now();
    return candidates.map((entry) => {
      const snapshot = this.quotaManager?.getSchedulingSnapshot
        ? this.quotaManager.getSchedulingSnapshot(entry.account.id, now)
        : this.quotaManager?.get(entry.account.id);
      const modelQuota = this.quotaManager?.get(entry.account.id, model);
      const depleted = modelQuota?.models?.[model]?.available === false
        || !modelQuota?.groups?.length && modelQuota?.available === false;
      const rank = quotaRank(entry, snapshot, now, depleted, model, 'cloudcode');
      if (!snapshot || rank.quotaUnknown) this.refreshAccountQuota(entry);
      return rank;
    }).sort(compareQuotaRanks);
  }

  orderedCandidates(model, sessionId) {
    this.cleanupSessions();
    const output = [];
    const excluded = new Set();
    const bound = sessionId ? affinityBinding(this.sessions.get(sessionId), model, 'cloudcode') : null;
    const sticky = bound ? this.entries.get(bound.accountId) : null;
    if (sticky && withinAffinity(bound, this.now(), affinityTurnLimit(this.reserveSnapshot(sticky), this.now(), model, 'cloudcode')) && this.eligible(model).includes(sticky)) {
      output.push(sticky);
      excluded.add(sticky.account.id);
    }
    // A read-only candidate order must not spend weights on unused backups.
    return output.concat(this.quotaRanks(model, this.eligible(model, excluded)).map(({ entry }) => entry));
  }

  markSoftAvoid429(model, accountId, ttlMs = 60_000) {
    if (!model || !accountId) return;
    const now = this.now();
    for (const [k, until] of this.softAvoid429) {
      if (until <= now) this.softAvoid429.delete(k);
    }
    this.softAvoid429.set(`${model}\0${accountId}`, now + ttlMs);
  }

  isSoftAvoid429(model, accountId, now = this.now()) {
    const key = `${model}\0${accountId}`;
    const until = this.softAvoid429.get(key);
    if (!until) return false;
    if (until <= now) {
      this.softAvoid429.delete(key);
      return false;
    }
    return true;
  }

  selectAccount(model, routingKey, excluded, { preferredAccountId = '', allowSticky = true, allowedIds } = {}) {
    const now = this.now();
    const bound = routingKey ? affinityBinding(this.sessions.get(routingKey), model, 'cloudcode') : null;
    const sticky = bound ? this.entries.get(bound.accountId) : null;
    const active = sticky && withinAffinity(bound, now, affinityTurnLimit(this.reserveSnapshot(sticky), now, model, 'cloudcode'));
    const rotate = allowSticky && bound && !active;
    if (allowSticky) {
      const preferred = preferredAccountId ? this.entries.get(preferredAccountId) : null;
      if (preferred && (!allowedIds || allowedIds.has(preferred.account.id)) && !(rotate && preferred.account.id === bound.accountId) && this.admission.available('cloudcode', preferred.account.id) && this.isEntryEligible(preferred, model, excluded, now)) return this.refreshSelectedAccount(preferred, model);
      // Affinity still avoids ranking and account scans, but must check the
      // cached reserve. Active-account summary refreshes are throttled/coalesced.
      if (active && sticky && (!allowedIds || allowedIds.has(sticky.account.id)) && this.admission.available('cloudcode', sticky.account.id) && this.isEntryEligible(sticky, model, excluded, now)) return this.refreshSelectedAccount(sticky, model);
    }

    const candidates = this.eligible(model, excluded, allowedIds).filter(entry => this.admission.available('cloudcode', entry.account.id));
    const alternatives = rotate ? candidates.filter(entry => entry.account.id !== bound.accountId) : candidates;
    const baseCandidates = alternatives.length ? alternatives : candidates;
    const nonSoftAvoided = baseCandidates.filter(entry => !this.isSoftAvoid429(model, entry.account.id, now));
    const ranks = this.quotaRanks(model, nonSoftAvoided.length ? nonSoftAvoided : baseCandidates);
    this.cleanupSessions();
    if (!ranks.length) return null;
    return this.refreshSelectedAccount(this.weightedPickWithRanks(ranks), model);
  }

  attemptReporter(accountId, model) {
    return (event) => {
      if (event.phase === 'response') {
        this.usageStore?.recordUpstream({ accountId, model, success: event.success, count: true });
      }
    };
  }

  capacityError(model) {
    const state = this.modelCapacity.get(model);
    if (!state) return null;
    if (state.until <= this.now()) { this.modelCapacity.delete(model); return null; }
    return new DirectProviderError('上游对应模型暂时没有可用容量，请稍后重试。', {
      code: 'direct_upstream_error', status: 503, details: state.details,
      retryAfterMs: state.until - this.now()
    });
  }

  rememberCapacity(model, error) {
    // Keep only bounded model-level protocol state, never account health or input.
    for (const [key, state] of this.modelCapacity) if (state.until <= this.now()) this.modelCapacity.delete(key);
    if (!this.modelCapacity.has(model) && this.modelCapacity.size >= 256) this.modelCapacity.delete(this.modelCapacity.keys().next().value);
    const hint = Number(error.retryAfterMs);
    const delay = Number.isFinite(hint) && hint > 0 ? Math.max(1000, hint) : 60_000;
    const details = JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'MODEL_CAPACITY_EXHAUSTED' }
    ] } });
    const until = Math.max(this.modelCapacity.get(model)?.until || 0, this.now() + delay);
    this.modelCapacity.set(model, { until, details });
    error.retryAfterMs = until - this.now();
  }

  async waitForModelCapacity(model, signal) {
    while (this.capacityError(model)) {
      await new Promise((resolve, reject) => {
        let timer;
        const fail = error => {
          clearTimeout(timer);
          reject(['queue_timeout', 'gateway_busy'].includes(error.code) ? this.capacityError(model) || error : error);
        };
        let leave;
        try { leave = this.capacityWaitBudget.enter(signal, fail); }
        catch (error) { fail(error); return; }
        timer = setTimeout(() => { leave(); resolve(); }, Math.min(2_147_483_647, this.capacityError(model)?.retryAfterMs || 1));
      });
    }
  }

  async acquireManaged(model, options, attempted, selection) {
    const routingKey = options.routingKey || options.sessionId;
    let finishAffinity = () => {};
    const lease = await this.admission.acquireAccount(() => {
      const entry = this.selectAccount(model, routingKey, attempted, selection);
      if (entry) finishAffinity = this.reserveSession(routingKey, entry.account.id, model, options);
      return entry;
    }, { signal: options.signal, provider: 'cloudcode',
      hasCandidates: () => this.eligible(model, attempted, selection.allowedIds).length > 0 });
    if (!lease) return null;
    return { entry: lease.entry, model, routingKey, finishAffinity,
      release() { finishAffinity(false); lease.release(); } };
  }

  // 上游 .48 把 send/generateImage 收敛为统一执行体 executeWithPool；
  // 上游 .54 引入 acquireManaged + admitted，保留本地全部调度补丁重锚。
  async executeWithPool(model, options, { invoke, fallbackInvoke, allowPreferred = false, includeFallbackAccountId = false, failureSource = 'model_request', admitted }) {
    if (!admitted) {
      // 已声明 fallbacks 的模型遇到容量冷却时直接抛给降级链，不空等 30s。
      const activeCapacity = this.capacityError(model);
      if (activeCapacity && this.hasDeclaredFallback(model)) throw activeCapacity;
      await this.waitForModelCapacity(model, options.signal);
    }
    if (!admitted && !this.hasManagedAccounts()) {
      if (!this.canUseFallback()) throw this.noAccountError(model, options.rateLimitRetry);
      const localEntry = { account: { id: 'local-agy-session' }, healthState: 'available' };
      if (this.quotaProtected(localEntry, model)) throw quotaReserveError();
      this.refreshSelectedAccount(localEntry, model);
      const canUseLocal = () => !this.hasManagedAccounts() && this.canUseFallback();
      const lease = await this.admission.acquireAccount(() => canUseLocal() && this.admission.available('cloudcode', localEntry.account.id) ? localEntry : null,
        { signal: options.signal, provider: 'cloudcode', hasCandidates: canUseLocal });
      if (!lease) throw this.noAccountError(model, options.rateLimitRetry);
      try {
        if (!canUseLocal()) throw this.noAccountError(model, options.rateLimitRetry);
        if (this.quotaProtected(localEntry, model)) throw quotaReserveError();
        options.onAccountSelected?.({
          accountId: 'local-agy-session',
          email: '',
          source: 'local-agy-session',
          attempt: 1
        });
        let responseSeen = false;
        const result = await fallbackInvoke({
          ...options,
          onUpstreamAttempt: (event) => {
            if (event.phase === 'response') {
              responseSeen = true;
              this.usageStore?.recordUpstream({ accountId: 'local-agy-session', model, success: event.success, count: true });
            }
          }
        });
        // Custom/fake providers used by tests may not expose transport attempts.
        if (!responseSeen) this.usageStore?.recordUpstream({ accountId: 'local-agy-session', model, success: true, count: true });
        this.usageStore?.recordUpstream({ accountId: 'local-agy-session', model, usage: result.usage, success: true, count: false });
        return includeFallbackAccountId ? { ...result, accountId: 'local-agy-session' } : result;
      } catch (error) {
        if (errorCategory(error) === 'capacity') this.rememberCapacity(model, error);
        throw error;
      } finally { lease.release(); }
    }

    if (!admitted) await this.ensureModelCatalogs(options.signal);

    // 来源 IP 拒绝表：只切断指定来源对该模型的访问，
    // 不影响它继续使用其它模型。用于隔离抢占唯一账号配额的客户端。
    const deniedRule = this.routeFor(model); // routeFor 会先做热加载
    if (deniedRule && this.modelRoutes.denies(deniedRule, requestContext()?.ip)) {
      throw new DirectProviderError(`模型 ${model} 已对当前来源禁用。`, { code: 'model_route_denied', status: 403 });
    }

    const routingKey = options.routingKey || options.sessionId;
    const attempted = new Set();
    let lastError, lastCooldown;
    while (true) {
      if (options.signal?.aborted) throw lastError || options.signal.reason || new Error('请求已取消');
      let allowedIds;
      if (failureSource === 'image_request') {
        allowedIds = new Set([...this.entries.values()].filter(entry => this.canGenerateImage(entry, model)).map(entry => entry.account.id));
        if (!allowedIds.size) throw new ImageModelError(model);
      }
      const lease = admitted || await this.acquireManaged(model, options, attempted, {
        preferredAccountId: allowPreferred ? options.accountId : '',
        allowedIds, allowSticky: attempted.size === 0
      });
      const entry = lease?.entry;
      if (!entry) {
        const capacity = this.capacityError(model);
        if (capacity) throw capacity;
        break;
      }
      const capacity = this.capacityError(model);
      if (capacity) { lease.release(); throw capacity; }
      attempted.add(entry.account.id);
      let responseSeen = false;
      try {
        if (!this.isCurrentEntry(entry)) throw new DirectProviderError('账号已更新，请重试。', { code: 'account_changed', status: 409 });
        options.signal?.throwIfAborted();
        options.onAccountSelected?.({
          accountId: entry.account.id,
          email: entry.account.email,
          source: entry.account.source || 'managed-account',
          attempt: attempted.size
        });
        const result = await invoke(entry, {
          ...options,
          onUpstreamAttempt: (event) => {
            if (event.phase === 'response') responseSeen = true;
            this.attemptReporter(entry.account.id, model)(event);
          }
        });
        if (!responseSeen) this.usageStore?.recordUpstream({ accountId: entry.account.id, model, success: true, count: true });
        this.usageStore?.recordUpstream({ accountId: entry.account.id, model, usage: result.usage, success: true, count: false });
        if (this.isCurrentEntry(entry)) {
          entry.lastSuccessAt = new Date(this.now()).toISOString();
          entry.lastError = '';
          lease.finishAffinity(true);
        }
        // 伪成功拦截识别：上游 200 + 拒绝文案 = 降级信号。
        if (!result?.toolCalls?.length && isFilteredClientText(result?.text)) {
          throw filteredReplyError(result?.text);
        }
        return { ...result, accountId: entry.account.id };
      } catch (error) {
        if (options.signal?.aborted || error?.name === 'AbortError' || error?.code === 'request_aborted' || error?.code === 'request_timeout') {
          throw error;
        }
        // 内容过滤是模型级，换账号无用，直接上抛给降级链。
        if (error?.code === 'upstream_content_filtered') throw error;
        if (!this.isCurrentEntry(entry)) throw error;
        lastError = error;
        lastCooldown = undefined;
        if (!responseSeen) this.usageStore?.recordUpstream({ accountId: entry.account.id, model, success: false, count: true });
        if (error.status === 429 && ['direct_upstream_error', 'direct_image_upstream_error'].includes(error.code)
          && !(error.accountRateLimit ?? hasAccountRateLimitEvidence(upstreamError(error.details)))) {
          if (routingKey && options.bindRouting !== false) this.deleteSession(routingKey, model, entry.account.id);
          this.markSoftAvoid429(model, entry.account.id);
          throw error;
        }
        const category = errorCategory(error);
        if (category === 'capacity') {
          this.rememberCapacity(model, error);
          throw error;
        }
        entry.lastFailureAt = new Date(this.now()).toISOString();
        entry.lastError = String(publicUpstreamMessage(error) || error);
        if (category === 'request') throw error;
        if (category === 'quota') {
          lastCooldown = { until: this.now() + Math.max(retryDelay(error.details || error.message), Number(error.retryAfterMs) || 0) };
          entry.modelCooldowns.set(model, lastCooldown);
          this.refreshAccountQuota(entry);
        }
        else if (category === 'account') this.observeAccountFailure(entry, error, { source: failureSource });
        else entry.cooldownUntil = this.now() + TRANSIENT_COOLDOWN_MS;
        if (routingKey && options.bindRouting !== false) this.deleteSession(routingKey, model, entry.account.id);
        if (isUnspecifiedResourceExhaustion(error.status, error.details)) {
          const now = this.now();
          throw this.describeRateLimit(error, (lastCooldown?.until || now) - now, lastCooldown, options.rateLimitRetry);
        }
        if (admitted) throw error;
      } finally { lease.release(); }
    }
    if (!lastError) throw this.noAccountError(model, options.rateLimitRetry);
    if (lastError.status === 429) {
      throw this.describeRateLimit(lastError, this.cooldownState(model).remainingMs, lastCooldown, options.rateLimitRetry);
    }
    throw lastError;
  }

  // 模型级自动降级（外层包装）：sendOnce 因整池不可用/上游配额
  // 拒绝而失败时，若 model-routes.json 给该模型声明了 fallbacks，就用替身模型
  // 再走一次完整调度，并把 fallbackFrom/fallbackModel 带回结果供 HTTP 层标注。
  // 只有 fallbacks 明确声明、且错误属于「池子/配额/限流」类才降级；
  // 参数错误（400/422）、来源禁用（403）、取消（abort）一律原样抛出。
  async send(normalized, model, options = {}) {
    try {
      return await this.sendOnce(normalized, model, options);
    } catch (error) {
      if (options.fallbackApplied || options.signal?.aborted) throw error;
      if (!fallbackEligible(error)) throw error;
      // 降级链：model-routes.json 的 fallbacks 可声明数组，
      // 首个替身整池也不可用时继续下探到下一个，全部失败才把原始错误抛回客户端。
      const self = String(model || '').trim().toLowerCase();
      const chain = (this.modelRoutes?.fallbackChain?.(model) || []).filter((item) => String(item || '').trim().toLowerCase() !== self);
      let lastError = error;
      for (const target of chain) {
        if (options.signal?.aborted) throw error;
        this.reportDiagnostic('model_fallback', null, {
          from: model,
          to: target,
          code: lastError?.code || '',
          status: lastError?.status || 0,
          message: String(lastError?.message || '').slice(0, 200)
        });
        try {
          const result = await this.sendOnce(normalized, target, { ...options, fallbackApplied: true, fallbackOf: model });
          return { ...result, fallbackFrom: model, fallbackModel: target };
        } catch (nextError) {
          lastError = nextError;
          if (!fallbackEligible(nextError)) break;
        }
      }
      throw error;
    }
  }

  // 重锚到上游 .48 的 executeWithPool；把请求体 token 估算值
  // 透传下去，供单支撑模型在飞预算闸门使用。
  async sendOnce(normalized, model, options = {}) {
    return this.executeWithPool(model, options, {
      invoke: (entry, opts) => entry.provider.send(normalized, model, opts),
      fallbackInvoke: (opts) => this.fallbackProvider.send(normalized, model, opts),
      allowPreferred: false,
      includeFallbackAccountId: false,
      failureSource: 'model_request'
    });
  }

  canGenerateImage(entry, model) {
    if (typeof entry.provider.imageModelCatalog === 'function') return entry.provider.imageModelCatalog().includes(model);
    // Older custom providers only expose the captured image contract.
    return model === CAPTURED_IMAGE_MODEL;
  }

  async generateImage(request, options = {}) {
    const model = imageModelName(request.model);
    const imageRequest = { ...request, model };
    return this.executeWithPool(model, options, {
      invoke: (entry, opts) => {
        if (!this.canGenerateImage(entry, model)) throw new ImageModelError(model);
        return entry.provider.generateImage(imageRequest, opts);
      },
      fallbackInvoke: (opts) => this.fallbackProvider.generateImage(imageRequest, opts),
      allowPreferred: true,
      includeFallbackAccountId: true,
      failureSource: 'image_request'
    });
  }

  async listModels(signal, options = {}) {
    if (!this.hasManagedAccounts()) {
      if (!this.canUseFallback()) throw this.noAccountError();
      return this.fallbackProvider.listModels(signal, options);
    }
    const settled = await Promise.allSettled([...this.entries.values()]
      .filter((entry) => entry.account.enabled !== false && this.isAccountHealthy(entry))
      .map(async (entry) => {
        try { return await this.discoverEntryModels(entry, signal, options); }
        catch (error) {
          this.observeAccountFailure(entry, error, { source: 'model_discovery' });
          throw error;
        }
      }));
    this.modelCatalogsReady = [...this.entries.values()]
      .filter((entry) => entry.account.enabled !== false && this.isAccountHealthy(entry))
      .every((entry) => entry.modelCatalogChecked);
    const models = [...new Set(settled.flatMap((item) => item.status === 'fulfilled' ? item.value : []))];
    if (!models.length) throw settled.find((item) => item.status === 'rejected')?.reason || new Error('账号池没有返回模型目录。');
    return models;
  }

  modelInfo(model) {
    for (const entry of this.entries.values()) {
      const info = entry.provider.modelInfo(model);
      if (info) return info;
    }
    return this.fallbackProvider.modelInfo(model);
  }

  status() {
    const now = this.now();
    return [...this.entries.values()].map((entry) => ({
      id: entry.account.id,
      email: entry.account.email,
      enabled: entry.account.enabled !== false,
      weight: entry.account.weight,
      adminTier: entry.account.adminTier || '',
      keepaliveOnly: entry.account.keepaliveOnly === true,
      healthState: entry.healthState,
      healthCheckedAt: entry.account.healthCheckedAt || entry.healthSince || entry.lastSuccessAt || '',
      healthCheckStatus: entry.account.healthCheckStatus || '',
      planName: entry.account.planName || '',
      state: entry.account.enabled === false
        ? 'disabled'
        : entry.healthState !== 'available'
          ? entry.healthState
          : entry.cooldownUntil > now ? 'cooldown' : 'available',
      healthReason: entry.healthReason,
      healthSince: entry.healthSince,
      healthMessage: entry.healthMessage,
      cooldownUntil: entry.cooldownUntil ? new Date(entry.cooldownUntil).toISOString() : '',
      lastSuccessAt: entry.lastSuccessAt,
      lastFailureAt: entry.lastFailureAt,
      lastError: entry.lastError,
      modelCooldowns: [...entry.modelCooldowns.entries()].filter(([, cooldown]) => cooldown.until > now)
        .map(([model, cooldown]) => ({ model, until: new Date(cooldown.until).toISOString() }))
    }));
  }

  stop() {
    if (this.tosRecheckTimer) { clearInterval(this.tosRecheckTimer); this.tosRecheckTimer = null; }
    if (this.keepaliveTimer) { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
    this.cleanupSessions({ persist: false });
    this.saveState();
  }
}

module.exports = { AccountPool, SESSION_TTL_MS, accountHealth, geminiWeeklyPressure, durationMs, errorCategory, reconcilePoolCooldownDetails, retryDelay, tierPolicyForModel, isTosHealthEntry };
