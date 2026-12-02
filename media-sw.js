'use strict';

// Register from the site's own directory. Each deployment path owns its cache.
const scope = new URL(self.registration.scope);
const mediaPath = new URL('media/', scope).pathname;
const cachePrefix = 'portfolio-media:' + encodeURIComponent(scope.href) + ':';
const cacheName = cachePrefix + 'posters-2';
const dateHeader = 'x-portfolio-stored-at';
const maxAge = 365 * 86400 * 1000;
const maxAsset = 512 * 1024;
const maxActive = 2 * 1024 * 1024;
let activeBytes = 0;
let lastSweep = 0;

function fresh(headers) {
  const stored = Number(headers.get(dateHeader));
  return stored > 0 && Date.now() >= stored && Date.now() - stored < maxAge;
}

async function expireEntries(cache) {
  if (Date.now()-lastSweep < 86400000) return;
  lastSweep = Date.now();
  for (const key of await cache.keys()) {
    const saved = await cache.match(key);
    if (saved && !fresh(saved.headers)) await cache.delete(key);
  }
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    try {
      for (const name of await caches.keys()) {
        if (name.startsWith(cachePrefix) && name !== cacheName) await caches.delete(name);
      }
      const cache = await caches.open(cacheName);
      await expireEntries(cache);
    } catch { /* Storage may be disabled. Ordinary HTTP remains available. */ }
  })());
});

function parseRange(text, size) {
  if (!text) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(text);
  if (!match || (!match[1] && !match[2])) return 'network';
  const left = Number(match[1]), right = Number(match[2]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return 'network';
  if (!match[1]) return right > 0 ? [Math.max(0,size-right),size-1] : 'unsatisfiable';
  if (match[2] && right < left) return 'network';
  if (left >= size) return 'unsatisfiable';
  return [left, match[2] ? Math.min(size-1,right) : size-1];
}

async function fromCache(request) {
  const cache = await caches.open(cacheName);
  const saved = await cache.match(request.url);
  if (!saved) return null;
  if (!fresh(saved.headers)) {
    await cache.delete(request.url);
    return null;
  }
  const headers = new Headers(saved.headers);
  headers.delete(dateHeader);
  const size = Number(headers.get('content-length'));
  const range = parseRange(request.headers.get('range'), size);
  if (range === 'network') return null;
  if (range === 'unsatisfiable') {
    headers.set('content-range','bytes */'+size);
    headers.set('content-length','0');
    return new Response(null,{status:416,headers});
  }
  if (!range) return new Response(saved.body,{status:200,headers});
  const [start,end] = range;
  const blob = await saved.blob();
  if (blob.size !== size) return null;
  headers.set('content-length',String(end-start+1));
  headers.set('content-range','bytes '+start+'-'+end+'/'+size);
  return new Response(blob.slice(start,end+1),{status:206,headers});
}

function fullLength(response, url) {
  if (response.redirected || response.url !== url || !response.body) return 0;
  const h = response.headers;
  if (h.has('content-encoding') || /no-store|private/i.test(h.get('cache-control') || '')) return 0;
  if (h.get('vary') && h.get('vary').toLowerCase() !== 'accept-encoding') return 0;
  const size = Number(h.get('content-length'));
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxAsset || activeBytes + size > maxActive) return 0;
  if (response.status === 200 && !h.has('content-range')) return size;
  return response.status === 206 && h.get('content-range') === 'bytes 0-'+(size-1)+'/'+size ? size : 0;
}

async function store(url, chunks, length, headers) {
  const h = new Headers(headers);
  h.delete('content-range');
  h.delete('vary');
  h.set('accept-ranges','bytes');
  h.set('content-length',String(length));
  h.set(dateHeader,String(Date.now()));
  const body = new Blob(chunks,{type:h.get('content-type') || ''});
  const cache = await caches.open(cacheName);
  await cache.put(url,new Response(body,{headers:h}));
  await expireEntries(cache);
}

function passThrough(response, request, length, finish) {
  const reader = response.body.getReader();
  let chunks = [], count = 0, done = false;
  activeBytes += length;
  function release() {
    if (done) return;
    done = true;
    chunks = [];
    activeBytes -= length;
    request.signal.removeEventListener('abort',abort);
    finish();
  }
  function abort() {
    void reader.cancel().catch(() => {});
    release();
  }
  request.signal.addEventListener('abort',abort,{once:true});
  if (request.signal.aborted) abort();
  // One reader, driven only by pulls from the actual HTTP consumer. Creating a
  // clone/tee or a second fetch here would allow an abandoned video to drain.
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          controller.close();
          if (!done && count === length) {
            void store(request.url,chunks,length,response.headers).catch(() => {}).finally(release);
          } else release();
          return;
        }
        count += part.value.byteLength;
        if (!done && count <= length) chunks.push(part.value);
        else release();
        controller.enqueue(part.value);
      } catch (error) { release(); controller.error(error); }
    },
    cancel(reason) { release(); return reader.cancel(reason).catch(() => {}); }
  }, {highWaterMark:0});
  return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
}

// MP4 requests intentionally fall through untouched to the browser's HTTP loader.
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(mediaPath) ||
      !/^[\w-]+\.jpg$/i.test(url.pathname.slice(mediaPath.length)) ||
      url.searchParams.size !== 1 || !url.searchParams.get('v') ||
      ['authorization','if-range','if-none-match','if-modified-since','if-match','if-unmodified-since']
        .some(name => request.headers.has(name)) || ['reload','no-store'].includes(request.cache)) return;
  let finish;
  event.waitUntil(new Promise(resolve => { finish=resolve; }));
  event.respondWith((async () => {
    let streaming=false;
    try {
      const cached=await fromCache(request).catch(() => null);
      if (cached) return cached;
      const network=await fetch(request);
      const length=fullLength(network,request.url);
      if (!length) return network;
      const response=passThrough(network,request,length,finish);
      streaming=true;
      return response;
    } finally { if (!streaming) finish(); }
  })());
});
