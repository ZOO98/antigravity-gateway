'use strict';

const crypto = require('node:crypto');
const { currentQuotaGroups } = require('./quota-groups');
const fs = require('node:fs');
const path = require('node:path');

const { QUOTA_TTL_MS: REFRESH_INTERVAL_MS, QUOTA_STALE_MS,
  QUOTA_RETRY_MS: TARGETED_REFRESH_MIN_INTERVAL_MS, boundedQuotaRefreshMs } = require('./account-scheduling');
const { applyAccountTrackHeader } = require('./oauth-clients');
const LOAD_PATH = '/v1internal:loadCodeAssist';
const MODELS_PATH = '/v1internal:fetchAvailableModels';
const USAGE_PATH = '/v1internal:retrieveUserQuotaSummary';

function creditSnapshot(body) {
  const paidTier = body?.paidTier && typeof body.paidTier === 'object' ? body.paidTier : {};
  const credits = Array.isArray(paidTier.availableCredits) ? paidTier.availableCredits : [];
  const credit = credits.find((item) => String(item?.creditType || '').toUpperCase() === 'GOOGLE_ONE_AI');
  const amount = Number(credit?.creditAmount);
  const minimum = Number(credit?.minimumCreditAmountForUsage);
  const plan = String(paidTier.id || body?.currentTier?.id || body?.workspaceTier?.id || '');
  const isWorkspaceUser = body?.isWorkspaceUser === true
    || body?.is_workspace_user === true
    || /^ws[-_]/i.test(plan)
    || Boolean(body?.workspaceTier?.id);
  return {
    plan,
    creditType: credit ? 'GOOGLE_ONE_AI' : '',
    creditAmount: Number.isFinite(amount) ? amount : null,
    minimumCreditAmountForUsage: Number.isFinite(minimum) ? minimum : null,
    available: credit && Number.isFinite(amount) && Number.isFinite(minimum) ? amount >= minimum : null,
    ...(isWorkspaceUser ? { isWorkspaceUser: true } : {})
  };
}

function planFamily(plan, { isWorkspaceUser = false } = {}) {
  const value = String(plan || '').trim();
  if (/^(g1-ultra-tier|ultra)$/i.test(value)) return 'ultra';
  if (/^(g1-plus-tier|plus)$/i.test(value)) return 'plus';
  if (isWorkspaceUser || /^(?:ws[-_]|workspace[-_])/i.test(value)) return 'workspace';
  if (/^(g1-pro-tier|pro)$/i.test(value)) return 'pro';
  if (/^(free-tier|free|starter)$/i.test(value)) return 'free';
  return '';
}

// 根据抓取的模型列表或额度分组判断该账号是否拥有 Claude 额度权益：
// - 模型目录非空时，只要包含 claude* 模型条目即视为有 Claude 额度（即使当前余量为 0 也保留权益判定）
// - 模型目录为空但额度分组非空时，检查是否存在 3p / Claude 额度组
// - 两者均为空时返回 null（无足够信号，调用方回退保留原标注）
function hasClaudeQuotaSignal({ models, groups } = {}) {
  const modelIds = models && typeof models === 'object' ? Object.keys(models) : [];
  if (modelIds.length > 0) {
    return modelIds.some((id) => /^claude(?:-|$)/i.test(String(id || '').trim()));
  }
  const groupList = Array.isArray(groups) ? groups : [];
  if (groupList.length > 0) {
    return groupList.some((group) => {
      const id = String(group?.id || '').trim().toLowerCase();
      const label = `${group?.displayName || ''} ${group?.description || ''}`;
      const hasBuckets = Array.isArray(group?.buckets) && group.buckets.length > 0;
      return hasBuckets && (id === '3p' || id === 'claude' || id === 'claude-gpt' || /\bclaude\b/i.test(label));
    });
  }
  return null;
}

