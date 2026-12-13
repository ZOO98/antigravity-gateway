'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CompactNumber } from '@/components/compact-number';
import { PageHeader } from '@/components/page-header';
import { AlertIcon, RefreshIcon, ScrollIcon } from '@/components/icons';
import { Modal } from '@/components/modal';
import { API_BASE } from '@/lib/base-path';
import { api, ApiError } from '@/lib/api';
import { fmtNumber, fmtRelative } from '@/lib/format';
import type { AuditEntry, DiagnosticEntry, LogPage, RequestLogEntry } from '@/lib/types';

type Tab = 'requests' | 'diagnostics' | 'audit';

function statusBadge(status: number) {
  if (status >= 200 && status < 300) return <span className="sem-tag tag-green">{status}</span>;
  if (status >= 400 && status < 500) return <span className="sem-tag tag-amber">{status}</span>;
  if (status >= 500) return <span className="sem-tag tag-red">{status}</span>;
  return <span className="sem-tag tag-gray">{status || '—'}</span>;
}

function modelTone(model?: string) {
  const s = String(model || '').toLowerCase();
  if (s.includes('claude')) return 'claude';
  if (s.includes('gemini') || s.includes('argon')) return 'blue';
  if (s.includes('gpt') || /\bo[1-9]/.test(s)) return 'teal';
  return 'slate';
}

function latencyClass(ms?: unknown) {
  if (ms == null || ms === '') return 'muted';
  const num = Number(ms);
  if (!Number.isFinite(num)) return 'muted';
  if (num > 6000) return 'lat-slow';
  if (num > 2000) return 'lat-mid';
  return 'lat-fast';
}

function timeOf(value: string | number, timeZone?: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false, timeZone });
}

function formatToolViews(views?: NonNullable<RequestLogEntry['conversion']>['toolViews']) {
  if (!views) return '—';
  const parts: string[] = [];
  if (views.native) parts.push(`原生 ${views.native}`);
  if (views.direct) parts.push(`直接 ${views.direct}`);
  if (views.json) parts.push(`JSON兼容 ${views.json}`);
  if (views.service) parts.push(`服务 ${views.service}`);
  if (views.legacy) parts.push(`旧版 ${views.legacy}`);
  return parts.length ? parts.join(' · ') : '无工具';
}

function formatThinking(conversion?: RequestLogEntry['conversion']) {
  if (!conversion) return '—';
  const parts: string[] = [];
  if (conversion.thinkingLevel !== null && conversion.thinkingLevel !== undefined) parts.push(`档位 ${conversion.thinkingLevel}`);
  if (conversion.thinkingBudget !== null && conversion.thinkingBudget !== undefined) parts.push(`预算 ${conversion.thinkingBudget}`);
  if (conversion.maxOutputTokens) parts.push(`上限 ${fmtNumber(conversion.maxOutputTokens)}`);
  return parts.length ? parts.join(' / ') : '默认';
}

function formatSchemaCache(cache?: NonNullable<RequestLogEntry['conversion']>['schemaCache']) {
  if (!cache) return '—';
  const total = cache.hits + cache.misses;
  if (!total) return '无';
  return `命中 ${cache.hits}/${total} (${Math.round((cache.hits / total) * 100)}%)`;
}

