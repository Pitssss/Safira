// Safira Service Worker — Network-First for App Shell, Auto-Upgrades Stale Tabs
const CACHE_NAME = 'safira-vault-v10';
const STATIC_ASSETS = [
  './manifest.json',
  './icon-192.png?v=2',
  './icon-512.png?v=2',
  './favicon.ico?v=2'
];

function safeCachePut(request, response) {
  if (!response || response.status !== 200 || response.type !== 'basic') {
    return;
  }
  const vary = (response.headers && response.headers.get('Vary')) || '';
  if (vary.includes('*')) {
    return;
  }
  let clone;
  try {
    clone = response.clone();
  } catch {
    return;
  }
  caches.open(CACHE_NAME)
    .then((cache) => cache.put(request, clone))
    .catch(() => {});
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const oldKeys = keys.filter((key) => key !== CACHE_NAME);
      const hadLegacyV1 = oldKeys.includes('safira-vault-v1');
      await Promise.all(oldKeys.map((key) => caches.delete(key)));
      await self.clients.claim();
      if (hadLegacyV1) {
        const windowClients = await self.clients.matchAll({ type: 'window' });
        for (const client of windowClients) {
          try {
            await client.navigate(client.url);
          } catch {}
        }
      }
    })()
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith('http')) {
    return;
  }
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) {
    return;
  }
  if (reqUrl.pathname.startsWith('/api/') || reqUrl.pathname === '/health') {
    return;
  }

  const isAppCode =
    event.request.mode === 'navigate' ||
    reqUrl.pathname === '/' ||
    reqUrl.pathname.startsWith('/assets/') ||
    reqUrl.pathname.endsWith('.html') ||
    reqUrl.pathname.endsWith('.js') ||
    reqUrl.pathname.endsWith('.css');

  if (isAppCode) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
        .then((response) => {
          safeCachePut(event.request, response);
          return response;
        })
        .catch(() =>
          caches.match(event.request).then((res) => res || caches.match('./index.html'))
        )
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkFetch = fetch(event.request)
        .then((response) => {
          safeCachePut(event.request, response);
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});