// 根据上游真实套餐与抓取的模型额度推导 adminTier：
// - 上游明确为 Free 时直接同步为 free（捕获试用 Pro 到期或付费降级）
// - 上游为 Pro 时按抓取的模型/额度分组区分付费 Pro 与试用 Pro：
//   有 Claude 额度 => paidPro；无 Claude 额度 => trialPro；
//   若未能抓到模型与分组信号，则保留用户已标注的 paidPro / trialPro，其它情况保守归为 trialPro
// - 上游为 Plus（g1-plus-tier）时归属付费 Pro 族：保留已有 paidPro / trialPro，未标注或原为 free 时默认 paidPro
// - 上游为 Workspace（ws-* / isWorkspaceUser）时归属付费族：保留已有付费/Ultra 标注，未标注或原为 free 时默认 paidPro
// - 上游为 Ultra 时保留用户已标注的 ultra20x / ultra5x，其它情况归为 ultra5x
// - 上游未返回可识别套餐时保持原值不变
function inferAdminTier(plan, currentTier = '', { isWorkspaceUser = false, models, groups } = {}) {
  const family = planFamily(plan, { isWorkspaceUser });
  const current = String(currentTier || '');
  if (family === 'free') return 'free';
  if (family === 'plus') return (current === 'paidPro' || current === 'trialPro') ? current : 'paidPro';
  if (family === 'workspace') {
    return (current === 'ultra20x' || current === 'ultra5x' || current === 'paidPro' || current === 'trialPro')
      ? current
      : 'paidPro';
  }
  if (family === 'pro') {
    const hasClaude = hasClaudeQuotaSignal({ models, groups });
    if (hasClaude === true) return 'paidPro';
    if (hasClaude === false) return 'trialPro';
    return (current === 'paidPro' || current === 'trialPro') ? current : 'trialPro';
  }
  if (family === 'ultra') return (current === 'ultra20x' || current === 'ultra5x') ? current : 'ultra5x';
  return current;
}

