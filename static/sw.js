/* Service Worker: アプリ本体だけをキャッシュ（API は常にネットワーク） */
const VERSION = 'c25-v1.0.0';
const SHELL = [
  '/',
  '/static/style.css',
  '/static/app.js',
  '/static/theme.js',
  '/static/icons/icon.svg',
  '/static/icons/icon-192.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // 認証情報を含む応答はキャッシュしない
  // stale-while-revalidate
  e.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const key = url.pathname === '/' ? '/' : e.request;
      const cached = await cache.match(key);
      const net = fetch(e.request).then((r) => {
        if (r.ok && r.type === 'basic') cache.put(key, r.clone());
        return r;
      }).catch(() => cached);
      return cached || net;
    }),
  );
});
