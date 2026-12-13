import type { Account } from './types';

type ArgonProbe = Account & {
  models?: string[];
  capabilities?: string[];
  quota?: (Account['quota'] & { models?: Record<string, unknown> | null }) | null;
};

function lower(value: unknown) {
  return String(value ?? '').toLowerCase();
}

// Argon 账号判定：额度分组、额度模型表、模型能力任一处带 argon 即命中。
export function hasArgon(account: Account | null | undefined): boolean {
  if (!account) return false;
  const probe = account as ArgonProbe;
  const groups = probe.quota?.groups || [];
  if (groups.some((group) => lower(group.id).includes('argon') || lower(group.displayName).includes('argon'))) return true;
  const quotaModels = probe.quota?.models && typeof probe.quota.models === 'object' ? Object.keys(probe.quota.models) : [];
  if (quotaModels.some((model) => lower(model).includes('argon'))) return true;
  if ((probe.models || []).some((model) => lower(model).includes('argon'))) return true;
  if ((probe.capabilities || []).some((item) => lower(item).includes('argon'))) return true;
  return false;
}

export function argonFirst<T extends Account>(list: T[]): T[] {
  return list
    .map((account, index) => ({ account, index, argon: hasArgon(account) ? 1 : 0 }))
    .sort((left, right) => (right.argon - left.argon) || (left.index - right.index))
    .map((entry) => entry.account);
}
