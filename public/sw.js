self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', () => {});

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let data = {};
    try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.some((client) => client.visibilityState === 'visible')) return;
    const from = data.from || '';
    await self.registration.showNotification(data.title || 'interweb', {
      body: data.body || 'Nova mensagem',
      tag: from || 'interweb',
      icon: '/icon-192.png',
      data: { from },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const from = event.notification.data && event.notification.data.from;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = windows.find((client) => client.url.startsWith(self.location.origin));
    if (page) {
      await page.focus();
      page.postMessage({ type: 'notification-open', from });
      return;
    }
    const next = new URL('/', self.location.origin);
    if (from) next.searchParams.set('aviso', from);
    await self.clients.openWindow(next.href);
  })());
});
