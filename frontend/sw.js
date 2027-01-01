/* NavPulse 安全版 Service Worker
 * 原则：金融净值与代码永远“联网优先（network-first）”，在线时绝不展示旧净值或旧代码；
 * 仅对不常变的 vendor 库和图标使用 cache-first；完全断网时才回退缓存外壳与最近快照，确保能打开自己的账本。
 */
const CACHE_VER = "navpulse-cache-v2027-01-01-05";
const CORE_SHELL = [
  "./", "./index.html", "./manifest.webmanifest",
  "./css/style.css", "./css/motion.css", "./css/overrides.css",
  "./js/app.js", "./js/api.js", "./js/domain.js", "./js/motion.js", "./js/sync_core.js",
  "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_VER).then((c) => c.addAll(CORE_SHELL).catch(() => undefined))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VER).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

async function networkFirst(request, timeoutMs) {
  const cache = await caches.open(CACHE_VER);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const fresh = await fetch(request, { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    if (fresh && fresh.ok) {
      cache.put(request, fresh.clone()).catch(() => {});
      return fresh;
    }
    const cached = await cache.match(request);
    return cached || fresh;
  } catch (err) {
    clearTimeout(timer);
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // 跨域请求与本地后端 /api/ 一律直连网络，绝不缓存拦截
  if (url.origin !== self.location.origin || url.pathname.indexOf("/api/") >= 0) return;

  // 导航页、应用 JS/CSS、公开数据 JSON：联网优先，离线才回退缓存
  if (req.mode === "navigate" || url.pathname.indexOf("/data/") >= 0 || /\.(js|css|webmanifest)$/.test(url.pathname) && url.pathname.indexOf("/vendor/") < 0) {
    event.respondWith(networkFirst(req, url.pathname.indexOf("/data/") >= 0 ? 9000 : 7000));
    return;
  }

  // 不常变的 vendor 与图标：缓存优先，后台补缓存
  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req).then((resp) => {
        if (resp && resp.ok) caches.open(CACHE_VER).then((c) => c.put(req, resp.clone()));
        return resp;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
