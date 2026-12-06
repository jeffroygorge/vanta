const CACHE_NAME = "vanta-v0.4";

self.addEventListener("fetch", event => {
  if (event.request.headers.has("range")) return;
  // ...existing handler
});
const PRECACHE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/mkv-engine.js",
  "/libav/index.js",
  "/libav/worker.js",
  "/libav/libav.wasm",
  "/libav/libav-jspi.wasm"
];
self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Cache-first for /libav/ WASM & worker assets (instant + offline)
  if (url.pathname.startsWith("/libav/")) {
    event.respondWith(
      caches.match(req).then(cached => cached || fetch(req).then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      }))
    );
    return;
  }

  // Network-first for index.html / mkv-engine.js, fallback to cache offline
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
