'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/lib/auth';
import { BASE_PATH } from '@/lib/base-path';
import { Dock } from './dock';
import { LogOutIcon } from './icons';

function detectPhoneDevice(rawW: number) {
  if (typeof window === 'undefined') return false;
  const sw = Math.min(window.screen.width || 9999, window.screen.height || 9999);
  const coarse = Boolean(window.matchMedia && (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(any-pointer: coarse)').matches));
  const fine = Boolean(window.matchMedia && window.matchMedia('(pointer: fine)').matches);
  const ua = /Android|iPhone|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent || '');
  return ua || (coarse && !fine && (sw <= 600 || rawW <= 1080));
}

export function Shell({ children }: { children: React.ReactNode }) {
  const { me, logout } = useAuth();
  const [view, setView] = useState<'mobile' | 'desktop'>('desktop');

  const syncView = useCallback(() => {
    const el = document.documentElement;
    if (el.style.zoom) el.style.zoom = '';
    const rawW = window.innerWidth || el.clientWidth || 1024;
    const isPhone = detectPhoneDevice(rawW);
    const autoMob = rawW <= 768 || isPhone;
    let mode = '';
    try { mode = localStorage.getItem('agy-view-mode') || ''; } catch { /* ignore */ }
    const next: 'mobile' | 'desktop' = mode === 'mobile' ? 'mobile' : mode === 'desktop' ? 'desktop' : (autoMob ? 'mobile' : 'desktop');
    el.dataset.view = next;
    if (next === 'mobile' && rawW > 768 && isPhone) {
      const sw = Math.min(window.screen.width || 9999, window.screen.height || 9999);
      const targetW = sw >= 320 && sw <= 480 ? sw : 390;
      const z = Math.min(2.65, Math.max(1.35, Math.round((rawW / targetW) * 1000) / 1000));
      el.style.zoom = String(z);
      el.dataset.desktopSite = '1';
    } else {
      el.style.zoom = '';
      delete el.dataset.desktopSite;
    }
    setView(next);
  }, []);

  useEffect(() => {
    syncView();
    window.addEventListener('resize', syncView);
    window.addEventListener('orientationchange', syncView);
    return () => {
      window.removeEventListener('resize', syncView);
      window.removeEventListener('orientationchange', syncView);
    };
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
        {children}
      </div>
      <Dock />
    </>
  );
}
