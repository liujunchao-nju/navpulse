/* NavPulse v2 Service Worker：应用壳与公开数据版本彻底分离，弱网快速回退，绝不缓存过期冒充实时 */
const BUILD_ID = '__APP_BUILD_ID__';
const CACHE_NAME = 'navpulse-app-' + BUILD_ID;
const CACHE_PREFIX = 'navpulse-app-';
const SHELL_URLS = ['./index.html', './', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', (event) => {
  // 不强制 skipWaiting，让页面在表单安全时机通知 SKIP_WAITING 或由新 SW 自然接管
  event.waitUntil(
    caches.open(CACHE_NAME).then((c) => Promise.all(SHELL_URLS.map((u) => c.add(u).catch(() => null))))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

async function fetchWithTimeout(request, timeoutMs, cacheMode = 'default') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: ctrl.signal, cache: cacheMode });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨域行情分片与 API 直连，不拦截
  if (url.pathname.indexOf('/api/') >= 0 || url.pathname.endsWith('/sw.js')) return;

  // 1. 带内容哈希的构建资产：缓存优先（文件名哈希变即内容变，天然永不陈旧）
  if (url.pathname.indexOf('/assets/') >= 0) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const resp = await fetch(req);
        if (resp && resp.ok) cache.put(req, resp.clone()).catch(() => {});
        return resp;
      })
    );
    return;
  }

  // 2. 页面导航：网络优先但 2.2 秒超时即回退已缓存应用壳（离线/弱网秒开，不白屏等待）
  if (req.mode === 'navigate' || req.headers.get('accept')?.includes('text/html')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const fresh = await fetchWithTimeout(req, 2200, 'default');
          if (fresh && fresh.ok) {
            cache.put('./index.html', fresh.clone()).catch(() => {});
            return fresh;
          }
          const cached = await cache.match('./index.html');
          return cached || fresh;
        } catch (e) {
          const cached = (await cache.match('./index.html')) || (await cache.match('./'));
          if (cached) return cached;
          return new Response('<!doctype html><meta charset="utf-8"><title>离线</title><body style="font-family:sans-serif;padding:32px">当前网络不可用且离线外壳尚未就绪，请联网后刷新一次即可离线使用。</body>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
      })()
    );
    return;
  }

  // 3. 公开静态数据（data/ 下快照与镜像分片）：网络优先允许 ETag 缓存，3.5s 超时回退缓存，绝不 no-store
  if (url.pathname.indexOf('/data/') >= 0) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        try {
          const fresh = await fetchWithTimeout(req, 3500, 'no-cache');
          if (fresh && fresh.ok) {
            cache.put(req, fresh.clone()).catch(() => {});
            return fresh;
          }
          const cached = await cache.match(req);
          return cached || fresh;
        } catch (e) {
          const cached = await cache.match(req);
          if (cached) return cached;
          throw e;
        }
      })()
    );
    return;
  }

  // 4. 其他静态资源（图标、manifest、CSS 等）：stale-while-revalidate
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req);
      const network = fetch(req).then((resp) => {
        if (resp && resp.ok) cache.put(req, resp.clone()).catch(() => {});
        return resp;
      }).catch(() => cached);
      return cached || network;
    })
  );
});

// Web Push：收到立即展示（Apple 官方要求，不可静默丢弃）
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) { payload = { body: event.data ? event.data.text() : '' }; }
  const title = payload.title || '份额观测台 · 净值更新提醒';
  const options = {
    body: payload.body || '你关注的产品有新的公开净值披露，点击查看昨日收益。',
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    tag: payload.tag || 'navpulse-nav-update',
    renotify: !!payload.tag,
    data: { url: payload.url || './' },
    vibrate: [80, 40, 80],
  };
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, options),
      self.navigator && 'setAppBadge' in self.navigator ? self.navigator.setAppBadge(1).catch(() => {}) : Promise.resolve(),
    ])
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const c of clients) {
        if ('focus' in c) { c.navigate(targetUrl).catch(() => {}); return c.focus(); }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
      return null;
    })
  );
});
