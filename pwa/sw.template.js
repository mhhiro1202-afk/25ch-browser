/* スタンドアロン PWA 版 Service Worker（build_pwa.py が生成） */
const VERSION = '__VERSION__';
const SHELL = __SHELL__;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('c25pwa-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // 公式 MCP など外部への通信は一切キャッシュしない
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const scope = new URL(self.registration.scope);
  const isIndex = e.request.mode === 'navigate' || url.pathname === scope.pathname;
  e.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const key = isIndex ? new URL('./', scope).href : e.request;
      const cached = await cache.match(key);
      const net = fetch(e.request).then((r) => {
        if (r.ok && r.type === 'basic' && !isIndex) cache.put(key, r.clone());
        return r;
      });
      if (isIndex) return net.catch(() => cached); // 画面はネットワーク優先（更新を即反映）
      return cached || net;
    }),
  );
});
