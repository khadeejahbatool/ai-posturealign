/**
 * service-worker.js — makes the app fully offline.
 * Precaches every file (HTML, CSS, JS, vendored MediaPipe bundle + WASM, jsPDF, idb,
 * pose model). Cache-first; versioned cache name; new versions wait until the user
 * taps "reload" (SKIP_WAITING message). No request ever leaves the device except
 * same-origin fetches of the app's own files.
 */
const VERSION = 'v2.5.3';
const CACHE = `alignai-${VERSION}`;
const OPTIONAL_CACHE = 'alignai-optional'; // heavy model, cached on first use

const PRECACHE = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'tests.html',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
  'icons/logo.svg',
  'vendor/fonts/plus-jakarta-sans-latin-wght-normal.woff2',
  'icons/hero.svg',
  'js/app.js',
  'js/camera.js',
  'js/pose.js',
  'js/markers.js',
  'js/geometry.js',
  'js/stats.js',
  'js/validation.js',
  'js/patients.js',
  'js/backup.js',
  'js/viewer.js',
  'js/storage.js',
  'js/export.js',
  'js/tests.js',
  'vendor/vision_bundle.mjs',
  'vendor/wasm/vision_wasm_internal.js',
  'vendor/wasm/vision_wasm_internal.wasm.gz',
  'vendor/jspdf.umd.min.js',
  'vendor/idb.umd.js',
  'models/pose_landmarker_full.task',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache: 'reload' bypasses the HTTP cache so a new version gets fresh files
    // Heavy files that never change between app versions (AI model, MediaPipe, fonts, libraries) are
    // copied from the previous version's cache instead of downloaded again → small, reliable updates.
    const STATIC = /^(vendor|models)\//;
    const old = (await caches.keys()).filter(k => k.startsWith('alignai-') && k !== CACHE && k !== OPTIONAL_CACHE);
    await Promise.all(PRECACHE.map(async (url) => {
      if (STATIC.test(url)) {
        for (const k of old) {
          const hit = await (await caches.open(k)).match(url);
          if (hit) { await cache.put(url, hit); return; }
        }
      }
      const res = await fetch(new Request(url, { cache: 'reload' }));
      if (!res.ok) throw new Error(`Precache failed for ${url}: ${res.status}`);
      await cache.put(url, res);
    }));
    // first install activates immediately; updates wait for the user's "reload"
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('alignai-') && k !== CACHE && k !== OPTIONAL_CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'STATUS') {
    event.waitUntil((async () => {
      const cache = await caches.open(CACHE);
      const missing = [];
      for (const url of PRECACHE) if (!(await cache.match(url))) missing.push(url);
      const port = event.ports && event.ports[0];
      const msg = { version: VERSION, total: PRECACHE.length, cached: PRECACHE.length - missing.length, missing };
      if (port) port.postMessage(msg); else if (event.source) event.source.postMessage(msg);
    })());
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // the app never calls other origins
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // navigation → the cached page itself (index.html, tests.html), else the app shell
    if (req.mode === 'navigate') {
      return (await cache.match(req, { ignoreSearch: true })) || (await cache.match('index.html')) || fetch(req);
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    const opt = await caches.open(OPTIONAL_CACHE);
    const ohit = await opt.match(req, { ignoreSearch: true });
    if (ohit) return ohit;
    try {
      const res = await fetch(req);
      // optional large assets (heavy model) are cached the first time they are used
      if (res.ok && url.pathname.endsWith('.task')) await opt.put(req, res.clone());
      return res;
    } catch {
      return new Response('Offline and not cached', { status: 503, statusText: 'Offline' });
    }
  })());
});
