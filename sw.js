/* Sinopia Offline Studio Service Worker
   - Pre-caches only the lightweight app shell (zero model/wasm downloads on initial load).
   - Caches /models/ and /vendor/ on first use (cache-first) for offline studio sessions. */
const CACHE_SHELL = 'sinopia-shell-v2';
const CACHE_MODELS = 'sinopia-models-v1';

const SHELL_URLS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css?v=p3g2',
  './css/decor.css?v=norot1',
  './css/proportions.css?v=p3g2',
  './css/tips.css',
  './js/brand.js',
  './js/i18n.js?v=p3g2',
  './js/prop-i18n.js?v=p3g2',
  './js/layer.js',
  './js/pane.js',
  './js/gestures.js',
  './js/loaders.js',
  './js/camera.js',
  './js/storage.js',
  './js/shelf.js',
  './js/export.js?v=prop2',
  './js/align.js?v=p3g1',
  './js/align-regions.js?v=norot1',
  './js/subjects.js?v=p3g1',
  './js/landmarks.js?v=prop1',
  './js/landmarks-body.js?v=p3g1',
  './js/prop-ink.js?v=p3g2',
  './js/proportions.js?v=p3g2',
  './js/proportions-body.js?v=p3g1',
  './js/proportions-hands.js?v=p3ui1',
  './js/proportions-mode.js?v=p3ui1',
  './js/outline.js?v=p3g2',
  './js/compare.js?v=subjects1',
  './js/sound.js?v=fixes1',
  './js/prop-marks-p3.js?v=p3ui1',
  './js/prop-ui.js?v=p3g2',
  './js/app.js?v=p3g2',
  './js/tips.js',
  './icons/apple-touch-icon.png',
  './icons/favicon.svg',
  './icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_SHELL)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith('sinopia-shell-') && k !== CACHE_SHELL)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Lazy models & MediaPipe wasm: cache-first once downloaded on first use
  if (url.pathname.includes('/models/') || url.pathname.includes('/vendor/')) {
    event.respondWith(
      caches.open(CACHE_MODELS).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      })
    );
    return;
  }

  // App shell: network-first with offline cache fallback
  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(CACHE_SHELL).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: false }).then((r) => r || caches.match('./index.html')))
  );
});
