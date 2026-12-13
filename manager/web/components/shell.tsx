'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/lib/auth';
import { BASE_PATH } from '@/lib/base-path';
import { Dock } from './dock';
import { LogOutIcon } from './icons';

function detectAutoMobile() {
  if (typeof window === 'undefined') return false;
  const w = window.innerWidth || document.documentElement.clientWidth || 1024;
  const sw = Math.min(window.screen.width || 9999, window.screen.height || 9999);
  const coarse = Boolean(window.matchMedia && (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(any-pointer: coarse)').matches));
  const fine = Boolean(window.matchMedia && window.matchMedia('(pointer: fine)').matches);
  const ua = /Android|iPhone|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent || '');
  return w <= 768 || ua || (coarse && !fine && (sw <= 600 || w <= 1080));
}

export function Shell({ children }: { children: React.ReactNode }) {
  const { me, logout } = useAuth();
  const [view, setView] = useState<'mobile' | 'desktop'>('desktop');
  const [desktopSiteWarn, setDesktopSiteWarn] = useState<number>(0);

  const syncView = useCallback(() => {
    let mode = '';
    try { mode = localStorage.getItem('agy-view-mode') || ''; } catch { /* ignore */ }
    const next: 'mobile' | 'desktop' = mode === 'mobile' ? 'mobile' : mode === 'desktop' ? 'desktop' : (detectAutoMobile() ? 'mobile' : 'desktop');
    document.documentElement.dataset.view = next;
    const w = window.innerWidth || document.documentElement.clientWidth || 0;
    const warned = next === 'mobile' && w > 768;
    if (warned) document.documentElement.dataset.desktopSite = '1';
    else delete document.documentElement.dataset.desktopSite;
    setView(next);
    setDesktopSiteWarn(warned ? w : 0);
  }, []);

  useEffect(() => {
    syncView();
    window.addEventListener('resize', syncView);
    return () => window.removeEventListener('resize', syncView);
  }, [syncView]);

  function toggleView() {
    const next: 'mobile' | 'desktop' = view === 'mobile' ? 'desktop' : 'mobile';
    try { localStorage.setItem('agy-view-mode', next); } catch { /* ignore */ }
    syncView();
  }

  async function handleLogout() {
    await logout();
    window.location.replace(`${BASE_PATH}/login/`);
  }

  return (
    <>
      <div className="wrap">
        <header className="app-header">
          <a className="app-title" href={`${BASE_PATH}/dashboard/`}>antigravity-gateway</a>
          <div className="user-menu">
            <span>{me?.username || ''}</span>
            {me?.role ? <span className="badge">{me.role === 'admin' ? '管理员' : '只读'}</span> : null}
            <button
              className="btn ghost"
              type="button"
              onClick={toggleView}
              title={view === 'mobile' ? '切换为电脑版布局' : '切换为手机版布局'}
            >
              {view === 'mobile' ? '电脑版' : '手机版'}
            </button>
            <button className="btn ghost" type="button" onClick={handleLogout}>
              <LogOutIcon size={14} />退出
            </button>
          </div>
        </header>
        {desktopSiteWarn ? (
          <div className="notice warn" style={{ marginBottom: 10, justifyContent: 'space-between', alignItems: 'center' }}>
            <span>已自动切换手机布局（当前视口 {desktopSiteWarn}px，可能开启了浏览器「桌面版网站」，建议在菜单取消勾选以恢复正常字体比例）</span>
            <button className="act-btn" type="button" onClick={() => setDesktopSiteWarn(0)}>知道了</button>
          </div>
        ) : null}
        {children}
      </div>
      <Dock />
    </>
  );
}
