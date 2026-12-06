// Service worker: app shell cached for offline use; API calls (cross-origin) are never touched.
// Bump VERSION whenever shell files change so clients pick up the new cache.
const VERSION = 'v8';
const CACHE = `stamp-scanner-${VERSION}`;
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/main.js', 'js/util.js', 'js/view.js', 'js/crop.js', 'js/sharp.js', 'js/camera.js', 'js/resolution.js', 'js/capture.js', 'js/phash.js', 'js/db.js', 'js/memory.js', 'js/llm.js', 'js/batch.js', 'js/limiter.js',
  'js/settings.js', 'js/tracker.js', 'js/detector.js', 'js/detector-worker.js', 'js/overlay.js', 'js/inventory.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
];
const HEAVY = ['vendor/opencv.js']; // ~10 MB: cached too, but a failure must not break installation

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    await Promise.all(HEAVY.map((u) => cache.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('stamp-scanner-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return; // network-only for APIs & everything external
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit; // cache-first
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
      throw err;
    }
  })());
});
