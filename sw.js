// Pas de cache : une messagerie a besoin du serveur, et on evite les vieilles versions.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));
self.addEventListener('fetch', () => {});

self.addEventListener('push', (e) => {
  const { title, body, gid } = e.data.json();
  e.waitUntil(self.registration.showNotification(title, {
    body, icon: 'icon.svg', tag: gid, renotify: true, vibrate: [200, 100, 200], data: { gid },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { gid } = e.notification.data;
  e.waitUntil(clients.matchAll({ type: 'window' }).then(async ([client]) => {
    if (!client) return clients.openWindow('/?g=' + gid);
    await client.focus();
    client.postMessage({ gid });
  }));
});
