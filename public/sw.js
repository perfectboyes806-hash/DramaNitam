const CACHE_NAME = 'dramanitam-shell-v158';
const META_CACHE = 'dramanitam-meta-v1';
const ADMIN_FLAG_URL = '/__dn_admin_mode__';
const IS_DEV_HOST = /^(localhost|127\.0\.0\.1)$/i.test(self.location.hostname) || self.location.hostname.startsWith('ais-dev-');
const STATIC_ASSETS = new Set([
  '/ad-frame.html',
  '/manifest.json',
  '/manifest.webmanifest',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
  '/icon.svg'
]);
const SHELL_ASSETS = IS_DEV_HOST ? [...STATIC_ASSETS] : ['/', ...STATIC_ASSETS];

function urlBase64ToUint8ArraySw(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function getSafePushPoster(payload) {
  const raw = typeof payload?.image === 'string' && payload.image.trim()
    ? payload.image.trim()
    : (typeof payload?.icon === 'string' && payload.icon.trim() ? payload.icon.trim() : '');
  if (!raw.startsWith('https://')) return null;
  if (raw.includes('dramanitam.app/icon.svg')) return null;
  return raw;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
  // First install or dev preview activates immediately; production updates wait for user approval
  if (!self.registration.active || IS_DEV_HOST) {
    self.skipWaiting();
  }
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
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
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
      let payload = {};
      try {
        payload = event.data ? event.data.json() : {};
      } catch {
        const rawText = event.data ? event.data.text() : '';
        payload = { title: 'DramaNitam', body: rawText || 'New drama or episode posted!' };
      }

      const title = String(payload.title || 'DramaNitam').slice(0, 120);
      const body = String(payload.body || 'New drama or episode posted!').slice(0, 240);
      const targetUrl = typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : '/';
      const posterThumb = getSafePushPoster(payload);
      const notifOptions = {
        body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: payload.tag || payload.id || `dramanitam-release-${Date.now()}`,
        renotify: true,
        timestamp: Number(payload.createdAt) || Date.now(),
        vibrate: [200, 100, 200],
        actions: [{ action: 'open', title: 'Watch Now' }],
        data: {
          url: targetUrl,
          dramaId: payload.dramaId || null,
          episodeId: payload.episodeId || null
        }
      };

      if (posterThumb) {
        try {
          await self.registration.showNotification(title, {
            ...notifOptions,
            image: posterThumb
          });
          return;
        } catch {
          // Retry below without remote image so the alert always displays
        }
      }

      await self.registration.showNotification(title, notifOptions);
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let nextSub = event.newSubscription || null;
        if (!nextSub) {
          const keyRes = await fetch('/api/notifications/vapid-public-key', { cache: 'no-store' });
          if (!keyRes.ok) return;
          const keyJson = await keyRes.json().catch(() => ({}));
          const publicKey = String(keyJson?.publicKey || '').trim();
          if (!publicKey) return;
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8ArraySw(publicKey)
          });
        }
        const subJson = typeof nextSub.toJSON === 'function' ? nextSub.toJSON() : JSON.parse(JSON.stringify(nextSub));
        await fetch('/api/notifications/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            subscription: subJson,
            isStandalone: false
          })
        });
      } catch {
        // Ignore transient renewal errors; app will re-sync on next open
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification?.data || {};
  const targetUrl = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';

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
    url.pathname.startsWith('/s/') ||
    url.pathname.startsWith('/share/') ||
    url.pathname.startsWith('/.well-known/') ||
    url.pathname === '/app-ads.txt' ||
    url.pathname.toLowerCase().endsWith('.apk') ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/node_modules/') ||
    url.pathname.startsWith('/src/') ||
    url.searchParams.has('html-proxy') ||
    url.searchParams.has('import') ||
    url.searchParams.has('t') ||
    url.searchParams.has('v')
  ) {
    return;
  }

  if (STATIC_ASSETS.has(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(url.pathname).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res.ok) {
              cache.put(url.pathname, res.clone()).catch(() => {});
            }
            return res;
          });
        })
      )
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res.ok) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          });
        })
      )
    );
    return;
  }

  if (req.mode === 'navigate' && (url.pathname === '/' || url.pathname === '/index.html')) {
    event.respondWith(
      (async () => {
        if (IS_DEV_HOST) {
          try {
            return await fetch(req);
          } catch {
            const cached = await caches.match('/');
            if (cached) return cached;
            return new Response('Offline — please reconnect to load DramaNitam.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
          }
        }
        try {
          const cache = await caches.open(CACHE_NAME);
          const cached = await cache.match('/');
          if (cached) {
            return cached;
          }
          const res = await fetch(req);
          if (res.ok) {
            const copy = res.clone();
            cache.put('/', copy).catch(() => {});
          }
          return res;
        } catch {
          const cached = await caches.match('/');
          if (cached) return cached;
          return new Response('Offline — please reconnect to load DramaNitam.', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
        }
      })()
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
      .catch(() => caches.match(req).then((cached) => cached || Response.error()))
  );
});
