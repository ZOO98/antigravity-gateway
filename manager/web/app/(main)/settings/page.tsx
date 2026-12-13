'use client';

import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/api';
import { fmtTime } from '@/lib/format';
import { ProxyPanel } from '@/components/accounts/proxy-panel';
import { RefreshIcon } from '@/components/icons';
import { useAuth } from '@/lib/auth';
import type { ProxySnapshot } from '@/lib/types';

type Settings = { user: { username: string; role: string }; managerVersion: string; gateway: { ok: boolean; version?: string }; requestLogRetentionDays: number; auditRetentionDays: number; initialPasswordPending: boolean; passwordChangedAt: string | null; usernameChangedAt?: string | null };

export default function SettingsPage() {
  const { me, refresh } = useAuth();
  const [proxies, setProxies] = useState<ProxySnapshot | null>(null);
  const [proxyError, setProxyError] = useState('');
  const [proxyMessage, setProxyMessage] = useState('');
  const [data, setData] = useState<Settings | null>(null);
  const [secTab, setSecTab] = useState<'username' | 'password'>('username');
  const [newUsername, setNewUsername] = useState('');
  const [namePassword, setNamePassword] = useState('');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [secOpen, setSecOpen] = useState(false);
  async function load() { try { setData(await api<Settings>('/settings')); } catch (err) { setError(err instanceof Error ? err.message : '设置读取失败'); } }
  useEffect(() => { void load(); }, []);
  async function loadProxies() {
    try { setProxies(await api<ProxySnapshot>('/proxies')); setProxyError(''); }
    catch (err) { setProxyError(err instanceof Error ? err.message : '代理读取失败'); }
  }
  useEffect(() => { void loadProxies(); }, []);
  async function saveUsername(event: React.FormEvent) {
    event.preventDefault(); setError(''); setMessage('');
    const trimmed = newUsername.trim();
    if (!trimmed) { setError('请输入新的管理员名称。'); return; }
    if (trimmed === data?.user.username) { setError('新名称与当前管理员名称相同。'); return; }
    setBusy(true);
    try {
      const res = await api<{ changed: boolean; user: { username: string; role: string } }>('/auth/username', {
        method: 'POST',
        body: JSON.stringify({ newUsername: trimmed, currentPassword: namePassword })
      });
      setNewUsername('');
      setNamePassword('');
      setMessage(`管理员名称已修改为「${res.user.username}」，下次请使用新名称登录，其他已登录会话已失效。`);
      await Promise.all([load(), refresh()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改名称失败');
    } finally {
      setBusy(false);
    }
  }
  async function savePassword(event: React.FormEvent) {
    event.preventDefault(); setError(''); setMessage('');
    if (next !== confirm) { setError('两次新密码不一致。'); return; }
    setBusy(true);
    try { await api('/auth/password', { method: 'POST', body: JSON.stringify({ currentPassword: current, newPassword: next }) }); setCurrent(''); setNext(''); setConfirm(''); setMessage('密码已更新，其他已登录会话已失效。'); await load(); }
    catch (err) { setError(err instanceof Error ? err.message : '修改失败'); }
    finally { setBusy(false); }
  }
  return <>
    <PageHeader title="设置" description="账户安全、出口代理与网关信息" />
    {error ? <div className="notice bad" role="alert" style={{ marginBottom: 10 }}>{error}</div> : null}
    {message ? <div className="notice info" role="status" style={{ marginBottom: 10 }}>{message}</div> : null}
    <div className="row r11 settings-grid">
      <section className={`panel m-collapse${secOpen ? ' open' : ''}`}>
        <div className="panel-head">
          <div>
            <h2>账户安全</h2>
            <p><b style={{ color: 'var(--ink)' }}>{data?.user.username || '—'}</b> · {data?.user.role === 'admin' ? '管理员' : '只读用户'}</p>
          </div>
          {data?.user.role === 'admin' ? <>
            <div className="seg d-only-flex" role="tablist" aria-label="账户安全操作">
              <button type="button" role="tab" aria-selected={secTab === 'username'} className={secTab === 'username' ? 'on' : ''} onClick={() => { setSecTab('username'); setError(''); setMessage(''); }}>修改名称</button>
              <button type="button" role="tab" aria-selected={secTab === 'password'} className={secTab === 'password' ? 'on' : ''} onClick={() => { setSecTab('password'); setError(''); setMessage(''); }}>修改密码</button>
            </div>
            <button type="button" className="m-only m-collapse-btn" aria-expanded={secOpen} onClick={() => setSecOpen(!secOpen)}>{secOpen ? '收起' : '修改名称 / 密码'}</button>
          </> : null}
        </div>
        {data?.initialPasswordPending ? <div className="notice info">当前仍使用初始化密码，修改成功后会自动移除初始化密码文件。</div> : null}
        {data?.user.role === 'admin' ? <div className="m-collapse-body">
          <div className="tabs m-only" style={{ marginBottom: 12, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }} role="tablist" aria-label="账户安全操作">
            <button type="button" role="tab" aria-selected={secTab === 'username'} className={secTab === 'username' ? 'on' : ''} onClick={() => { setSecTab('username'); setError(''); setMessage(''); }}>修改名称</button>
            <button type="button" role="tab" aria-selected={secTab === 'password'} className={secTab === 'password' ? 'on' : ''} onClick={() => { setSecTab('password'); setError(''); setMessage(''); }}>修改密码</button>
          </div>
          {secTab === 'username' ? (
            <form className="form-grid" style={{ marginTop: 12 }} onSubmit={saveUsername}>
              <div className="form-row">
                <div className="field">
                  <label htmlFor="new-username">新管理员名称（登录用户名）</label>
                  <input id="new-username" type="text" autoComplete="username" minLength={2} maxLength={32} required placeholder={data.user.username ? `当前：${data.user.username}` : '输入新名称'} value={newUsername} onChange={e => setNewUsername(e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="username-password">当前密码（验证身份）</label>
                  <input id="username-password" type="password" autoComplete="current-password" maxLength={200} required value={namePassword} onChange={e => setNamePassword(e.target.value)} />
                </div>
              </div>
              <p className="muted tiny">2–32 位，支持字母、数字、中文及 . _ @ -（不含空格）。修改后登录用户名同步变更。上次修改：{fmtTime(data.usernameChangedAt || null)}</p>
              <div><button className="btn" disabled={busy} type="submit">{busy ? '保存中…' : '更新名称'}</button></div>
            </form>
          ) : (
            <form className="form-grid" style={{ marginTop: 12 }} onSubmit={savePassword}>
              <div className="field"><label htmlFor="current-password">当前密码</label><input id="current-password" type="password" autoComplete="current-password" maxLength={200} required value={current} onChange={e => setCurrent(e.target.value)} /></div>
              <div className="form-row"><div className="field"><label htmlFor="new-password">新密码</label><input id="new-password" type="password" autoComplete="new-password" minLength={12} maxLength={200} required value={next} onChange={e => setNext(e.target.value)} /></div><div className="field"><label htmlFor="confirm-password">确认新密码</label><input id="confirm-password" type="password" autoComplete="new-password" minLength={12} maxLength={200} required value={confirm} onChange={e => setConfirm(e.target.value)} /></div></div>
              <p className="muted tiny">12–200 位，包含字母及数字或符号。上次修改：{fmtTime(data.passwordChangedAt)}</p>
              <div><button className="btn" disabled={busy} type="submit">{busy ? '保存中…' : '更新密码'}</button></div>
            </form>
          )}
        </div> : null}
      </section>
      <section className="panel settings-info"><div className="panel-head"><div><h2>运行信息</h2><p>代理逻辑由基座运行</p></div><span className={`badge ${data?.gateway.ok ? 'green' : ''}`}>{data?.gateway.ok ? '已连接' : '离线'}</span></div>
        <div className="settings-kv">{[['管理后台', data?.managerVersion], ['代理基座', data?.gateway.version], ['请求日志', `${data?.requestLogRetentionDays || 30} 天`], ['操作审计', `${data?.auditRetentionDays || 180} 天`], ['管理入口', '/admin/'], ['旧看板', '/dashboard → 301 /admin/']].map(([key, value]) => <div className="kv" key={key}><span>{key}</span><b>{value || '—'}</b></div>)}</div>
      </section>
    </div>
    <section id="proxies" className="settings-proxies" aria-label="代理设置">
      <div className="settings-section-head"><h2>代理设置</h2><button className="btn ghost small" type="button" onClick={() => void loadProxies()}><RefreshIcon size={14} />刷新代理</button></div>
      {proxyError ? <div className="notice bad" role="alert">{proxyError}</div> : null}
      {proxyMessage ? <div className="notice info" role="status">{proxyMessage}</div> : null}
      {!proxies && !proxyError ? <div className="skeleton proxy-loading" aria-label="正在读取代理" />
        : proxies ? <ProxyPanel snapshot={proxies} readOnly={me?.role !== 'admin'} onChanged={(text) => { setProxyMessage(text); void loadProxies(); }} /> : null}
    </section>
  </>;
}
