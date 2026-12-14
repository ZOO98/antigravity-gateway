'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '@/components/page-header';
import { AlertIcon, PlusIcon, RefreshIcon, SearchIcon } from '@/components/icons';
import { Modal } from '@/components/modal';
import { AddAccountDialog } from '@/components/accounts/add-account-dialog';
import { EditAccountDialog } from '@/components/accounts/edit-account-dialog';
import { AccountCard } from '@/components/accounts/account-card';
import { LayersGlyph, ShieldGlyph, ShuffleGlyph, TierSwatch, XGlyph } from '@/components/accounts/account-marks';
import { api, ApiError } from '@/lib/api';
import { applyAccountSchedulePatch } from '@/lib/account-state';
import {
  ACCOUNT_FILTERS_STORAGE_KEY, ADMIN_TIERS, DEFAULT_ACCOUNT_FILTERS, HEALTH_FILTERS, SCHEDULE_FILTERS,
  accountHealth, accountPlan, matchesHealth, matchesSchedule, matchesTier, parseStoredFilters, regionSummary, sortAccounts, tierLabel, tosReviewDue,
  type AccountFilters, type ScheduleKey
} from '@/lib/account-presentation';
import { useAuth } from '@/lib/auth';
import type { Account, AccountsResponse, ProxySnapshot } from '@/lib/types';

// 套餐筛选按档位从高到低，未分类放最后。
const TIER_FILTERS = [...ADMIN_TIERS.filter(({ id }) => id), ...ADMIN_TIERS.filter(({ id }) => !id)];

