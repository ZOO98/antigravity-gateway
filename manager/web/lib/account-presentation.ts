import type { Account, ProxySnapshot, Quota } from './types';
import { hasArgon } from './argon';

export const ADMIN_TIERS = [
  { id: '', label: '未分类' },
  { id: 'ultra20x', label: 'Ultra 20×' },
  { id: 'ultra5x', label: 'Ultra 5×' },
  { id: 'paidPro', label: '付费 Pro' },
  { id: 'trialPro', label: '试用 Pro' },
  { id: 'free', label: 'Free' }
];

export function tierLabel(account: Account): string {
  return ADMIN_TIERS.find(({ id }) => id === account.adminTier)?.label ?? '未分类';
}

// 套餐标识：方块徽记（非胶囊），glyph 为主字，caption 为小字说明。
export type TierMark = { id: string; glyph: string; caption: string; label: string };
const TIER_MARKS: Record<string, Omit<TierMark, 'id'>> = {
  ultra20x: { glyph: '20×', caption: 'ULTRA', label: 'Ultra 20×' },
  ultra5x: { glyph: '5×', caption: 'ULTRA', label: 'Ultra 5×' },
  paidPro: { glyph: 'PRO', caption: '付费', label: '付费 Pro' },
  trialPro: { glyph: 'PRO', caption: '试用', label: '试用 Pro' },
  free: { glyph: 'FREE', caption: '免费', label: 'Free' }
};

export function tierMark(account: Pick<Account, 'adminTier'>): TierMark {
  const id = account.adminTier && TIER_MARKS[account.adminTier] ? account.adminTier : 'none';
  return { id, ...(TIER_MARKS[id] || { glyph: '—', caption: '未分类', label: '未分类' }) };
}

// 上游真实套餐与人工标注是否矛盾（只在上游给出明确套餐时判断）。
export function tierPlanMismatch(account: Account): string {
  const plan = account.quota?.plan || account.planName || '';
  const upstream = /ultra/i.test(plan) ? 'ultra' : /pro/i.test(plan) ? 'pro' : /^(free-tier|free|starter)$/i.test(plan) ? 'free' : '';
  const tier = account.adminTier || '';
  if (!upstream || !tier) return '';
  const expected = tier.startsWith('ultra') ? 'ultra' : tier.endsWith('Pro') ? 'pro' : 'free';
  return expected === upstream ? '' : `上游套餐为「${accountPlan(account)}」，与标注「${tierLabel(account)}」不一致，建议重检套餐`;
}

// 调度状态：参与轮询 / 仅挂机（保活不轮询）/ 已暂停。
export type ScheduleKey = 'active' | 'keepalive' | 'paused';
export function scheduleState(account: Pick<Account, 'enabled' | 'keepaliveOnly'>): ScheduleKey {
  if (account.keepaliveOnly) return 'keepalive';
  return account.enabled ? 'active' : 'paused';
}

export const HEALTH_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'healthy', label: '健康' },
  { id: 'error', label: '异常' },
  { id: 'tos', label: 'TOS' },
  { id: 'cooldown', label: '冷却/限流' },
  { id: 'unknown', label: '待核验' }
];

export const SCHEDULE_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '调度中' },
  { id: 'keepalive', label: '仅挂机' },
  { id: 'paused', label: '已暂停' }
];

export function matchesHealth(account: Account, filter: string): boolean {
  return filter === 'all' || accountHealth(account).key === filter;
}

export function matchesSchedule(account: Account, filter: string): boolean {
  return filter === 'all' || scheduleState(account) === filter;
}

export function matchesTier(account: Account, filter: string): boolean {
  return filter === 'all' || (account.adminTier || '') === filter;
}

// 记住上次筛选：只接受已知取值，旧版本/被篡改的存储一律回落为「全部」。
export type AccountFilters = { tier: string; health: string; schedule: string };
export const DEFAULT_ACCOUNT_FILTERS: AccountFilters = { tier: 'all', health: 'all', schedule: 'all' };
export const ACCOUNT_FILTERS_STORAGE_KEY = 'agy-admin.accounts.filters.v1';

export function parseStoredFilters(raw: string | null | undefined): AccountFilters {
  let value: Partial<AccountFilters> = {};
  try { value = raw ? JSON.parse(raw) || {} : {}; } catch { value = {}; }
  const pick = (input: unknown, allowed: string[]) => typeof input === 'string' && allowed.includes(input) ? input : 'all';
  return {
    tier: pick(value.tier, ['all', ...ADMIN_TIERS.map(({ id }) => id)]),
    health: pick(value.health, HEALTH_FILTERS.map(({ id }) => id)),
    schedule: pick(value.schedule, SCHEDULE_FILTERS.map(({ id }) => id))
  };
}

// 天然排序：
// 1) 套餐档位：Ultra 20× -> Ultra 5× -> 付费 Pro -> 试用 Pro -> Free -> 未分类
// 2) 同套餐内按状态：参与轮转(健康 -> 冷却/待核验) -> 仅挂机 -> 未启用(已暂停) -> 异常 -> TOS -> 完全关闭(已暂停且异常/TOS)
// 3) 同档同状态内保留 Argon 靠前，并维持原有稳定顺序
const TIER_ORDER: Record<string, number> = {
  ultra20x: 0,
  ultra5x: 1,
  paidPro: 2,
  trialPro: 3,
  free: 4
};

