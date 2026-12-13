/* AGY PWA service worker (v2: purge legacy caches & network-only so UI updates never stall) */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', () => {
  // Pass through directly to network; Next.js static chunks are already hashed & immutable.
});
