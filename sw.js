// Só avisos: não guarda páginas em cache.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => { let d = {}; try { d = e.data.json(); } catch (x) {}
  e.waitUntil(self.registration.showNotification(d.title || 'Escala da Liturgia', { body: d.body || '', icon: 'assets/icon-192.png', badge: 'assets/favicon-48.png', data: { hash: d.hash || '' } })); });
self.addEventListener('notificationclick', e => { e.notification.close(); const u = new URL('teste.html' + (e.notification.data.hash || ''), self.registration.scope).href; e.waitUntil(self.clients.openWindow(u)); });
