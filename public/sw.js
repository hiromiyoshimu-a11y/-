const CACHE_NAME = 'ep-papers-pwa-v120';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // POST等の非GETリクエストは素通し（同期送信や外部APIを横取りしない）
  if (req.method !== 'GET') return;

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return;
  }

  // http/https 以外およびクロスオリジン（keyvalue.immanuel.co / ntfy.sh / raw.githubusercontent.com 等）は
  // Service Worker で横取り・キャッシュせず素通しする（Firefoxのundefined ResponseエラーとKV古いキャッシュを防止）
  if ((reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') || reqUrl.origin !== self.location.origin) {
    return;
  }

  // 同一オリジンGETのみネットワーク優先のキャッシュ戦略（必ず Response を返す）
  event.respondWith(
    fetch(req)
      .then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const resClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(req, resClone).catch(() => {});
          }).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        return new Response('Offline', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      })
  );
});
