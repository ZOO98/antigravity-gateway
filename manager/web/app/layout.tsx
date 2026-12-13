import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Providers } from '@/components/providers';

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover'
};

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

export const metadata: Metadata = {
  title: 'antigravity-gateway · 管理后台',
  description: 'Antigravity Gateway 管理后台',
  manifest: `${basePath}/manifest.webmanifest`,
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: 'AGY', statusBarStyle: 'default' },
  icons: {
    icon: `${basePath}/favicon.svg`,
    apple: `${basePath}/icons/apple-touch-icon.png`
  }
};

const viewInitScript = `(function(){try{var m='';try{m=localStorage.getItem('agy-view-mode')||'';}catch(e){}var w=window.innerWidth||document.documentElement.clientWidth||1024;var sw=Math.min(window.screen.width||9999,window.screen.height||9999);var coarse=!!(window.matchMedia&&(window.matchMedia('(pointer: coarse)').matches||window.matchMedia('(any-pointer: coarse)').matches));var fine=!!(window.matchMedia&&window.matchMedia('(pointer: fine)').matches);var ua=/Android|iPhone|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent||'');var autoMob=w<=768||ua||(coarse&&!fine&&(sw<=600||w<=1080));var v=m==='mobile'?'mobile':m==='desktop'?'desktop':(autoMob?'mobile':'desktop');document.documentElement.dataset.view=v;if(v==='mobile'&&w>768){document.documentElement.dataset.desktopSite='1';}else{delete document.documentElement.dataset.desktopSite;}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: viewInitScript }} />
      </head>
      <body>
        <Providers>{children}</Providers>
        <script src={`${basePath}/pwa-register.js`} defer />
      </body>
    </html>
  );
}
