const site = new URL(self.registration.scope);
const mediaPath = new URL('media/', site).pathname;
const prefix = 'portfolio-media:' + encodeURIComponent(site.href) + ':';
const cacheName = prefix + 'posters-v3';
const year = 365 * 24 * 60 * 60 * 1000;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.clients.claim();
  for (const name of await caches.keys()) {
    if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
  }
})()));

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || req.headers.has('range') || url.origin !== site.origin ||
      !url.pathname.startsWith(mediaPath) || !/^[\w-]+\.jpg$/.test(url.pathname.slice(mediaPath.length)) ||
      url.searchParams.size !== 1 || !url.searchParams.get('v') || req.cache === 'no-store') return;
  const bucket = caches.open(cacheName).catch(() => null);
  const lookup = bucket.then(async cache => {
    if (!cache || req.cache === 'reload') return null;
    const hit = await cache.match(req);
    if (!hit) return null;
    const stamp = Date.parse(hit.headers.get('date') || '');
    if (stamp > 0 && Date.now() - stamp < year) return hit;
    await cache.delete(req);
    return null;
  }).catch(() => null);
  const delivery = lookup.then(hit => hit || fetch(req));
  event.waitUntil(Promise.all([lookup, bucket, delivery]).then(([hit, cache, response]) => {
    const bytes = Number(response.headers.get('content-length'));
    if (!hit && cache && response.status === 200 && bytes > 0 && bytes <= 512 * 1024 &&
        !/private|no-store/i.test(response.headers.get('cache-control') || '')) {
      return cache.put(req, response.clone());
    }
  }).catch(() => {}));
  event.respondWith(delivery);
});
