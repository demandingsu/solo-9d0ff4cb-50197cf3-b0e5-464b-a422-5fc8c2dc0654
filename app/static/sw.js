// Service Worker：缓存应用外壳，施工页断网仍可打开、登记。
// API 请求一律走网络（不缓存），离线时由页面队列接管。
const CACHE = "mosaic-shell-v1";
const SHELL = [
  "/",
  "/worker",
  "/designer",
  "/review",
  "/static/style.css",
  "/static/js/common.js",
  "/static/js/worker.js",
  "/static/js/designer.js",
  "/static/js/review.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;                 // POST 不拦截
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;     // API：网络优先，失败交给页面队列

  // 页面外壳：缓存优先，然后后台更新（stale-while-revalidate）
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
