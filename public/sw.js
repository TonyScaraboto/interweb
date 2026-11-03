self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', () => {});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = data.title || 'interweb';
  const from = data.from || '';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || 'Nova mensagem',
    tag: from || 'interweb',
    data: { from },
  }));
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
