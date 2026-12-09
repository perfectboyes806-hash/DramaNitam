const CACHE_NAME = 'dramanitam-shell-v65';
const META_CACHE = 'dramanitam-meta-v1';
const ADMIN_FLAG_URL = '/__dn_admin_mode__';
const STATIC_ASSETS = new Set([
  '/ad-frame.html',
  '/manifest.webmanifest',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png'
]);
const SHELL_ASSETS = ['/', ...STATIC_ASSETS];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== META_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SET_ADMIN_MODE') {
    const flagVal = data.isAdmin ? '1' : '0';
    event.waitUntil(
      caches
        .open(META_CACHE)
        .then((cache) => cache.put(ADMIN_FLAG_URL, new Response(flagVal)))
        .catch(() => {})
    );
  }
});

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const metaCache = await caches.open(META_CACHE);
        const flagRes = await metaCache.match(ADMIN_FLAG_URL);
        if (flagRes) {
          const flagText = await flagRes.text();
          if (flagText === '1') {
            return;
          }
        }
      } catch {
        // Ignore meta cache lookup issues
      }

      let payload = {};
      try {
        payload = event.data ? event.data.json() : {};
      } catch {
        const rawText = event.data ? event.data.text() : '';
        payload = { title: 'DramaNitam', body: rawText || 'New update on DramaNitam' };
      }

      const title = payload.title || 'DramaNitam';
      const body = payload.body || 'New drama or episode posted!';
      const targetUrl = payload.url || '/';

      await self.registration.showNotification(title, {
        body,
        icon: payload.icon || '/pwa-192x192.png',
        badge: payload.badge || '/pwa-192x192.png',
        image: payload.image || undefined,
        tag: payload.tag || payload.id || 'dramanitam-release',
        renotify: true,
        vibrate: [120, 60, 120],
        data: {
          url: targetUrl,
          dramaId: payload.dramaId || null,
          episodeId: payload.episodeId || null
        }
      });
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  const targetUrl = data.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus().catch(() => {});
          if (data.dramaId) {
            client.postMessage({
              type: 'OPEN_NOTIFICATION_TARGET',
              dramaId: data.dramaId,
              episodeId: data.episodeId || null
            });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/node_modules/') ||
    url.searchParams.has('html-proxy')
  ) {
    return;
  }

  if (STATIC_ASSETS.has(url.pathname)) {
    event.respondWith(
      caches.match(url.pathname).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(url.pathname, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && !url.search) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
