const CACHE_NAME = 'quickdraw-studio-v17';
const NETWORK_TIMEOUT_MS = 2500;
const APP_SHELL = [
  '/',
  '/index.html',
  '/css/styles.css',
  '/js/app.js',
  '/js/question-format.js',
  '/js/store.js',
  '/js/excel-parser.js',
  '/js/qrcode.js',
  '/js/sound.js',
  '/js/sync-manager.js',
  '/js/firebase-adapter.js',
  '/manifest.json',
  '/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

async function matchFallbackCache(request) {
  const exact = await caches.match(request);
  if (exact) return exact;
  if (request.mode === 'navigate') {
    return caches.match('/index.html');
  }
  return undefined;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') {
    return;
  }

  event.respondWith((async () => {
    const cached = await matchFallbackCache(event.request);

    const networkPromise = fetch(event.request).then((res) => {
      if (res.ok && url.origin === self.location.origin) {
        const copy = res.clone();
        caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
      }
      if (res.status >= 500) {
        throw new Error(`Upstream ${res.status}`);
      }
      return res;
    });

    if (!cached) {
      return networkPromise;
    }

    // 讓網路背景更新同時喚醒休眠中的伺服器；若超過 2.5 秒或遇 5xx，立即由快取開啟頁面
    let timeoutId;
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(cached), NETWORK_TIMEOUT_MS);
    });

    try {
      return await Promise.race([
        networkPromise.catch(() => cached),
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timeoutId);
    }
  })());
});