export function tierSortRank(account: Pick<Account, 'adminTier'>): number {
  const key = account.adminTier || '';
  return Object.prototype.hasOwnProperty.call(TIER_ORDER, key) ? TIER_ORDER[key] : 5;
}

export function statusSortRank(account: Account): number {
  const healthKey = accountHealth(account).key;
  const sched = scheduleState(account);
  const broken = healthKey === 'tos' || healthKey === 'error';
  if (sched === 'paused' && broken) return healthKey === 'tos' ? 7 : 6;
  if (healthKey === 'tos') return 5;
  if (healthKey === 'error') return 4;
  if (sched === 'paused') return 3;
  if (sched === 'keepalive') return 2;
  return healthKey === 'healthy' ? 0 : 1;
}

export function sortAccounts<T extends Account>(accounts: T[]): T[] {
  return accounts
    .map((account, index) => ({
      account,
      index,
      tier: tierSortRank(account),
      status: statusSortRank(account),
      argon: hasArgon(account) ? 0 : 1
    }))
    .sort((a, b) => (a.tier - b.tier) || (a.status - b.status) || (a.argon - b.argon) || (a.index - b.index))
    .map((entry) => entry.account);
}

export function tosReviewDue(account: Account, now: number): boolean {
  if (accountHealth(account).key !== 'tos') return false;
  const checked = Date.parse(account.healthCheckedAt || '');
  return !Number.isFinite(checked) || checked > now || now - checked >= 6 * 60 * 60 * 1000;
}

const REGIONS: [string, RegExp][] = [
  ['香港', /香港|hong[ -]?kong|\b(?:hk|hkg)\b/i],
  ['东京', /东京|東京|tokyo|\b(?:nrt|hnd)\b/i],
  ['首尔', /首尔|首爾|seoul|\bicn\b/i],
  ['俄亥俄', /俄亥俄|ohio|\bcmh\b/i]
];

export function regionSummary(accounts: Account[], snapshot: ProxySnapshot) {
  const names = new Map(snapshot.proxies.map(({ id, name }) => [id, name]));
  const counts = new Map<string, number>(REGIONS.map(([name]) => [name, 0]));
  for (const account of accounts) {
    const key = account.providerType === 'robin' ? `robin:${account.id}` : account.id;
    const id = snapshot.bindings[key];
    const matches = REGIONS.filter(([, pattern]) => pattern.test(names.get(id) || ''));
    const name = !id ? '默认出口' : matches.length === 1 ? matches[0][0] : '其他或未知';
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return Array.from(counts.entries());
}

export type HealthPresentation = { key: string; label: string; tone: string };

export function accountHealth(account: Account): HealthPresentation {
  const evidence = `${account.healthReason || ''} ${account.healthMessage || ''} ${account.lastError || ''}`;
  if (/TOS[_ -]?VIOLATION|\bterms\s+of\s+service\b|违反.{0,8}(服务)?条款|条款违规/i.test(evidence)) {
    return { key: 'tos', label: 'TOS', tone: 'red' };
  }
  const newerSuccess = Date.parse(account.lastSuccessAt || '') > Date.parse(account.healthCheckedAt || '');
  if (!newerSuccess && account.healthCheckStatus === 'rate_limited') return { key: 'cooldown', label: '限流（429）', tone: 'amber' };
  if (!newerSuccess && account.healthCheckStatus === 'unknown') return { key: 'unknown', label: '待核验', tone: '' };
  const state = account.healthState && account.healthState !== 'available' ? account.healthState : account.state;
  if (state === 'verification_required') return { key: 'error', label: '需核验', tone: 'amber' };
  if (state === 'authentication_error') return { key: 'error', label: '凭据失效', tone: 'red' };
  if (state === 'access_denied' || account.healthReason === 'account_access_denied') return { key: 'error', label: '访问受限', tone: 'red' };
  if (state === 'cooldown') return { key: 'cooldown', label: '冷却', tone: 'amber' };
  if (state === 'available' || (state === 'disabled' && account.healthState === 'available' && account.lastSuccessAt)) {
    return { key: 'healthy', label: '健康', tone: 'green' };
  }
  if (state === 'disabled' || state === 'unknown') return { key: 'unknown', label: '待核验', tone: '' };
  return { key: 'error', label: '异常', tone: 'red' };
}

export function accountPlan(account: Account): string {
  const plan = account.quota?.plan || account.planName || '';
  if (/^(g1-ultra-tier|ultra)$/i.test(plan)) return 'Google AI Ultra';
  if (/^(g1-pro-tier|pro)$/i.test(plan)) return 'Google AI Pro';
  if (/^(free-tier|free|starter)$/i.test(plan)) return 'Starter · 免费';
  return plan || '套餐待核验';
}

export function quotaIsStale(quota: Quota, now = Date.now()): boolean {
  return Boolean(quota && (quota.stale || (quota.expiresAt && Date.parse(quota.expiresAt) <= now)));
}

export function matchesAccountFilter(account: Account, filter: string): boolean {
  if (filter === 'all') return true;
  if (filter === 'enabled') return account.enabled;
  if (filter === 'disabled') return !account.enabled && !account.keepaliveOnly;
  if (filter === 'keepalive') return Boolean(account.keepaliveOnly);
  return accountHealth(account).key === filter;
}

export function resetTimeLabel(value: string, now = Date.now()): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '重置时间未知';
  const diff = time - now;
  if (diff <= 0) return '已到重置时间，待刷新';
  const minutes = Math.ceil(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟后重置`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}后重置`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后重置`;
}
