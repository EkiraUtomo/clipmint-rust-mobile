// Clipmint service worker: caches the app and its AI models after first use, so it opens offline.
const CACHE = 'clipmint-v13';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['./', './index.html', './app.js', './ui.js', './packs.js', './worker.js', './longaudio.js', './vendor/mp4box.min.js', './manifest.webmanifest']))); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || e.request.headers.has('range')) return;
  const appCode = /\.(html|js|webmanifest)$/.test(u.pathname) || u.pathname.endsWith('/');
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(e.request);
    // app code: network first (so updates arrive), cache as fallback; models/fonts: cache first
    if (appCode) { try { const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r; } catch { return hit || Response.error(); } }
    if (hit) return hit;
    const r = await fetch(e.request); if (r.ok) c.put(e.request, r.clone()); return r;
  }));
});
