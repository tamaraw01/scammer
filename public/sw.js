const PREFIX = `scammer-offline-${self.registration.scope}:`;
const CACHE_NAME = PREFIX + '__REVISION__';
const ASSETS = __PRECACHE__;

self.addEventListener('install', (event) => {
  // Reject a partial deployment instead of mixing HTML and scripts from different builds.
  const requests = Object.entries(ASSETS).map(([path, integrity]) =>
    new Request(path, { cache: 'no-store', integrity }),
  );
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(requests)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== CACHE_NAME &&
      (key.startsWith(PREFIX) || /^scammer-offline-v\d+$/.test(key))
    ).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const scope = self.registration.scope;
  if (req.method !== 'GET' || !req.url.startsWith(scope)) return;
  const path = new URL(req.url).pathname.slice(new URL(scope).pathname.length) || 'index.html';
  if (!Object.hasOwn(ASSETS, path)) return;
  event.respondWith(caches.open(CACHE_NAME).then(async cache =>
    (await cache.match(path)) || fetch(req),
  ));
});
