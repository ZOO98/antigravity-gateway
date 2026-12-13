'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '@/components/page-header';
import { AlertIcon, BoxesIcon, RefreshIcon, SearchIcon } from '@/components/icons';
import { Modal } from '@/components/modal';
import { api, ApiError } from '@/lib/api';
import type { ModelEntry, ModelsResponse } from '@/lib/types';

function fmtContext(value: number | null) {
  if (!value) return '—';
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value % (1024 * 1024) ? 1 : 0)}M`;
  if (value >= 1024) return `${Math.round(value / 1024)}K`;
  return String(value);
}

export default function ModelsPage() {
  const [data, setData] = useState<ModelsResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<ModelEntry | null>(null);
  const [mDrawer, setMDrawer] = useState<'search' | 'ops' | null>(null);
  const toggleMDrawer = (k: 'search' | 'ops') => setMDrawer((cur) => (cur === k ? null : k));
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);

  const notify = useCallback((text: string, isError = false) => setToast({ text, error: isError }), []);
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(null), 3800); return () => window.clearTimeout(timer); }, [toast]);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const next = await api<ModelsResponse>(`/models${force ? '?force=1' : ''}`);
      setData(next);
      setError('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '无法读取模型目录');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function discover() {
    setBusy('discover');
    try {
      await api('/models/discover', { method: 'POST' });
      notify('模型目录已重新发现');
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : '发现失败', true);
    } finally {
      setBusy('');
    }
  }

  async function testModel(id: string) {
    setBusy(id);
    try {
      const result = await api<{ latencyMs: number; text: string; usage?: { total_tokens?: number } }>(`/models/${encodeURIComponent(id)}/test`, { method: 'POST' });
      notify(`${result.latencyMs}ms · ${result.usage?.total_tokens || 0} Token · ${result.text || '无文本回复'}`);
    } catch (err) { notify(err instanceof Error ? err.message : '测试失败', true); }
    finally { setBusy(''); }
  }

  async function downloadCatalog(kind: 'codex' | 'claude') {
    try {
      const catalogs = await api<Record<string, unknown>>('/catalogs');
      const url = URL.createObjectURL(new Blob([JSON.stringify(catalogs[kind], null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = `${kind}-models.json`; a.click(); URL.revokeObjectURL(url);
    } catch (err) { notify(err instanceof Error ? err.message : '下载失败', true); }
  }

  async function sync() {
    setBusy('sync');
    try {
      await api('/catalogs/sync', { method: 'POST' });
      notify('Codex / Claude 目录已同步');
    } catch (err) {
      notify(err instanceof Error ? err.message : '同步失败', true);
    } finally {
      setBusy('');
    }
  }

  const items = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (data?.items || []).filter((model) => {
      if (!needle) return true;
      return `${model.id} ${model.displayName} ${model.aliases.join(' ')}`.toLowerCase().includes(needle);
    });
  }, [data, query]);

  const stats = useMemo(() => {
    const all = data?.items || [];
    const disabled = all.filter((model) => !model.enabled).length;
    return {
      total: all.length,
      enabled: all.length - disabled,
      aliases: all.reduce((sum, model) => sum + model.aliases.length, 0),
      disabled
    };
  }, [data]);

  return (
    <>
      <PageHeader
        title="模型"
        description="从基座发现的模型、来源、上下文与别名；参数只影响新请求"
        actions={<span className="d-only-flex" style={{ gap: 8 }}>
          <button className="btn ghost" type="button" onClick={discover} disabled={Boolean(busy)}><RefreshIcon size={14} />{busy === 'discover' ? '发现中…' : '重新发现'}</button>
          <button className="btn" type="button" onClick={sync} disabled={Boolean(busy)}>{busy === 'sync' ? '同步中…' : '同步目录'}</button>
        </span>}
      />

      {data?.stale ? <div className="notice bad">上游发现失败，正在显示上次目录。</div> : null}
      {error ? <div className="notice bad" style={{ marginBottom: 12 }}><AlertIcon size={16} /><span>{error}</span></div> : null}

      <div className="cards c4 m-kpi-4">
        <div className="card"><div className="stat-label">可用模型<BoxesIcon size={14} /></div><div className="stat-value">{stats.total}</div><div className="stat-hint">来自基座目录</div></div>
        <div className="card"><div className="stat-label">已启用</div><div className="stat-value">{stats.enabled}</div><div className="stat-hint">Cloud Code 在线提供</div></div>
        <div className="card"><div className="stat-label">别名</div><div className="stat-value">{stats.aliases}</div><div className="stat-hint">请求会按别名解析</div></div>
        <div className="card"><div className="stat-label">已停用</div><div className="stat-value">{stats.disabled}</div><div className="stat-hint">停用后从 /v1/models 隐藏</div></div>
      </div>

      <section className="m-only m-toolbar" data-open={mDrawer || 'none'} aria-label="模型工具栏">
        <div className="m-bar">
          <button type="button" aria-expanded={mDrawer === 'search'} className={`${mDrawer === 'search' ? 'on' : ''}${query.trim() ? ' has-val' : ''}`} onClick={() => toggleMDrawer('search')}>
            <SearchIcon size={13} /><span>搜索</span>{query.trim() ? <em>{items.length}</em> : null}
          </button>
          <button type="button" aria-expanded={mDrawer === 'ops'} className={mDrawer === 'ops' ? 'on' : ''} onClick={() => toggleMDrawer('ops')}>
            <RefreshIcon size={13} /><span>操作</span><em>{stats.total} 模型</em>
          </button>
        </div>
        {mDrawer === 'search' ? <div className="m-drawer">
          <input className="m-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索模型 ID、显示名或别名" autoFocus />
        </div> : null}
        {mDrawer === 'ops' ? <div className="m-drawer">
          <div className="m-hscroll">
            <button type="button" onClick={discover} disabled={Boolean(busy)}>{busy === 'discover' ? '发现中…' : '重新发现'}</button>
            <button type="button" onClick={sync} disabled={Boolean(busy)}>{busy === 'sync' ? '同步中…' : '同步目录'}</button>
            <button type="button" onClick={() => void downloadCatalog('codex')}>Codex JSON</button>
            <button type="button" onClick={() => void downloadCatalog('claude')}>Claude JSON</button>
          </div>
        </div> : null}
      </section>

      <div className="log-filters d-only-flex" style={{ marginTop: 12 }}>
        <div style={{ position: 'relative', flex: 1, minWidth: 220 }}>
          <SearchIcon size={14} style={{ position: 'absolute', left: 11, top: 10, color: 'var(--muted)' }} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索模型 ID、显示名或别名" style={{ width: '100%', paddingLeft: 32 }} />
        </div>
        <button className="btn ghost small" onClick={() => void downloadCatalog('codex')}>Codex JSON</button><button className="btn ghost small" onClick={() => void downloadCatalog('claude')}>Claude JSON</button><span className="muted tiny">读取于 {data?.discoveredAt ? new Date(data.discoveredAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'}</span>
      </div>

      <div className="panel d-only" style={{ padding: '8px 12px 4px' }}>
        {loading && !data ? <div className="skeleton" style={{ height: 220 }} /> : (
          <table className="table">
            <thead><tr><th>模型</th><th>来源</th><th>上下文</th><th>最大输出</th><th>别名</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {items.map((model) => (
                <tr key={model.id}>
                  <td><div className="strong">{model.displayName}</div><div className="muted tiny">{model.id}</div></td>
                  <td><span className={`badge ${model.source === 'robin' ? 'violet' : 'blue'}`}>{model.source === 'robin' ? 'Gemini App' : 'Cloud Code'}</span></td>
                  <td className="muted">{fmtContext(model.contextWindow)}</td>
                  <td className="muted">{fmtContext(model.maxOutputTokens)}</td>
                  <td className="muted tiny">{model.aliases.length ? model.aliases.join(', ') : '—'}</td>
                  <td>{model.enabled ? <span className="badge green">启用</span> : <span className="badge">已停用</span>}</td>
                  <td><button className="btn ghost small" type="button" disabled={Boolean(busy) || !model.enabled} onClick={() => void testModel(model.id)}>{busy === model.id ? '测试中…' : '测试'}</button><button className="btn ghost small" type="button" onClick={() => setEditing(model)}>编辑</button></td>
                </tr>
              ))}
              {!items.length ? <tr><td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 30 }}>没有匹配的模型</td></tr> : null}
            </tbody>
          </table>
        )}
      </div>

      <div className="m-only m-list">
        {loading && !data ? [0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 68 }} />) : items.length ? items.map((model) => (
          <article className={`m-card m-card-tight${model.enabled ? '' : ' muted-card'}`} key={model.id}>
            <div className="m-card-head">
              <div className="m-card-title">
                <strong>{model.displayName}</strong>
                <span className={`m-tag ${model.source === 'robin' ? 'violet' : 'blue'}`}>{model.source === 'robin' ? 'App' : 'CC'}</span>
                {!model.enabled ? <span className="m-tag">停用</span> : null}
              </div>
              <div className="m-inline-btns">
                <button type="button" disabled={Boolean(busy) || !model.enabled} onClick={() => void testModel(model.id)}>{busy === model.id ? '测…' : '测试'}</button>
                <button type="button" onClick={() => setEditing(model)}>编辑</button>
              </div>
            </div>
            <div className="m-card-sub">
              <span className="m-mono">{model.id}</span>
              <span>上 {fmtContext(model.contextWindow)} / 出 {fmtContext(model.maxOutputTokens)}</span>
            </div>
            {model.aliases.length ? <div className="m-card-note">别名：{model.aliases.join(', ')}</div> : null}
          </article>
        )) : <div className="panel account-empty"><p>没有匹配的模型</p></div>}
      </div>
      <div className="footer"><span>上下文与输出上限优先使用管理设置，其次使用上游元数据</span><span>共 {items.length} 个模型</span></div>

      {editing ? <EditModelDialog model={editing} onClose={() => setEditing(null)} onSaved={(message) => { notify(message); void load(); }} /> : null}
      {toast ? <div className={`toast${toast.error ? ' error' : ''}`} role="status">{toast.text}</div> : null}
    </>
  );
}

function EditModelDialog({ model, onClose, onSaved }: { model: ModelEntry; onClose: () => void; onSaved: (message: string) => void }) {
  const [displayName, setDisplayName] = useState(model.displayName);
  const [contextWindow, setContextWindow] = useState(model.contextWindow ? String(model.contextWindow) : '');
  const [maxOutputTokens, setMaxOutputTokens] = useState(model.maxOutputTokens ? String(model.maxOutputTokens) : '');
  const [temperature, setTemperature] = useState(model.defaultTemperature == null ? '' : String(model.defaultTemperature));
  const [maxTokens, setMaxTokens] = useState(model.defaultMaxTokens == null ? '' : String(model.defaultMaxTokens));
  const [aliases, setAliases] = useState(model.aliases.join('\n'));
  const [enabled, setEnabled] = useState(model.enabled);
  const [note, setNote] = useState(model.note || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setSaving(true);
    setError('');
    try {
      await api(`/models/${encodeURIComponent(model.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          displayName,
          contextWindow: contextWindow ? Number(contextWindow) : null,
          maxOutputTokens: maxOutputTokens ? Number(maxOutputTokens) : null,
          defaultTemperature: temperature === '' ? null : Number(temperature),
          defaultMaxTokens: maxTokens === '' ? null : Number(maxTokens),
          aliases: aliases.split(/[\n,]/).map((item) => item.trim()).filter(Boolean),
          enabled,
          note
        })
      });
      onSaved('模型设置已保存');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="编辑模型" description={model.id} onClose={onClose} footer={<>
      <button className="btn ghost" type="button" onClick={onClose}>取消</button>
      <button className="btn" type="button" onClick={save} disabled={saving}>{saving ? '保存中…' : '保存'}</button>
    </>}>
      <div className="form-grid">
        <div className="form-row">
          <div className="field"><label htmlFor="model-name">显示名</label><input id="model-name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={100} /></div>
          <div className="switch-row"><span>启用</span><button className={`switch${enabled ? ' on' : ''}`} type="button" role="switch" aria-checked={enabled} onClick={() => setEnabled(!enabled)} /></div>
        </div>
        <div className="form-row">
          <div className="field"><label htmlFor="model-context">上下文窗口（Token）</label><input id="model-context" type="number" min={1024} value={contextWindow} onChange={(event) => setContextWindow(event.target.value)} /></div>
          <div className="field"><label htmlFor="model-output">最大输出（Token）</label><input id="model-output" type="number" min={1} value={maxOutputTokens} onChange={(event) => setMaxOutputTokens(event.target.value)} /></div>
        </div>
        <div className="form-row"><div className="field"><label htmlFor="model-temperature">默认 temperature（空为上游默认）</label><input id="model-temperature" type="number" min={0} max={2} step={0.1} value={temperature} onChange={e => setTemperature(e.target.value)} /></div><div className="field"><label htmlFor="model-max-tokens">默认 max_tokens</label><input id="model-max-tokens" type="number" min={1} max={1000000} value={maxTokens} onChange={e => setMaxTokens(e.target.value)} /></div></div><div className="field"><label htmlFor="model-aliases">别名（逗号或换行，请求时按别名解析）</label><textarea id="model-aliases" value={aliases} onChange={(event) => setAliases(event.target.value)} /></div>
        <div className="field"><label htmlFor="model-note">备注</label><input id="model-note" value={note} maxLength={200} onChange={(event) => setNote(event.target.value)} /></div>
        {error ? <div className="login-error">{error}</div> : null}
      </div>
    </Modal>
  );
}