export default function LogsPage() {
  const [tab, setTab] = useState<Tab>('requests');
  const [days, setDays] = useState('7');
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [status, setStatus] = useState('');
  const [ip, setIp] = useState('');
  const [event, setEvent] = useState('');
  const [account, setAccount] = useState('');
  const [action, setAction] = useState('');
  const [actor, setActor] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LogPage<RequestLogEntry | DiagnosticEntry | AuditEntry> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState<RequestLogEntry | null>(null);
  const [following, setFollowing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [mDrawer, setMDrawer] = useState<'filter' | 'ops' | null>(null);
  const toggleMDrawer = (k: 'filter' | 'ops') => setMDrawer((cur) => (cur === k ? null : k));
  const [clearBefore, setClearBefore] = useState(() => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16));
  const [debouncedFilters, setDebouncedFilters] = useState({ key: '', model: '', ip: '', event: '', account: '', action: '', actor: '' });
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedFilters({ key, model, ip, event, account, action, actor });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [key, model, ip, event, account, action, actor]);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError('');
    try {
      let next: LogPage<RequestLogEntry | DiagnosticEntry | AuditEntry>;
      if (tab === 'requests') {
        const params = new URLSearchParams({ days, page: String(page), size: '20' });
        if (debouncedFilters.key) params.set('key', debouncedFilters.key);
        if (debouncedFilters.model) params.set('model', debouncedFilters.model);
        if (status) params.set('status', status);
        if (debouncedFilters.ip) params.set('ip', debouncedFilters.ip);
        next = await api(`/logs/requests?${params}`, { signal: controller.signal });
      } else if (tab === 'diagnostics') {
        const params = new URLSearchParams({ days, page: String(page), size: '20' });
        if (debouncedFilters.event) params.set('event', debouncedFilters.event);
        if (debouncedFilters.account) params.set('account', debouncedFilters.account);
        next = await api(`/logs/diagnostics?${params}`, { signal: controller.signal });
      } else {
        const params = new URLSearchParams({ days, page: String(page), size: '20' });
        if (debouncedFilters.action) params.set('action', debouncedFilters.action);
        if (debouncedFilters.actor) params.set('actor', debouncedFilters.actor);
        next = await api(`/audit?${params}`, { signal: controller.signal });
      }
      if (!controller.signal.aborted) setData(next);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (controller.signal.aborted) return;
      setError(err instanceof ApiError ? err.message : '无法读取日志');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [tab, days, status, debouncedFilters, page]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  useEffect(() => { setPage(1); }, [tab, days, status, debouncedFilters]);

  useEffect(() => {
    if (!following || page !== 1) return;
    const visible = () => { if (!document.hidden) void load(); };
    const timer = window.setInterval(visible, 5000);
    document.addEventListener('visibilitychange', visible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); };
  }, [following, page, load]);

  function downloadLogs() {
    if (tab === 'requests') {
      const query = new URLSearchParams({ days, key, model, status, ip });
      const a = document.createElement('a'); a.href = `${API_BASE}/logs/requests/export?${query}`; a.download = 'agy-request-logs.csv'; a.click();
      return;
    }
    const rows = data?.items || [];
    const fields = [...new Set(rows.flatMap(row => Object.keys(row)))];
    const cell = (value: unknown) => `"${String(value ?? '').replace(/^[=+@-]/, "'$&").replace(/"/g, '""')}"`;
    const csv = '\uFEFF' + [fields.map(cell).join(','), ...rows.map(row => fields.map(field => cell((row as unknown as Record<string, unknown>)[field])).join(','))].join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
    const a = document.createElement('a'); a.href = url; a.download = `agy-${tab}-page-${page}.csv`; a.click(); URL.revokeObjectURL(url);
  }

  async function clearLogs() {
    try {
      await api('/logs/requests', { method: 'DELETE', body: JSON.stringify({ before: new Date(clearBefore).toISOString() }) });
      setClearing(false);
      setPage(1);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '清理失败');
    }
  }

  const items = data?.items || [];
  const activeLogFilters = (days !== '7' ? 1 : 0) + (tab === 'requests'
    ? [key, model, status, ip].filter(Boolean).length
    : tab === 'diagnostics'
      ? [event, account].filter(Boolean).length
      : [action, actor].filter(Boolean).length);

  return (
    <>
      <PageHeader
        title="日志"
        description="请求日志、账号诊断与操作审计 · 不记录提示词与回复"
        actions={<span className="d-only-flex" style={{ gap: 8 }}>
          <button className={following ? 'btn' : 'btn ghost'} type="button" aria-pressed={following} onClick={() => { setFollowing(!following); setPage(1); }}>{following ? '暂停实时' : '实时尾随'}</button>
          <button className="btn ghost" type="button" disabled={!data} onClick={downloadLogs}>{tab === 'requests' ? '导出筛选 CSV' : '导出本页 CSV'}</button>
          {tab === 'requests' ? <button className="btn danger" type="button" onClick={() => setClearing(true)}><ScrollIcon size={14} />清理</button> : null}
          <button className="btn ghost" type="button" onClick={() => void load()}><RefreshIcon size={14} />刷新</button>
        </span>}
      />

      {error ? <div className="notice bad" style={{ marginBottom: 12 }}><AlertIcon size={16} /><span>{error}</span></div> : null}

      <div className="tabs">
        <button className={tab === 'requests' ? 'on' : ''} type="button" onClick={() => setTab('requests')}>请求日志</button>
        <button className={tab === 'diagnostics' ? 'on' : ''} type="button" onClick={() => setTab('diagnostics')}>账号诊断</button>
        <button className={tab === 'audit' ? 'on' : ''} type="button" onClick={() => setTab('audit')}>操作审计</button>
      </div>

      <section className="m-only m-toolbar" data-open={mDrawer || 'none'} aria-label="日志筛选与操作">
        <div className="m-bar">
          <button type="button" aria-expanded={mDrawer === 'filter'} className={`${mDrawer === 'filter' ? 'on' : ''}${activeLogFilters ? ' has-val' : ''}`} onClick={() => toggleMDrawer('filter')}>
            <span>筛选</span>{activeLogFilters ? <em>{activeLogFilters}</em> : <em>{days === '0' ? '全部' : days === '1' ? '今天' : `${days}天`}</em>}
          </button>
          <button type="button" aria-expanded={mDrawer === 'ops'} className={`${mDrawer === 'ops' ? 'on' : ''}${following ? ' has-val' : ''}`} onClick={() => toggleMDrawer('ops')}>
            <span>操作</span>{following ? <em>实时</em> : null}
          </button>
        </div>
        {mDrawer === 'filter' ? <div className="m-drawer m-filter-grid">
          <select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="0">全部</option><option value="1">今天</option><option value="7">近 7 天</option><option value="30">近 30 天</option>
          </select>
          {tab === 'requests' ? <>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">全部状态</option><option value="2xx">2xx</option><option value="4xx">4xx</option><option value="5xx">5xx</option><option value="200">200</option><option value="401">401</option><option value="429">429</option>
            </select>
            <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="密钥名称或 ID" />
            <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="模型" />
            <input value={ip} onChange={(e) => setIp(e.target.value)} placeholder="来源 IP" />
          </> : null}
          {tab === 'diagnostics' ? <>
            <input value={event} onChange={(e) => setEvent(e.target.value)} placeholder="事件类型" />
            <input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="账号" />
          </> : null}
          {tab === 'audit' ? <>
            <input value={action} onChange={(e) => setAction(e.target.value)} placeholder="动作" />
            <input value={actor} onChange={(e) => setActor(e.target.value)} placeholder="操作者" />
          </> : null}
        </div> : null}
        {mDrawer === 'ops' ? <div className="m-drawer">
          <div className="m-hscroll">
            <button type="button" className={following ? 'on' : ''} onClick={() => { setFollowing(!following); setPage(1); }}>{following ? '暂停实时' : '实时尾随'}</button>
            <button type="button" disabled={!data} onClick={downloadLogs}>导出 CSV</button>
            {tab === 'requests' ? <button type="button" className="danger" onClick={() => setClearing(true)}>清理日志</button> : null}
            <button type="button" onClick={() => void load()}>刷新</button>
          </div>
        </div> : null}
      </section>

      <div className="log-filters d-only-flex">
        <select value={days} onChange={(event) => setDays(event.target.value)}>
          <option value="0">全部（保留期内）</option><option value="1">今天</option><option value="7">近 7 天</option><option value="30">近 30 天</option>
        </select>
        {tab === 'requests' ? <>
          <input value={key} onChange={(event) => setKey(event.target.value)} placeholder="密钥名称或 ID" />
          <input value={model} onChange={(event) => setModel(event.target.value)} placeholder="模型" />
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">全部状态</option><option value="2xx">2xx</option><option value="4xx">4xx</option><option value="5xx">5xx</option><option value="200">200</option><option value="401">401</option><option value="429">429</option>
          </select>
          <input value={ip} onChange={(event) => setIp(event.target.value)} placeholder="来源 IP" />
        </> : null}
        {tab === 'diagnostics' ? <>
          <input value={event} onChange={(event) => setEvent(event.target.value)} placeholder="事件类型" />
          <input value={account} onChange={(event) => setAccount(event.target.value)} placeholder="账号" />
        </> : null}
        {tab === 'audit' ? <>
          <input value={action} onChange={(event) => setAction(event.target.value)} placeholder="动作，如 account.update" />
          <input value={actor} onChange={(event) => setActor(event.target.value)} placeholder="操作者" />
        </> : null}
      </div>

      <div className="panel d-only" style={{ padding: '8px 12px 4px' }}>
        {loading && !data ? <div className="skeleton" style={{ height: 220 }} /> : (
          <table className="table">
            {tab === 'requests' ? <>
              <thead><tr><th>时间</th><th>密钥</th><th>模型</th><th>账号</th><th>状态</th><th className="num">延迟</th><th className="num">Token</th><th>IP</th></tr></thead>
              <tbody>
                {(items as RequestLogEntry[]).map((row) => (
                  <tr key={row.id} onClick={() => setDetail(row)} style={{ cursor: 'pointer' }}>
                    <td className="muted">{timeOf(row.ts, data?.timezone)}</td>
                    <td>{row.keyName || row.key ? <span className="sem-tag tag-violet">{row.keyName || row.key}</span> : <span className="muted">—</span>}</td>
                    <td>{row.model ? <span className={`sem-tag tag-${modelTone(row.model)}`}>{row.model}</span> : <span className="muted">—</span>}</td>
                    <td><span className="sem-tag tag-slate">{row.accountLabel || '—'}</span></td>
                    <td>{statusBadge(row.status)}</td>
                    <td className="num"><span className={latencyClass(row.latencyMs)}>{row.latencyMs}ms</span></td>
                    <td className="num"><span className={row.total ? 'num-accent' : 'muted'}><CompactNumber value={row.total} /></span></td>
                    <td><span className="sem-tag tag-code">{row.ip || '—'}</span></td>
                  </tr>
                ))}
              </tbody>
            </> : null}
            {tab === 'diagnostics' ? <>
              <thead><tr><th>时间</th><th>事件</th><th>账号</th><th>结果</th><th className="num">耗时</th><th>详情</th></tr></thead>
              <tbody>
                {(items as DiagnosticEntry[]).map((row, index) => (
                  <tr key={`${row.at}-${index}`}>
                    <td className="muted">{timeOf(row.at, data?.timezone)}</td>
                    <td><span className="sem-tag tag-code">{row.event}</span></td>
                    <td><span className="sem-tag tag-slate">{String(row.accountLabel || '—')}</span></td>
                    <td>{row.errorCode ? <span className="sem-tag tag-red">{String(row.errorCode)}</span> : <span className="sem-tag tag-green">ok</span>}</td>
                    <td className="num"><span className={latencyClass(row.durationMs)}>{row.durationMs ? `${row.durationMs}ms` : '—'}</span></td>
                    <td className="muted tiny">{String(row.message || row.reason || row.category || '')}</td>
                  </tr>
                ))}
              </tbody>
            </> : null}
            {tab === 'audit' ? <>
              <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>结果</th><th>IP</th><th className="num">耗时</th></tr></thead>
              <tbody>
                {(items as AuditEntry[]).map((row, index) => (
                  <tr key={`${row.ts}-${index}`}>
                    <td className="muted">{timeOf(row.ts, data?.timezone)}</td>
                    <td><span className="sem-tag tag-teal">{row.actor}</span></td>
                    <td><span className="sem-tag tag-code">{row.action}</span></td>
                    <td className="muted">{row.target || '—'}</td>
                    <td>{row.result === 'ok' ? <span className="sem-tag tag-green">ok</span> : row.result === 'pending' ? <span className="sem-tag tag-amber">pending</span> : <span className="sem-tag tag-red">{row.result}</span>}</td>
                    <td><span className="sem-tag tag-code">{row.ip}</span></td>
                    <td className="num"><span className={latencyClass(row.durationMs)}>{row.durationMs ? `${row.durationMs}ms` : '—'}</span></td>
                  </tr>
                ))}
              </tbody>
            </> : null}
            {!items.length ? <tbody><tr><td colSpan={8} className="muted" style={{ textAlign: 'center', padding: 30 }}>没有匹配的日志</td></tr></tbody> : null}
          </table>
        )}
      </div>

      <div className="m-only m-list">
        {loading && !data ? [0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 60 }} />) : items.length ? <>
          {tab === 'requests' ? (items as RequestLogEntry[]).map((row) => (
            <article className="m-card m-card-tight m-clickable" key={row.id} onClick={() => setDetail(row)}>
              <div className="m-card-head">
                <div className="m-card-title">
                  {statusBadge(row.status)}
                  {row.model ? <span className={`sem-tag tag-${modelTone(row.model)}`}>{row.model}</span> : <strong>—</strong>}
                </div>
                <span className="m-card-meta">
                  <span className={latencyClass(row.latencyMs)}>{row.latencyMs}ms</span> · <span className={row.total ? 'num-accent' : 'muted'}><CompactNumber value={row.total} /></span>
                </span>
              </div>
              <div className="m-card-sub" style={{ gap: '4px 6px' }}>
                <span>{timeOf(row.ts, data?.timezone)}</span>
                {row.keyName || row.key ? <span className="sem-tag tag-violet">{row.keyName || row.key}</span> : null}
                {row.accountLabel ? <span className="sem-tag tag-slate">{row.accountLabel}</span> : null}
                {row.ip ? <span className="sem-tag tag-code">{row.ip}</span> : null}
              </div>
            </article>
          )) : null}
          {tab === 'diagnostics' ? (items as DiagnosticEntry[]).map((row, index) => (
            <article className="m-card m-card-tight" key={`${row.at}-${index}`}>
              <div className="m-card-head">
                <div className="m-card-title">
                  {row.errorCode ? <span className="sem-tag tag-red">{String(row.errorCode)}</span> : <span className="sem-tag tag-green">ok</span>}
                  <span className="sem-tag tag-code">{row.event}</span>
                </div>
                <span className="m-card-meta">{row.durationMs ? <span className={latencyClass(row.durationMs)}>{`${row.durationMs}ms`}</span> : timeOf(row.at, data?.timezone)}</span>
              </div>
              <div className="m-card-sub" style={{ gap: '4px 6px' }}>
                <span>{timeOf(row.at, data?.timezone)}</span>
                {row.accountLabel ? <span className="sem-tag tag-slate">{String(row.accountLabel)}</span> : null}
              </div>
              {(row.message || row.reason || row.category) ? <div className="m-card-note">{String(row.message || row.reason || row.category)}</div> : null}
            </article>
          )) : null}
          {tab === 'audit' ? (items as AuditEntry[]).map((row, index) => (
            <article className="m-card m-card-tight" key={`${row.ts}-${index}`}>
              <div className="m-card-head">
                <div className="m-card-title">
                  {row.result === 'ok' ? <span className="sem-tag tag-green">ok</span> : row.result === 'pending' ? <span className="sem-tag tag-amber">pending</span> : <span className="sem-tag tag-red">{row.result}</span>}
                  <span className="sem-tag tag-code">{row.action}</span>
                </div>
                <span className="sem-tag tag-teal">{row.actor}</span>
              </div>
              <div className="m-card-sub" style={{ gap: '4px 6px' }}>
                <span>{timeOf(row.ts, data?.timezone)}</span>
                <span>{row.target || '—'}</span>
                {row.ip ? <span className="sem-tag tag-code">{row.ip}</span> : null}
              </div>
            </article>
          )) : null}
        </> : <div className="panel account-empty"><p>没有匹配的日志</p></div>}
      </div>
      <div className="footer">
        <span>{data?.timezone && `统计时区 ${data.timezone} · `}请求日志保留 30 天 · 导出最多扫描最近 20,000 条 · 实时尾随每 5 秒更新</span>
        <span className="flex" style={{ gap: 8 }}>
          <button className="btn ghost small" type="button" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</button>
          <span>第 {data?.page || page} 页 · {data?.truncated ? '至少' : '共'} {data?.total || 0} 条</span>
          <button className="btn ghost small" type="button" disabled={!data?.hasMore} onClick={() => { setFollowing(false); setPage((value) => value + 1); }}>下一页</button>
        </span>
      </div>

      {detail ? (
        <Modal title="请求详情" description={`${detail.id} · ${detail.model || '未知模型'}`} onClose={() => setDetail(null)}>
          {detail.conversion ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, marginBottom: 12, padding: 12, borderRadius: 10, background: 'var(--bg-soft, rgba(127,127,127,0.08))', fontSize: 12 }}>
              <div>
                <div className="muted tiny">识别客户端</div>
                <div style={{ fontWeight: 600, marginTop: 2 }}>
                  {detail.conversion.clientProfile || detail.conversion.identityProfile || '通用 / 未匹配'}
                </div>
              </div>
              <div>
                <div className="muted tiny">指令封装</div>
                <div style={{ marginTop: 2 }}>
                  {detail.conversion.envelopeApplied ? <span className="badge green">已封装</span> : <span className="badge">未封装</span>}
                </div>
              </div>
              <div>
                <div className="muted tiny">工具视图（{detail.conversion.clientTools ?? detail.tools ?? 0} 声明）</div>
                <div style={{ fontWeight: 500, marginTop: 2 }}>{formatToolViews(detail.conversion.toolViews)}</div>
              </div>
              <div>
                <div className="muted tiny">思考与输出上限</div>
                <div style={{ fontWeight: 500, marginTop: 2 }}>{formatThinking(detail.conversion)}</div>
              </div>
              <div>
                <div className="muted tiny">Schema 缓存</div>
                <div style={{ fontWeight: 500, marginTop: 2 }}>{formatSchemaCache(detail.conversion.schemaCache)}</div>
              </div>
              <div>
                <div className="muted tiny">工具调用签名</div>
                <div style={{ fontWeight: 500, marginTop: 2 }}>
                  {detail.conversion.wire ? `${detail.conversion.wire.signedCalls}/${detail.conversion.wire.calls} 已签名` : '—'}
                </div>
              </div>
            </div>
          ) : null}
          <pre className="log-detail">{JSON.stringify(detail, null, 2)}</pre>
        </Modal>
      ) : null}

      {clearing ? (
        <Modal title="清理请求日志" description="只删除截止时间之前的记录，不可撤销。" onClose={() => setClearing(false)} footer={<>
          <button className="btn ghost" type="button" onClick={() => setClearing(false)}>取消</button>
          <button className="btn danger" type="button" onClick={clearLogs}>确认清理</button>
        </>}>
          <div className="form-grid"><div className="field"><label htmlFor="clear-before">截止时间</label><input id="clear-before" type="datetime-local" value={clearBefore} onChange={(event) => setClearBefore(event.target.value)} /></div></div>
        </Modal>
      ) : null}
    </>
  );
}
