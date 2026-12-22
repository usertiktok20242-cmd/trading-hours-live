/* Service Worker for Trading Hours Live — Web Push Notifications */
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Trading Hours Live · Setup Baru',
    body: 'Setup CSC Trading Hours baru dikesan. Tekan untuk buka carta.',
    url: '/',
    tag: 'th-setup',
    instrument: 'XAU_USD',
    riskTier: 'low',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const options = {
    body: payload.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.tag || 'th-setup',
    renotify: true,
    vibrate: [180, 90, 180],
    data: {
      url: payload.url || '/',
      instrument: payload.instrument,
      riskTier: payload.riskTier,
    },
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            return client.focus().then(() => {
              if ('postMessage' in client) {
                client.postMessage({
                  type: 'NOTIFICATION_CLICK',
                  data: event.notification.data,
                });
              }
            });
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});
