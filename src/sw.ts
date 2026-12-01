import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from 'workbox-precaching';
import { clientsClaim } from 'workbox-core';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';

interface SWNotificationData {
  id?: string;
  url?: string;
  patientId?: string | null;
  targetTab?: string | null;
  category?: string;
  severity?: string;
}

interface SWGlobal {
  __WB_MANIFEST: Array<{ url: string; revision: string | null } | string>;
  skipWaiting: () => Promise<void>;
  registration: ServiceWorkerRegistration;
  clients: {
    matchAll: (options?: { type?: string; includeUncontrolled?: boolean }) => Promise<Array<{
      url: string;
      focus?: () => Promise<unknown>;
      postMessage?: (message: unknown) => void;
    }>>;
    openWindow: (url: string) => Promise<unknown>;
  };
  addEventListener: (type: string, listener: (event: any) => void) => void;
}

const sw = self as unknown as SWGlobal;

sw.skipWaiting();
clientsClaim();

precacheAndRoute((self as unknown as SWGlobal).__WB_MANIFEST);
cleanupOutdatedCaches();

registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [/^\/api\//, /^\/uploads\//],
  })
);

registerRoute(
  /^https:\/\/fonts\.googleapis\.com\/.*/i,
  new CacheFirst({
    cacheName: 'google-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  }),
  'GET'
);

registerRoute(
  /^https:\/\/fonts\.gstatic\.com\/.*/i,
  new CacheFirst({
    cacheName: 'gstatic-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  }),
  'GET'
);

sw.addEventListener('push', (event: any) => {
  let payload: {
    id?: string;
    title?: string;
    body?: string;
    category?: string;
    severity?: string;
    patientId?: string | null;
    targetTab?: string | null;
    url?: string;
    tag?: string;
  } = {};

  try {
    if (event.data) {
      payload = event.data.json();
    }
  } catch {
    payload = {
      title: 'Convee CarePulse Alert',
      body: event.data ? event.data.text() : 'Sila semak amaran klinikal terkini.',
    };
  }

  const title = payload.title || 'Convee CarePulse';
  const severity = payload.severity || 'warning';
  const isCritical = severity === 'critical';

  const options: NotificationOptions & { vibrate?: number[]; renotify?: boolean } = {
    body: payload.body || 'Terdapat notifikasi klinikal baharu.',
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.tag || `carepulse-${payload.id || Date.now()}`,
    renotify: true,
    requireInteraction: isCritical,
    vibrate: isCritical ? [250, 120, 250, 120, 250] : [150, 80, 150],
    data: {
      id: payload.id,
      url: payload.url || '/',
      patientId: payload.patientId || null,
      targetTab: payload.targetTab || null,
      category: payload.category,
      severity,
    } satisfies SWNotificationData,
  };

  event.waitUntil(sw.registration.showNotification(title, options));
});

sw.addEventListener('notificationclick', (event: any) => {
  event.notification?.close();
  const data: SWNotificationData = event.notification?.data || {};
  const targetUrl = data.url || '/';

  event.waitUntil(
    (async () => {
      const clientList = await sw.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of clientList) {
        if (client.focus) {
          await client.focus();
          client.postMessage?.({
            type: 'NOTIFICATION_CLICK',
            data,
          });
          return;
        }
      }

      if (sw.clients.openWindow) {
        await sw.clients.openWindow(targetUrl);
      }
    })()
  );
});