function modelQuotaSnapshot(body) {
  const raw = body?.models;
  const entries = Array.isArray(raw)
    ? raw.map((value) => [String(value?.name || value?.id || value?.model || '').replace(/^models\//, ''), value])
    : raw && typeof raw === 'object'
      ? Object.entries(raw).map(([id, value]) => [String(id).replace(/^models\//, ''), value])
      : [];
  const models = {};
  for (const [id, value] of entries) {
    if (!id) continue;
    const quota = value?.quotaInfo || value?.quota_info || {};
    const remaining = Number(quota.remainingFraction ?? quota.remaining_fraction);
    if (!Number.isFinite(remaining)) continue;
    models[id] = {
      remainingFraction: Math.max(0, Math.min(1, remaining)),
      resetTime: String(quota.resetTime || quota.reset_time || ''),
      available: remaining > 0
    };
  }
  return models;
}

function usageQuotaSnapshot(body) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  const normalized = groups.map((group, groupIndex) => {
    const buckets = (Array.isArray(group?.buckets) ? group.buckets : []).flatMap((bucket, bucketIndex) => {
      const rawRemaining = bucket?.remainingFraction ?? bucket?.remaining_fraction;
      const remaining = rawRemaining == null || String(rawRemaining).trim() === '' || typeof rawRemaining === 'boolean' ? NaN : Number(rawRemaining);
      if (!Number.isFinite(remaining)) return [];
      return [{
        id: String(bucket?.bucketId || bucket?.bucket_id || `${groupIndex}-${bucketIndex}`),
        displayName: String(bucket?.displayName || bucket?.display_name || bucket?.window || ''),
        window: String(bucket?.window || ''),
        remainingFraction: Math.max(0, Math.min(1, remaining)),
        resetTime: String(bucket?.resetTime || bucket?.reset_time || ''),
        description: String(bucket?.description || ''),
        available: remaining > 0
      }];
    });
    return {
      id: String(group?.groupId || group?.group_id || buckets[0]?.id?.replace(/-(?:weekly|5h)$/i, '') || `group-${groupIndex}`),
      displayName: String(group?.displayName || group?.display_name || `Group ${groupIndex + 1}`),
      description: String(group?.description || ''),
      buckets,
      available: buckets.length ? buckets.every((bucket) => bucket.available) : null
    };
  }).filter((group) => group.buckets.length);
  return currentQuotaGroups(normalized);
}

// 当 retrieveUserQuotaSummary 不可用、但 fetchAvailableModels 刚刚返回了新鲜单模型额度时，
// 按模型归属与重置周期（>24h 归 weekly，<=24h 归 5h）保守取组内最低余量合成实时分组，
// 避免健康可用账号永远停留在多天前的过期旧分组快照。
function synthesizeGroupsFromModels(models, now = Date.now()) {
  if (!models || typeof models !== 'object') return [];
  const bucketsByGroup = {
    gemini: { displayName: 'Gemini Models', '5h': null, weekly: null },
    '3p': { displayName: 'Claude and GPT models', '5h': null, weekly: null }
  };
  const DAY_MS = 24 * 60 * 60_000;
  for (const [modelId, info] of Object.entries(models)) {
    const id = String(modelId || '').toLowerCase();
    if (!id || id.startsWith('tab_')) continue;
    const remaining = Number(info?.remainingFraction);
    if (!Number.isFinite(remaining)) continue;
    const groupId = /^(claude|gpt|o[1-9](?:-|$))/.test(id)
      ? '3p'
      : /^(gemini|argon|helium)/.test(id) ? 'gemini' : '';
    if (!groupId) continue;
    const resetMs = Date.parse(info?.resetTime || '');
    const diff = Number.isFinite(resetMs) ? resetMs - now : NaN;
    const win = Number.isFinite(diff) && diff > DAY_MS ? 'weekly' : '5h';
    const current = bucketsByGroup[groupId][win];
    const clamped = Math.max(0, Math.min(1, remaining));
    if (!current || clamped < current.remainingFraction) {
      bucketsByGroup[groupId][win] = {
        id: `${groupId}-${win}`,
        displayName: win === 'weekly' ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining',
        window: win,
        remainingFraction: clamped,
        resetTime: String(info?.resetTime || ''),
        description: '',
        available: clamped > 0
      };
    }
  }
  const groups = [];
  for (const [id, entry] of Object.entries(bucketsByGroup)) {
    const buckets = [entry.weekly, entry['5h']].filter(Boolean);
    if (!buckets.length) continue;
    groups.push({
      id,
      displayName: entry.displayName,
      description: '由实时模型目录额度汇总',
      buckets,
      available: buckets.every((b) => b.available)
    });
  }
  return currentQuotaGroups(groups);
}

function snapshotAvailability(groups, groupsExpiresAt, models, modelsExpiresAt, now, creditAvailable) {
  if (groups.length && Date.parse(groupsExpiresAt) > now) return groups.some(group => group.available);
  const values = Object.values(models);
  if (values.length && Date.parse(modelsExpiresAt) > now) return values.some(item => item.available);
  return creditAvailable;
}

async function fetchJson(provider, token, path, body) {
  let lastError;
  for (const base of provider.baseUrls()) {
    try {
      const targetUrl = `${base}${path}`;
      const headers = typeof provider.cloudCodeHeaders === 'function'
        ? provider.cloudCodeHeaders(token, { accept: '*/*' }, targetUrl)
        : applyAccountTrackHeader({
          authorization: `Bearer ${token}`,
          accept: '*/*',
          'content-type': 'application/json',
          'user-agent': provider.userAgent
        }, provider.accountTrack?.() || '', targetUrl, { trustedOrigin: provider.baseUrl || '' });
      const response = await provider.fetchImpl(targetUrl, {
        method: 'POST', signal: AbortSignal.timeout(30_000),
        headers,
        body: JSON.stringify(body)
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(text || `HTTP ${response.status}`);
        error.status = response.status;
        lastError = error;
        continue;
      }
      return JSON.parse(text || '{}');
    } catch (error) { lastError = error; }
  }
  throw lastError || new Error(`${path} 读取失败`);
}

class QuotaManager {
  constructor({ configDir, accountPool, fsImpl = fs, intervalMs = REFRESH_INTERVAL_MS, staleTtlMs = QUOTA_STALE_MS, now = () => Date.now(), refreshConcurrency = 2, random = Math.random } = {}) {
    this.accountPool = accountPool;
    this.fs = fsImpl;
    this.intervalMs = intervalMs;
    this.staleTtlMs = Math.max(this.intervalMs, Number(staleTtlMs) || QUOTA_STALE_MS);
    this.now = now;
    this.random = typeof random === 'function' ? random : Math.random;
    this.refreshConcurrency = Math.max(1, Number(refreshConcurrency) || 2);
    this.directory = path.join(configDir, 'state');
    this.file = path.join(this.directory, 'quota.json');
    this.snapshots = this.load();
    this.timer = null;
    this.startupTimer = null;
    this.staggerTimers = new Set();
    this.refreshing = null;
    this.refreshingAccounts = new Map();
    this.refreshAttempts = new Map();
    this.refreshQueue = [];
    this.activeRefreshes = 0;
    this.planRecheckRunning = false;
  }

  load() {
    try {
      const body = JSON.parse(this.fs.readFileSync(this.file, 'utf8'));
      if (!body || typeof body !== 'object') return {};
      for (const snapshot of Object.values(body)) {
        if (!Array.isArray(snapshot?.groups)) continue;
        const groups = currentQuotaGroups(snapshot.groups);
        if (groups.length === snapshot.groups.length) continue;
        snapshot.groups = groups;
        snapshot.available = snapshotAvailability(groups, snapshot.groupsExpiresAt || snapshot.expiresAt,
          snapshot.models || {}, snapshot.modelsExpiresAt || snapshot.expiresAt, this.now(), null);
      }
      return body;
    } catch { return {}; }
  }

  clearStaggerTimers() {
    for (const timer of this.staggerTimers) clearTimeout(timer);
    this.staggerTimers.clear();
  }

  computeStaggerDelays(count, { windowMs = Math.floor(this.intervalMs * 0.85) } = {}) {
    if (count <= 1 || windowMs <= 0) return Array.from({ length: count }, () => 0);
    const stepMs = Math.floor(windowMs / count);
    const maxJitter = Math.min(5_000, Math.floor(stepMs * 0.2));
    return Array.from({ length: count }, (_, index) => {
      const jitter = maxJitter > 0 ? Math.floor(Math.max(0, Math.min(1, Number(this.random()) || 0)) * (maxJitter + 1)) : 0;
      return index * stepMs + jitter;
    });
  }

  scheduleStaggeredRefresh() {
    this.clearStaggerTimers();
    const allEntries = this.activeEntries();
    const activeIds = new Set(allEntries.map((entry) => entry.account.id));
    let pruned = false;
    for (const id of Object.keys(this.snapshots)) {
      if (!activeIds.has(id)) { delete this.snapshots[id]; pruned = true; }
    }
    if (pruned) this.save();
    const targets = allEntries.filter((entry) => this.usableEntry(entry));
    if (!targets.length) return [];
    const delays = this.computeStaggerDelays(targets.length);
    const scheduled = [];
    for (let i = 0; i < targets.length; i += 1) {
      const accountId = targets[i].account.id;
      const delayMs = delays[i];
      scheduled.push({ accountId, delayMs });
      const timer = setTimeout(() => {
        this.staggerTimers.delete(timer);
        const current = this.currentEntry(accountId);
        if (!this.usableEntry(current)) return;
        void this.refreshAccount(accountId, { force: true, summaryOnly: false }).catch(() => {});
      }, delayMs);
      timer.unref?.();
      this.staggerTimers.add(timer);
    }
    return scheduled;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.scheduleStaggeredRefresh(); }, this.intervalMs);
    this.timer.unref?.();
    this.startupTimer = setTimeout(() => { this.startupTimer = null; this.scheduleStaggeredRefresh(); }, 1000);
    this.startupTimer.unref?.();
  }

  stop() {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.clearStaggerTimers();
  }

  async drain() {
    // 额度查询也可能刷新凭据或写状态，目录交接前等待已经派发的任务。
    while (this.refreshing || this.refreshingAccounts.size) {
      await Promise.allSettled([
        ...(this.refreshing ? [this.refreshing] : []),
        ...[...this.refreshingAccounts.values()].map(job => job.promise)
      ]);
    }
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this._refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  activeEntries() {
    const managedEntries = this.accountPool.hasManagedAccounts()
      ? [...this.accountPool.entries.values()]
      : [];
    const allEntries = managedEntries.length
      ? managedEntries
      : (this.accountPool.canUseFallback?.() ?? true)
          ? [{ account: { id: 'local-agy-session', email: '' }, provider: this.accountPool.fallbackProvider, healthState: 'available' }]
          : [];
    return allEntries;
  }

  usableEntry(entry) {
    return entry && (entry.account.enabled !== false || entry.account.keepaliveOnly === true)
      && (this.accountPool.isAccountHealthy?.(entry) ?? true);
  }

  currentEntry(accountId) {
    return this.activeEntries().find((entry) => entry.account.id === accountId);
  }

  async _refresh() {
    const allEntries = this.activeEntries();
    const activeIds = new Set(allEntries.map((entry) => entry.account.id));
    let changed = false;
    for (const id of Object.keys(this.snapshots)) {
      if (!activeIds.has(id)) { delete this.snapshots[id]; changed = true; }
    }
    const results = await Promise.allSettled(allEntries.filter((entry) => this.usableEntry(entry)).map((entry) => (
      this.refreshAccount(entry.account.id, { force: true, summaryOnly: false })
    )));
    if (changed || results.some((result) => result.status === 'fulfilled' && result.value)) this.save();
    return this.snapshots;
  }

  async recheckPlans({ accountIds } = {}) {
    if (this.planRecheckRunning) return { total: 0, checked: [], failed: [], skipped: 'already_running' };
    this.planRecheckRunning = true;
    const checked = [];
    const failed = [];
    let snapshotDirty = false;
    try {
      const idFilter = Array.isArray(accountIds) && accountIds.length
        ? new Set(accountIds.map((id) => String(id || '')).filter(Boolean))
        : null;
      const targets = this.activeEntries().filter((entry) => {
        if (!entry?.account?.id || entry.account.id === 'local-agy-session') return false;
        return !idFilter || idFilter.has(entry.account.id);
      });
      const concurrency = Math.min(3, Math.max(1, this.refreshConcurrency || 2));
      const queue = [...targets];
      const worker = async () => {
        while (queue.length) {
          const entry = queue.shift();
          if (!entry) return;
          const accountId = entry.account.id;
          const provider = entry.provider;
          try {
            const token = await provider.access(AbortSignal.timeout(25_000));
            const loadBody = await fetchJson(provider, token, LOAD_PATH, { metadata: { ideType: 'ANTIGRAVITY' } });
            const credits = creditSnapshot(loadBody);
            const previous = this.snapshots[accountId] || {};
            const previousPlan = String(previous.plan || entry.account.planName || '');
            const previousTier = String(entry.account.adminTier || '');
            const detectedPlan = credits.plan || previousPlan;

            // 同步拉取模型目录（用于按是否有 Claude 额度区分付费 Pro / 试用 Pro）；失败不影响套餐检测也不污染健康状态。
            let fetchedModels = null;
            const catalogRequestStartedAt = Date.now();
            try {
              const modelsBody = await fetchJson(provider, token, MODELS_PATH, provider.projectRequestBody?.() || {});
              const parsedModels = modelQuotaSnapshot(modelsBody);
              if (Object.keys(parsedModels).length > 0) {
                fetchedModels = parsedModels;
                if (this.usableEntry(entry)
                  && modelsBody?.models && typeof modelsBody.models === 'object'
                  && typeof provider.recordDiscoveredModels === 'function') {
                  const catalog = provider.recordDiscoveredModels(modelsBody, catalogRequestStartedAt);
                  this.accountPool.recordModelCatalog?.(entry, catalog);
                }
              }
            } catch { /* 模型目录顺带刷新失败不影响套餐检测 */ }

            // 只在健康启用账号上顺带刷新额度分组；暂停或异常账号只更新套餐，不干扰健康状态。
            let usageGroups = null;
            if (this.usableEntry(entry)) {
              try {
                const usageBody = await fetchJson(provider, token, USAGE_PATH, provider.projectRequestBody?.() || {});
                usageGroups = usageQuotaSnapshot(usageBody);
              } catch { /* 额度顺带刷新失败不影响套餐检测 */ }
            }

            const now = this.now();
            const observedAt = new Date(now).toISOString();
            const expiresAt = new Date(now + this.staleTtlMs).toISOString();
            const models = fetchedModels ?? (previous.models || {});
            const modelsExpiresAt = fetchedModels ? expiresAt : (previous.modelsExpiresAt || previous.expiresAt || '');
            const synthesizedGroups = (!usageGroups || !usageGroups.length) && fetchedModels
              ? synthesizeGroupsFromModels(fetchedModels, now)
              : [];
            const groups = (usageGroups && usageGroups.length)
              ? usageGroups
              : (synthesizedGroups.length ? synthesizedGroups : (previous.groups || []));
            const groupsFresh = Boolean((usageGroups && usageGroups.length) || synthesizedGroups.length);
            const groupsObservedAt = groupsFresh ? observedAt : (previous.groupsObservedAt || previous.observedAt || '');
            const groupsExpiresAt = groupsFresh ? expiresAt : (previous.groupsExpiresAt || previous.expiresAt || '');
            const nextTier = (credits.plan || credits.isWorkspaceUser)
              ? inferAdminTier(credits.plan, previousTier, { isWorkspaceUser: credits.isWorkspaceUser === true, models, groups })
              : previousTier;
            this.snapshots[accountId] = {
              ...previous,
              accountId,
              email: entry.account.email,
              observedAt,
              expiresAt: (groupsFresh || fetchedModels) ? expiresAt : (previous.expiresAt || expiresAt),
              groupsObservedAt,
              groupsExpiresAt,
              modelsExpiresAt,
              plan: detectedPlan,
              creditType: credits.creditType,
              creditAmount: credits.creditAmount,
              minimumCreditAmountForUsage: credits.minimumCreditAmountForUsage,
              available: snapshotAvailability(groups, groupsExpiresAt, models, modelsExpiresAt, now, credits.available),
              groups,
              models
            };
            snapshotDirty = true;

            if (credits.plan || credits.isWorkspaceUser) {
              this.accountPool.applyDetectedPlan?.(accountId, { planName: credits.plan, adminTier: nextTier });
            }
            checked.push({
              id: accountId,
              email: entry.account.email || '',
              previousPlan,
              plan: detectedPlan,
              previousTier,
              tier: nextTier,
              planChanged: Boolean(credits.plan && previousPlan !== credits.plan),
              tierChanged: previousTier !== nextTier
            });
          } catch (error) {
            failed.push({
              id: accountId,
              email: entry.account.email || '',
              error: error?.message || String(error)
            });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, targets.length || 1) }, () => worker()));
      if (snapshotDirty) this.save();
      return { total: targets.length, checked, failed };
    } finally {
      this.planRecheckRunning = false;
    }
  }

  refreshAccount(accountId, { force = false, summaryOnly = true, minIntervalMs = TARGETED_REFRESH_MIN_INTERVAL_MS } = {}) {
    const entry = this.currentEntry(accountId);
    if (!this.usableEntry(entry)) return Promise.resolve(null);
    const pending = this.refreshingAccounts.get(accountId);
    if (pending) {
      if (pending.provider !== entry.provider) {
        return pending.promise.catch(() => null).then(() => this.refreshAccount(accountId, { force: true, summaryOnly }));
      }
      // A full refresh must still fetch catalog and plan data if it followed a
      // summary-only request. Both paths otherwise share the same per-account job.
      if (!summaryOnly && pending.summaryOnly) {
        return pending.promise.catch(() => null).then(() => this.refreshAccount(accountId, { force: true, summaryOnly: false }));
      }
      return pending.promise;
    }
    const last = this.refreshAttempts.get(accountId);
    if (!force && last?.provider === entry.provider && this.now() - last.at < boundedQuotaRefreshMs(minIntervalMs)) {
      return Promise.resolve(this.snapshots[accountId] || null);
    }
    this.refreshAttempts.set(accountId, { at: this.now(), provider: entry.provider });
    const job = { entry, provider: entry.provider, summaryOnly };
    job.promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    }).finally(() => {
      if (this.refreshingAccounts.get(accountId) === job) this.refreshingAccounts.delete(accountId);
    });
    this.refreshingAccounts.set(accountId, job);
    this.refreshQueue.push(job);
    this.drainRefreshQueue();
    return job.promise;
  }

  drainRefreshQueue() {
    while (this.activeRefreshes < this.refreshConcurrency && this.refreshQueue.length) {
      const job = this.refreshQueue.shift();
      this.activeRefreshes += 1;
      void Promise.resolve().then(() => this.refreshEntry(job.entry, job.summaryOnly, job.provider))
        .then(job.resolve, job.reject).finally(() => {
          this.activeRefreshes -= 1;
          this.drainRefreshQueue();
        });
    }
  }

  async refreshEntry(entry, summaryOnly, provider) {
    const accountId = entry.account.id;
    const isCurrent = () => this.currentEntry(accountId)?.provider === provider;
    if (!isCurrent() || !this.usableEntry(this.currentEntry(accountId))) return null;
    try {
      let token = await provider.access(AbortSignal.timeout(30_000));
      const fetchBundle = async (bearerToken) => {
        const startedAt = Date.now();
        const settled = await Promise.allSettled([
          summaryOnly ? Promise.resolve(null) : fetchJson(provider, bearerToken, LOAD_PATH, { metadata: { ideType: 'ANTIGRAVITY' } }),
          summaryOnly ? Promise.resolve(null) : fetchJson(provider, bearerToken, MODELS_PATH, provider.projectRequestBody?.() || {}),
          fetchJson(provider, bearerToken, USAGE_PATH, provider.projectRequestBody?.() || {})
        ]);
        return { startedAt, loadResult: settled[0], modelsResult: settled[1], usageResult: settled[2] };
      };
      let { startedAt: catalogRequestStartedAt, loadResult, modelsResult, usageResult } = await fetchBundle(token);
      if (!isCurrent() || !this.usableEntry(this.currentEntry(accountId))) return null;
      const allFailed = (summaryOnly || (loadResult.status === 'rejected' && modelsResult.status === 'rejected')) && usageResult.status === 'rejected';
      const has401 = allFailed && [loadResult, modelsResult, usageResult]
        .some((result) => result.status === 'rejected' && Number(result.reason?.status) === 401);
      if (has401) {
        token = await provider.access(AbortSignal.timeout(30_000), true);
        if (!isCurrent() || !this.usableEntry(this.currentEntry(accountId))) return null;
        ({ startedAt: catalogRequestStartedAt, loadResult, modelsResult, usageResult } = await fetchBundle(token));
        if (!isCurrent() || !this.usableEntry(this.currentEntry(accountId))) return null;
      }
      if ((summaryOnly || (loadResult.status === 'rejected' && modelsResult.status === 'rejected')) && usageResult.status === 'rejected') {
        if (summaryOnly) throw usageResult.reason;
        let failure = usageResult.reason;
        for (const result of [loadResult, modelsResult, usageResult]) {
          if (result.status === 'rejected' && this.accountPool.observeAccountFailure?.(this.currentEntry(accountId), result.reason, { source: summaryOnly ? 'quota_summary_refresh' : 'quota_full_refresh' })) {
            failure = result.reason;
            break;
          }
        }
        throw failure;
      }
      // Reuse the authoritative catalog parser. A quota refresh must update the
      // same account's routing permissions and model metadata, not just its UI.
      // Discard catalogs overtaken by a later discovery request.
      const modelsCurrent = !summaryOnly && modelsResult.status === 'fulfilled'
        && catalogRequestStartedAt >= (provider.modelCatalogRequestStartedAt || 0);
      if (modelsCurrent && modelsResult.value?.models && typeof modelsResult.value.models === 'object'
        && typeof provider.recordDiscoveredModels === 'function') {
        const catalog = provider.recordDiscoveredModels(modelsResult.value, catalogRequestStartedAt);
        this.accountPool.recordModelCatalog?.(entry, catalog);
      }
      const previous = this.snapshots[accountId] || {};
      const credits = !summaryOnly && loadResult.status === 'fulfilled'
        ? creditSnapshot(loadResult.value)
        : { plan: previous.plan || '', creditType: previous.creditType || '', creditAmount: previous.creditAmount ?? null, minimumCreditAmountForUsage: previous.minimumCreditAmountForUsage ?? null };
      const models = modelsCurrent ? modelQuotaSnapshot(modelsResult.value) : previous.models || {};
      const now = this.now();
      const usageGroups = usageResult.status === 'fulfilled' ? usageQuotaSnapshot(usageResult.value) : [];
      const synthesizedGroups = !usageGroups.length && modelsCurrent ? synthesizeGroupsFromModels(models, now) : [];
      const groupsFresh = usageGroups.length > 0 || synthesizedGroups.length > 0;
      const groups = usageGroups.length ? usageGroups : (synthesizedGroups.length ? synthesizedGroups : (previous.groups || []));
      const observedAt = new Date(now).toISOString();
      const expiresAt = new Date(now + this.staleTtlMs).toISOString();
      const groupsExpiresAt = groupsFresh ? expiresAt : previous.groupsExpiresAt || previous.expiresAt || '';
      const modelsExpiresAt = modelsCurrent ? expiresAt : previous.modelsExpiresAt || previous.expiresAt || '';
      const available = snapshotAvailability(groups, groupsExpiresAt, models, modelsExpiresAt, now,
        !summaryOnly && loadResult.status === 'fulfilled' ? credits.available : null);
      const snapshot = {
        ...previous,
        accountId,
        email: entry.account.email,
        observedAt,
        expiresAt,
        // Each source owns its freshness. When the summary endpoint fails for an
        // account, fresh per-model catalog readings synthesize live group bounds.
        groupsObservedAt: groupsFresh ? observedAt : previous.groupsObservedAt || previous.observedAt || '',
        groupsExpiresAt,
        modelsExpiresAt,
        ...credits,
        available,
        groups,
        models
      };
      this.snapshots[accountId] = snapshot;
      // 完整刷新获取到套餐或模型目录后，自动按新规则同步 adminTier（如 Pro 按是否有 Claude 额度区分付费/试用 Pro，或 Workspace/Plus）。
      const detectedPlan = String(snapshot.plan || entry.account.planName || '');
      if (!summaryOnly && (detectedPlan || credits.isWorkspaceUser) && (loadResult.status === 'fulfilled' || modelsCurrent)) {
        const nextTier = inferAdminTier(detectedPlan, entry.account.adminTier || '', {
          isWorkspaceUser: credits.isWorkspaceUser === true,
          models,
          groups
        });
        this.accountPool.applyDetectedPlan?.(accountId, { planName: detectedPlan, adminTier: nextTier });
      }
      // The periodic full-pool refresh persists its batch once, rather than
      // writing the complete quota file once for every account.
      if (!this.refreshing) this.save();
      return snapshot;
    } catch (error) {
      if (isCurrent() && this.usableEntry(this.currentEntry(accountId))) {
        const summaryDenied = summaryOnly && Number(error?.status) === 403
          && !/verify\s*your\s*account|account.*verif|security.*challenge/i.test(String(error.message || ''));
        if (summaryDenied) {
          // One optional quota endpoint can deny access while generation still
          // works. Confirm through the existing full probe before quarantining;
          // explicit Google verification challenges remain immediate failures.
          void this.refreshAccount(accountId, { summaryOnly: false }).catch(() => {});
        } else {
          this.accountPool.observeAccountFailure?.(this.currentEntry(accountId), error, { source: summaryOnly ? 'quota_summary_refresh' : 'quota_full_refresh' });
        }
      }
      throw error;
    }
  }

  save() {
    this.fs.mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    this.fs.writeFileSync(temporary, `${JSON.stringify(this.snapshots, null, 2)}\n`);
    this.fs.renameSync(temporary, this.file);
  }

  remove(accountId) {
    this.refreshAttempts.delete(accountId);
    if (!Object.prototype.hasOwnProperty.call(this.snapshots, accountId)) return false;
    delete this.snapshots[accountId];
    this.save();
    return true;
  }

  get(accountId, model = '') {
    const snapshot = this.snapshots[accountId];
    if (!snapshot) return null;
    const expiresAt = Date.parse(snapshot.expiresAt) || 0;
    if (expiresAt && expiresAt <= this.now()) return null;
    const modelExpiresAt = Date.parse(snapshot.modelsExpiresAt || snapshot.expiresAt) || 0;
    if (model && modelExpiresAt && modelExpiresAt <= this.now()) return null;
    return this.snapshot(accountId, model, false);
  }

  getSchedulingSnapshot(accountId, now = this.now()) {
    const snapshot = this.snapshots[accountId];
    if (!snapshot) return null;
    const expiresAt = Date.parse(snapshot.groupsExpiresAt || snapshot.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt > now ? snapshot : null;
  }

  peek(accountId, model = '') {
    return this.snapshot(accountId, model, true);
  }

  snapshot(accountId, model = '', allowExpired = false) {
    const snapshot = this.snapshots[accountId];
    if (!snapshot) return null;
    const expiresAt = Date.parse(snapshot.expiresAt) || 0;
    const stale = Boolean(expiresAt && expiresAt <= this.now());
    if (stale && !allowExpired) return null;
    const modelQuota = model ? snapshot.models?.[model] : null;
    const sourceExpiresAt = Date.parse(model
      ? snapshot.modelsExpiresAt || snapshot.expiresAt
      : snapshot.groupsExpiresAt || snapshot.expiresAt) || 0;
    const sourceStale = Boolean(sourceExpiresAt && sourceExpiresAt <= this.now());
    return modelQuota
      ? { ...snapshot, ...modelQuota, accountAvailable: snapshot.available, stale: stale || sourceStale }
      : { ...snapshot, stale: stale || sourceStale };
  }
}

module.exports = { QuotaManager, REFRESH_INTERVAL_MS, TARGETED_REFRESH_MIN_INTERVAL_MS, creditSnapshot, hasClaudeQuotaSignal, inferAdminTier, modelQuotaSnapshot, planFamily, synthesizeGroupsFromModels, usageQuotaSnapshot };