export default function AccountsPage() {
  const [data, setData] = useState<AccountsResponse | null>(null);
  const [proxies, setProxies] = useState<ProxySnapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const { me } = useAuth();
  const canEdit = me?.role === 'admin';
  const [proxyError, setProxyError] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<AccountFilters>(DEFAULT_ACCOUNT_FILTERS);
  const [filtersRestored, setFiltersRestored] = useState(false);
  const [randomizing, setRandomizing] = useState(false);
  const [tosChecking, setTosChecking] = useState(false);
  const [planChecking, setPlanChecking] = useState(false);
  const [planCheckingId, setPlanCheckingId] = useState('');
  const [mobileSection, setMobileSection] = useState<'search' | 'ops' | 'filter' | 'exit' | null>(null);
  const toggleMobileSection = (key: 'search' | 'ops' | 'filter' | 'exit') => setMobileSection((current) => (current === key ? null : key));
  const [editing, setEditing] = useState<Account | null>(null);
  const [deleting, setDeleting] = useState<Account | null>(null);
  const [confirm, setConfirm] = useState('');
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [togglingIds, setTogglingIds] = useState<string[]>([]);
  const [batch, setBatch] = useState<{ done: number; total: number } | null>(null);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);

  const notify = useCallback((text: string, isError = false) => setToast({ text, error: isError }), []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const load = useCallback(async () => {
    const [accountResult, proxyResult] = await Promise.allSettled([
      api<AccountsResponse>('/accounts'),
      api<ProxySnapshot>('/proxies')
    ]);
    if (accountResult.status === 'fulfilled') {
      setData(accountResult.value);
      setError('');
    } else {
      setError(accountResult.reason instanceof ApiError ? accountResult.reason.message : '无法读取账号列表');
    }
    setProxyError(proxyResult.status === 'rejected');
    if (proxyResult.status === 'fulfilled') setProxies(proxyResult.value);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // 记住上次筛选：首次挂载时恢复，之后每次变化写回 localStorage（搜索词不记忆，避免下次打开莫名少号）。
  useEffect(() => {
    try { setFilters(parseStoredFilters(window.localStorage.getItem(ACCOUNT_FILTERS_STORAGE_KEY))); } catch { /* 隐私模式等不可用时保持默认 */ }
    setFiltersRestored(true);
  }, []);
  useEffect(() => {
    if (!filtersRestored) return;
    try { window.localStorage.setItem(ACCOUNT_FILTERS_STORAGE_KEY, JSON.stringify(filters)); } catch { /* ignore */ }
  }, [filters, filtersRestored]);
  const setFilter = (key: keyof AccountFilters, value: string) => setFilters((current) => ({ ...current, [key]: value }));

  const searched = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = data?.items || [];
    if (!needle) return list;
    return list.filter((account) => {
      const key = account.providerType === 'robin' ? `robin:${account.id}` : account.id;
      const proxyName = proxies?.proxies.find((proxy) => proxy.id === proxies.bindings[key])?.name || '';
      return `${account.email} ${account.id} ${account.note || ''} ${tierLabel(account)} ${accountHealth(account).label} ${account.keepaliveOnly ? '仅挂机 仅保活 保活挂机 keepalive' : account.enabled ? '' : '已暂停 paused'} ${accountPlan(account)} ${proxyName}`.toLowerCase().includes(needle);
    });
  }, [data, query, proxies]);
  const items = useMemo(() => sortAccounts(searched.filter((account) =>
    matchesTier(account, filters.tier) && matchesHealth(account, filters.health) && matchesSchedule(account, filters.schedule))),
  [searched, filters]);
  // 分面计数：每组数字 = 当前搜索 + 其它两组筛选下的数量。
  const counts = useMemo(() => {
    const tally = (ids: string[], keep: (a: Account) => boolean, match: (a: Account, id: string) => boolean) => {
      const pool = searched.filter(keep);
      return Object.fromEntries(ids.map((id) => [id, pool.filter((account) => match(account, id)).length]));
    };
    return {
      tier: tally(['all', ...TIER_FILTERS.map(({ id }) => id)], (a) => matchesHealth(a, filters.health) && matchesSchedule(a, filters.schedule), matchesTier),
      health: tally(HEALTH_FILTERS.map(({ id }) => id), (a) => matchesTier(a, filters.tier) && matchesSchedule(a, filters.schedule), matchesHealth),
      schedule: tally(SCHEDULE_FILTERS.map(({ id }) => id), (a) => matchesTier(a, filters.tier) && matchesHealth(a, filters.health), matchesSchedule)
    };
  }, [searched, filters]);
  const activeFilterCount = (filters.tier !== 'all' ? 1 : 0) + (filters.health !== 'all' ? 1 : 0) + (filters.schedule !== 'all' ? 1 : 0);
  const filtered = Boolean(query.trim()) || activeFilterCount > 0;
  const clearFilters = () => { setQuery(''); setFilters(DEFAULT_ACCOUNT_FILTERS); };
  const due = items.filter((account) => tosReviewDue(account, now)).length;
  const enabledCount = (data?.items || []).filter((account) => account.enabled).length;

  async function randomizeProxies() {
    setRandomizing(true);
    try {
      const res = await api<{ snapshot: ProxySnapshot; updated: number; skipped: string[]; counts: Record<string, number> }>('/proxies/randomize', { method: 'POST', body: JSON.stringify({}) });
      setProxies(res.snapshot);
      const summary = Object.entries(res.counts || {}).map(([k, v]) => `${k} ${v}`).join(' · ');
      notify(`已完成一键随机均衡出口（更新 ${res.updated} 个${res.skipped?.length ? `，跳过在途 ${res.skipped.length} 个` : ''}）：${summary}`);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '随机分配出口失败', true);
    } finally {
      setRandomizing(false);
    }
  }

  async function runTosRecheck() {
    setTosChecking(true);
    try {
      const res = await api<{ checked: Array<{ id: string; recovered: boolean }> }>('/accounts/tos-recheck', { method: 'POST', body: JSON.stringify({}) });
      const recovered = (res.checked || []).filter((x) => x.recovered).length;
      notify(`TOS 重检完成：检测 ${(res.checked || []).length} 个，恢复 ${recovered} 个`);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'TOS 重检失败', true);
    } finally {
      setTosChecking(false);
    }
  }

  async function recheckPlans(account?: Account) {
    if (planChecking || planCheckingId) return;
    if (account) setPlanCheckingId(account.id);
    else setPlanChecking(true);
    try {
      const res = await api<{
        total?: number;
        skipped?: string;
        checked?: Array<{ id: string; email: string; previousPlan: string; plan: string; previousTier: string; tier: string; planChanged: boolean; tierChanged: boolean }>;
        failed?: Array<{ id: string; email: string; error: string }>;
      }>('/accounts/plan-recheck', {
        method: 'POST',
        body: JSON.stringify(account ? { accountIds: [account.id] } : {})
      });
      if (res.skipped === 'already_running') {
        notify('套餐检测正在进行中，请稍候');
        return;
      }
      const checked = res.checked || [];
      const failed = res.failed || [];
      if (account) {
        const hit = checked[0];
        if (hit) {
          const planText = hit.plan || '未识别';
          notify(hit.tierChanged
            ? `${account.email || account.id} 套餐重检完成：${planText}（档位已更新）`
            : `${account.email || account.id} 套餐重检完成：${planText}（无变化）`);
        } else {
          notify(failed[0]?.error || '套餐检测失败', true);
        }
      } else {
        const tierChanged = checked.filter((item) => item.tierChanged).length;
        const planChanged = checked.filter((item) => item.planChanged).length;
        const changeText = tierChanged
          ? `档位变更 ${tierChanged} 个`
          : planChanged ? `上游套餐更新 ${planChanged} 个` : '套餐均无变化';
        notify(`套餐重检完成：检测 ${checked.length} 个，${changeText}${failed.length ? `，失败 ${failed.length} 个` : ''}`, failed.length > 0 && checked.length === 0);
      }
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : '套餐重检失败', true);
    } finally {
      setPlanChecking(false);
      setPlanCheckingId('');
    }
  }

  const handleSaved = useCallback((message: string) => {
    notify(message);
    void load();
  }, [load, notify]);

  async function changeSchedule(account: Account, nextMode: ScheduleKey) {
    if (togglingIds.includes(account.id)) return;
    const nextEnabled = nextMode !== 'paused';
    const nextKeepalive = nextMode === 'keepalive';
    const label = nextMode === 'active' ? '已开启' : nextMode === 'keepalive' ? '已设为挂机' : '已暂停';
    setTogglingIds((current) => [...current, account.id]);
    try {
      await api(`/accounts/${encodeURIComponent(account.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: nextEnabled, keepaliveOnly: nextKeepalive, provider: account.providerType })
      });
      setData((current) => current ? { ...current, items: applyAccountSchedulePatch(current.items, account.id, nextEnabled, nextKeepalive) } : current);
      notify(`${label} ${account.email || account.id}`);
      await load();
    } catch (err) {
      notify(err instanceof ApiError || err instanceof Error ? err.message : '切换调度模式失败', true);
    } finally {
      setTogglingIds((current) => current.filter((id) => id !== account.id));
    }
  }

  async function recheck(account: Account) {
    setBusyId(account.id);
    try {
      const result = await api<{ unchanged?: boolean }>(`/accounts/${encodeURIComponent(account.id)}/recheck`, {
        method: 'POST',
        body: JSON.stringify({ provider: account.providerType })
      });
      notify(result.unchanged ? '账号健康，已跳过重检' : '账号重检成功');
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : '重检失败', true);
    } finally {
      setBusyId('');
    }
  }

  async function batchRecheck() {
    const list = (data?.items || []).filter((account) => account.enabled);
    if (!list.length) return;
    setBatch({ done: 0, total: list.length });
    const queue = [...list];
    let succeeded = 0, skipped = 0, failed = 0;
    const worker = async () => {
      while (queue.length) {
        const account = queue.shift();
        if (!account) return;
        try {
          const result = await api<{ unchanged?: boolean }>(`/accounts/${encodeURIComponent(account.id)}/recheck`, {
            method: 'POST',
            body: JSON.stringify({ provider: account.providerType })
          });
          if (result.unchanged) skipped++; else succeeded++;
        } catch { failed++; }
        setBatch((current) => current ? { ...current, done: current.done + 1 } : current);
      }
    };
    await Promise.all([worker(), worker()]);
    setBatch(null);
    notify(`重检成功 ${succeeded} 个，跳过 ${skipped} 个，失败 ${failed} 个`, failed > 0);
    await load();
  }

  async function remove() {
    if (!deleting) return;
    setDeletingBusy(true);
    try {
      await api(`/accounts/${encodeURIComponent(deleting.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm: confirm.trim(), provider: deleting.providerType })
      });
      setDeleting(null);
      setConfirm('');
      notify('账号已删除');
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : '删除失败', true);
    } finally {
      setDeletingBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="账号"
        description="每个账号的状态、套餐、额度与出口，一页查看"
        actions={<>
          {canEdit ? <button className="btn" type="button" onClick={() => setAdding(true)}><PlusIcon size={14} />添加账号</button> : null}
          <button className="btn ghost" type="button" onClick={() => void load()}><RefreshIcon size={14} />刷新</button>
        </>}
      />

      {error ? <div className="notice bad" style={{ marginBottom: 12 }}><AlertIcon size={16} /><span>{error}</span></div> : null}

      <section className="acc-panel" data-m-open={mobileSection || 'none'} aria-label="账号筛选与批量操作">
        <div className="acc-mobile-bar" role="tablist" aria-label="移动端工具栏">
          <button type="button" aria-expanded={mobileSection === 'search'} className={`${mobileSection === 'search' ? 'on' : ''}${query.trim() ? ' has-val' : ''}`} onClick={() => toggleMobileSection('search')}>
            <SearchIcon size={13} /><span>搜索</span>{query.trim() ? <i className="acc-m-dot" aria-hidden="true" /> : null}
          </button>
          {canEdit ? <button type="button" aria-expanded={mobileSection === 'ops'} className={mobileSection === 'ops' ? 'on' : ''} onClick={() => toggleMobileSection('ops')}>
            <LayersGlyph size={13} /><span>操作</span>
          </button> : null}
          <button type="button" aria-expanded={mobileSection === 'filter'} className={`${mobileSection === 'filter' ? 'on' : ''}${activeFilterCount ? ' has-val' : ''}`} onClick={() => toggleMobileSection('filter')}>
            <span>筛选</span>{activeFilterCount ? <em>{activeFilterCount}</em> : null}
          </button>
          <button type="button" aria-expanded={mobileSection === 'exit'} className={`${mobileSection === 'exit' ? 'on' : ''}${due > 0 ? ' has-warn' : ''}`} onClick={() => toggleMobileSection('exit')}>
            <span>出口</span><em>{items.length}/{data?.items.length || 0}</em>
          </button>
        </div>

        <div className="acc-panel-top">
          <label className="acc-search">
            <SearchIcon size={15} />
            <input aria-label="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索邮箱、ID、套餐、状态、出口或备注" />
            {query ? <button type="button" className="acc-search-clear" aria-label="清空搜索" onClick={() => setQuery('')}><XGlyph size={12} /></button> : null}
          </label>
          {canEdit ? <div className="acc-ops" role="group" aria-label="批量操作">
            <button type="button" onClick={batchRecheck} disabled={Boolean(batch) || Boolean(busyId) || !enabledCount} title="对所有已启用账号跑一次真实推理重检">
              <RefreshIcon size={13} />{batch ? `重检中 ${batch.done}/${batch.total}` : `重检启用 ${enabledCount}`}
            </button>
            <button type="button" onClick={() => void recheckPlans()} disabled={planChecking || Boolean(planCheckingId) || !(data?.items.length)} title="一键重新检测所有账号的上游套餐与档位（含已暂停与仅挂机账号，不消耗模型额度）">
              <LayersGlyph size={13} />{planChecking ? '套餐检测中…' : '重检套餐'}
            </button>
            <button type="button" onClick={runTosRecheck} disabled={tosChecking} title="立即重检所有 TOS 封禁账号">
              <ShieldGlyph size={13} />{tosChecking ? 'TOS 重检中…' : '重检 TOS'}
            </button>
            {proxies && proxies.proxies.length > 0 ? <button type="button" onClick={randomizeProxies} disabled={randomizing} title="把账号随机均衡分配到各出口">
              <ShuffleGlyph size={13} />{randomizing ? '分配中…' : '均衡出口'}
            </button> : null}
          </div> : null}
        </div>

        <div className="acc-facets">
          <div className="acc-facet" role="group" aria-label="按套餐筛选">
            <span className="acc-facet-label">套餐</span>
            <div className="acc-seg">
              <button type="button" aria-pressed={filters.tier === 'all'} className={filters.tier === 'all' ? 'on' : ''} onClick={() => setFilter('tier', 'all')}>全部<em>{counts.tier.all}</em></button>
              {TIER_FILTERS.map(({ id, label }) => <button key={id || 'none'} type="button" aria-pressed={filters.tier === id}
                className={`${filters.tier === id ? 'on' : ''}${counts.tier[id] ? '' : ' zero'}`} onClick={() => setFilter('tier', id)}>
                <TierSwatch tierId={id} />{label}<em>{counts.tier[id]}</em>
              </button>)}
            </div>
          </div>
          <div className="acc-facet" role="group" aria-label="按健康状态筛选">
            <span className="acc-facet-label">状态</span>
            <div className="acc-seg">
              {HEALTH_FILTERS.map(({ id, label }) => <button key={id} type="button" aria-pressed={filters.health === id}
                className={`h-${id}${filters.health === id ? ' on' : ''}${counts.health[id] ? '' : ' zero'}`} onClick={() => setFilter('health', id)}>
                {id !== 'all' ? <i aria-hidden="true" /> : null}{label}<em>{counts.health[id]}</em>
              </button>)}
            </div>
          </div>
          <div className="acc-facet" role="group" aria-label="按调度状态筛选">
            <span className="acc-facet-label">调度</span>
            <div className="acc-seg">
              {SCHEDULE_FILTERS.map(({ id, label }) => <button key={id} type="button" aria-pressed={filters.schedule === id}
                className={`s-${id}${filters.schedule === id ? ' on' : ''}${counts.schedule[id] ? '' : ' zero'}`} onClick={() => setFilter('schedule', id)}>
                {label}<em>{counts.schedule[id]}</em>
              </button>)}
            </div>
          </div>
          {filtered ? <div className="acc-m-clear"><button type="button" onClick={clearFilters}>清除筛选（当前 {items.length} / {data?.items.length || 0}）</button></div> : null}
        </div>

        <div className="acc-panel-foot">
          {data && proxies && !proxyError ? <div className="acc-regions" aria-label="当前列表出口分布">
            <span>出口分布</span>
            {regionSummary(items, proxies).filter(([, count]) => count > 0).map(([name, count]) => <span key={name}>{name}<b>{count}</b></span>)}
          </div> : proxyError ? <span className="acc-foot-warn">代理信息读取失败，暂不能确认绑定出口</span> : <span />}
          {due > 0 ? <span className="acc-foot-warn" role="status" title="TOS 封禁账号每 6 小时自动重检一次，也可点「重检 TOS」立即执行">{due} 个 TOS 账号已到自动重检周期</span> : null}
          <div className="acc-result">
            <span>显示 <b>{items.length}</b> / {data?.items.length || 0}</span>
            {filtered ? <button type="button" onClick={clearFilters}>清除筛选</button> : null}
          </div>
        </div>
      </section>

      {loading && !data ? <div className="acc-grid" aria-label="正在加载账号" aria-busy="true">{[0, 1, 2, 3, 4, 5].map((index) => <div className="skeleton acc-card-skeleton" key={index} />)}</div>
        : items.length ? <div className="acc-grid">
          {items.map((account) => <AccountCard key={`${account.providerType}:${account.id}`} account={account} proxies={proxies} proxyError={proxyError} now={now} canEdit={canEdit}
            toggling={togglingIds.includes(account.id)} checking={busyId === account.id} planChecking={planCheckingId === account.id}
            recheckBlocked={Boolean(busyId) || Boolean(batch)} planRecheckBlocked={planChecking || Boolean(planCheckingId)}
            onChangeSchedule={(mode) => void changeSchedule(account, mode)} onEdit={() => setEditing(account)} onRecheck={() => void recheck(account)}
            onRecheckPlan={() => void recheckPlans(account)}
            onDelete={() => { setDeleting(account); setConfirm(''); }} />)}
        </div> : <div className="panel account-empty"><h2>{error ? '暂时无法读取账号' : data?.items.length ? '没有匹配的账号' : '还没有账号'}</h2>
          <p>{error ? '请刷新后重试。' : data?.items.length ? '试试其他筛选条件，或清空搜索。' : '添加账号后，可在这里查看状态与额度。'}</p>
          {filtered ? <button className="btn ghost" type="button" onClick={clearFilters}>清除筛选</button> : null}
        </div>}
      <div className="footer"><span>筛选条件自动记忆 · 套餐标签橙点表示与上游套餐不一致 · 代理管理位于设置</span><span>显示 {items.length} / {data?.items.length || 0} 个账号</span></div>

      {editing ? <EditAccountDialog account={editing} proxies={proxies} onClose={() => setEditing(null)} onSaved={handleSaved} /> : null}
      {adding ? <AddAccountDialog proxies={proxies} onClose={() => setAdding(false)} onAdded={handleSaved} /> : null}

      {deleting ? (
        <Modal
          title="删除账号"
          description={`这会删除 ${deleting.email || deleting.id} 的本地凭据，并立即停止调度。不可撤销。`}
          onClose={() => { if (!deletingBusy) setDeleting(null); }}
          footer={<>
            <button className="btn ghost" type="button" onClick={() => setDeleting(null)} disabled={deletingBusy}>取消</button>
            <button className="btn danger" type="button" onClick={remove} disabled={deletingBusy || !confirm.trim()}>{deletingBusy ? '删除中…' : '确认删除'}</button>
          </>}
        >
          <div className="form-grid">
            <div className="field">
              <label htmlFor="delete-confirm">输入 <b>{deleting.email || deleting.id}</b> 确认</label>
              <input id="delete-confirm" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" />
            </div>
          </div>
        </Modal>
      ) : null}

      {toast ? <div className={`toast${toast.error ? ' error' : ''}`} role="status">{toast.text}</div> : null}
    </>
  );
}
