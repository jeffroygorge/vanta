const CACHE_NAME = "vanta-v0.4.13";

const PRECACHE_ASSETS = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/manifest.json",
  "/mkv-engine.js",
  "/mediabunny/mediabunny.min.mjs",
  "/libav/index.js",
  "/libav/worker.js",
  "/libav/libav.wasm",
  "/libav/libav-jspi.wasm"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE_ASSETS))
  );
});

self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function matchCached(req) {
  return caches.match(req).then(hit => hit || caches.match(req, { ignoreSearch: true }));
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Cache-first for /libav/ & /mediabunny/ static bundles (instant + offline)
  if (url.pathname.startsWith("/libav/") || url.pathname.startsWith("/mediabunny/")) {
    event.respondWith(
      matchCached(req).then(cached => cached || fetch(req).then(res => {
        if (res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      }))
    );
    return;
  }

  // Network-first for index.html / styles.css / app.js / mkv-engine.js, fallback to cache offline
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      })
      .catch(() => matchCached(req))
  );
});
