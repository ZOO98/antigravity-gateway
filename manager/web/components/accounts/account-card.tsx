import { useState } from 'react';
import { accountHealth, accountPlan, quotaIsStale, resetTimeLabel, tierPlanMismatch } from '@/lib/account-presentation';
import { fmtRelative, fmtTime } from '@/lib/format';
import { currentQuotaGroups, quotaBucketKey, quotaBucketLabel, quotaGroupLabel, quotaKind } from '@/lib/quota';
import { BASE_PATH } from '@/lib/base-path';
// 本地补丁「Argon 置顶」的卡片记号
import { hasArgon } from '@/lib/argon';
import type { Account, ProxySnapshot, QuotaBucket, QuotaGroup } from '@/lib/types';
import { ArgonMark, HealthMark, ScheduleMark, TierTag } from './account-marks';

function QuotaSlot({ bucket, label, claude, window, now }: { bucket?: QuotaBucket; label: string; claude?: boolean; window: '5h' | 'weekly'; now: number }) {
  const fraction = bucket && Number.isFinite(bucket.remainingFraction) ? Math.min(1, Math.max(0, bucket.remainingFraction)) : null;
  const percent = fraction == null ? null : Math.round(fraction * 100);
  const tone = percent == null ? '' : percent < 20 ? 'red' : percent < 50 ? 'amber' : 'green';
  const barTone = claude ? 'brand-claude' : tone;
  const reset = bucket?.resetTime && Number.isFinite(Date.parse(bucket.resetTime)) ? Date.parse(bucket.resetTime) : null;
  const resetText = reset == null ? (bucket ? '未知' : '—') : reset <= now ? '待刷'
    : new Date(reset).toLocaleString('zh-CN', window === '5h' ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' });
  const winLabel = window === '5h' ? '5h' : '周';
  return <span className={`q-slot${bucket ? '' : ' none'}`} title={bucket ? `${label} ${winLabel}：剩余 ${percent ?? '—'}% · ${reset ? `${resetTimeLabel(bucket.resetTime, now)}（${fmtTime(bucket.resetTime)}）` : '重置时间未知'}` : `${label} 无${winLabel}窗口`}>
    <span className="q-w">{winLabel}</span>
    <span className="q-bar" role={percent == null ? undefined : 'meter'} aria-label={`${label} ${winLabel}剩余额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
      <i className={barTone} style={{ width: `${percent ?? 0}%` }} />
    </span>
    <b className={tone}>{percent == null ? '—' : `${percent}%`}</b>
    <time dateTime={bucket?.resetTime || undefined}>{resetText}</time>
  </span>;
}

function QuotaStrip({ group, now, shortName, fullName, claude }: { group?: QuotaGroup; now: number; shortName: string; fullName: string; claude?: boolean }) {
  return <div className="acc-q-row">
    <span className="acc-q-name" title={group?.description || fullName}>{shortName}</span>
    <QuotaSlot label={fullName} claude={claude} window="5h" now={now} bucket={group?.buckets.find((b) => quotaBucketKey(b) === '5h')} />
    <QuotaSlot label={fullName} claude={claude} window="weekly" now={now} bucket={group?.buckets.find((b) => quotaBucketKey(b) === 'weekly')} />
  </div>;
}

function shortProxy(name: string): string {
  // 紧凑展示：去掉括弧里的长机房备注，hover 显示完整名称与地址
  return name.replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim() || name;
}

export function AccountCard({ account, proxies, proxyError, now, canEdit, toggling, checking, planChecking, recheckBlocked, planRecheckBlocked, onToggle, onEdit, onRecheck, onRecheckPlan, onDelete }: {
  account: Account; proxies: ProxySnapshot | null; proxyError: boolean; now: number; canEdit: boolean;
  toggling: boolean; checking: boolean; planChecking: boolean; recheckBlocked: boolean; planRecheckBlocked: boolean;
  onToggle: () => void; onEdit: () => void; onRecheck: () => void; onRecheckPlan: () => void; onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const health = accountHealth(account);
  const bindingKey = account.providerType === 'robin' ? `robin:${account.id}` : account.id;
  const proxyId = proxies?.bindings[bindingKey];
  const proxy = proxies?.proxies.find((item) => item.id === proxyId);
  const groups = currentQuotaGroups(account.quota?.groups);
  const gemini = groups.find((group) => quotaKind(group) === 'gemini');
  const claude = groups.find((group) => quotaKind(group) === 'claude');
  const stale = quotaIsStale(account.quota, now);
  const updatedAt = account.quota?.observedAt || account.quota?.updatedAt;
  const failure = account.healthMessage || account.lastError;
  const healthUpdatedAt = account.healthCheckedAt;
  const updateText = !groups.length && healthUpdatedAt ? `${fmtRelative(healthUpdatedAt)}核验` : stale ? '历史' : updatedAt ? fmtRelative(updatedAt) : '未刷';
  const detailId = `account-detail-${account.providerType}-${account.id}`;
  const mismatch = tierPlanMismatch(account);
  const proxyFull = proxyError ? '代理读取失败' : !proxies ? '读取中…' : proxy?.name || (proxyId ? '代理不可用' : '默认出口');
  const proxyCompact = proxy?.name ? shortProxy(proxy.name) : proxyFull;
  const footText = mismatch ? mismatch : (account.note || accountPlan(account));

  const isUnhealthy = health.key === 'tos' || health.key === 'error';
  return <article className={`acc-card${!account.enabled && !account.keepaliveOnly ? ' paused' : ''}${account.keepaliveOnly ? ' keepalive' : ''}${isUnhealthy ? ' unhealthy' : ''}`} aria-label={account.email || account.id}>
    <header className="acc-card-head">
      <div className="acc-card-title">
        <h2 title={account.email || account.id}>{account.email || account.id}</h2>
        {hasArgon(account) ? <ArgonMark /> : null}
      </div>
      <button className={`switch compact${account.enabled ? ' on' : ''}`} type="button" role="switch"
        aria-checked={account.enabled} aria-label={`${account.enabled ? '暂停' : '启用'} ${account.email || account.id}`}
        title={toggling ? '保存中…' : account.enabled ? '点击暂停调度' : '点击启用调度'}
        disabled={!canEdit || toggling || checking} onClick={onToggle} />
    </header>

    <div className="acc-card-status">
      <TierTag account={account} />
      <HealthMark account={account} now={now} />
      <ScheduleMark account={account} toggling={toggling} />
      <span className={`acc-card-exit${stale ? ' stale' : ''}`} title={[proxyFull, proxy?.endpoint, updatedAt ? fmtTime(updatedAt) : ''].filter(Boolean).join(' · ')}>
        {proxyCompact}<em>{updateText}</em>
      </span>
    </div>

    <section className={`acc-card-quota${stale ? ' stale' : ''}`} aria-label="账号额度">
      {groups.length ? <>
        <QuotaStrip group={gemini} now={now} shortName="Gemini" fullName="Gemini" />
        <QuotaStrip group={claude} now={now} shortName="Claude" fullName="Claude / GPT" claude />
      </> : <p className="acc-card-quota-empty">
        {health.key === 'tos' || health.label === '访问受限' ? '访问受限 · 暂无额度' : '暂无额度数据'}
        {!account.enabled ? <span>· 已暂停未探测</span> : null}
      </p>}
    </section>

    <footer className="acc-card-foot">
      <p className={mismatch ? 'warn' : account.note ? '' : 'muted'} title={footText}>{footText}</p>
      <div className="acc-card-btns">
        {canEdit ? <button type="button" onClick={onEdit} disabled={toggling || checking}>编辑</button> : null}
        <button type="button" aria-expanded={expanded} aria-controls={detailId} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '详情'}</button>
      </div>
    </footer>

    {expanded ? <section className="acc-card-details" id={detailId} aria-label="账号详情">
      {failure && health.key !== 'healthy' ? <p className="acc-detail-alert">{failure}</p> : null}
      {mismatch ? <p className="acc-detail-alert">{mismatch}</p> : null}
      {stale ? <p className="acc-detail-alert">{account.enabled && health.key === 'healthy' ? '分组汇总为历史缓存，账号仍正常参与轮询。' : '额度记录为历史快照，暂停或异常期间未自动探测。'}</p> : null}
      <dl>
        <div><dt>账号 ID</dt><dd>{account.id}</dd></div>
        <div><dt>上游套餐</dt><dd>{accountPlan(account)}</dd></div>
        <div><dt>来源 / 权重</dt><dd>{account.providerType === 'robin' ? 'Gemini App' : 'Antigravity'} / {account.weight}</dd></div>
        <div><dt>出口代理</dt><dd>{proxy ? `${proxy.name} · ${proxy.endpoint}` : proxyFull} <a href={`${BASE_PATH}/settings/#proxies`}>管理</a></dd></div>
        <div><dt>健康核验</dt><dd>{fmtTime(healthUpdatedAt)}</dd></div>
        <div><dt>最近成功</dt><dd>{fmtTime(account.lastSuccessAt)}</dd></div>
        {account.cooldownUntil && Date.parse(account.cooldownUntil) > now ? <div><dt>冷却结束</dt><dd>{fmtTime(account.cooldownUntil)}</dd></div> : null}
        <div><dt>备注</dt><dd>{account.note || '暂无备注'}</dd></div>
        {groups.flatMap((group) => group.buckets.map((bucket) => <div key={`${group.id}-${bucket.id}`}><dt>{quotaGroupLabel(group)} {quotaBucketLabel(bucket)}</dt><dd>{Math.round(bucket.remainingFraction * 100)}% · {resetTimeLabel(bucket.resetTime, now)}</dd></div>))}
      </dl>
      {canEdit ? <div className="acc-detail-actions">
        <button className="btn ghost small" type="button" onClick={onRecheckPlan} disabled={planRecheckBlocked || toggling || checking}>{planChecking ? '检测中…' : '重检套餐'}</button>
        <button className="btn ghost small" type="button" onClick={onRecheck} disabled={recheckBlocked || toggling || !account.enabled}>{checking ? '检测中…' : '重检健康'}</button>
        <button className="btn danger small" type="button" onClick={onDelete} disabled={toggling || checking}>删除</button>
      </div> : null}
    </section> : null}
  </article>;
}
