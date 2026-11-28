// Minimal service worker: makes the app installable and lets it show notifications.
// It caches nothing, so every start loads the current version.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
    e.notification.close();
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
        const open = list.find(c => 'focus' in c);
        return open ? open.focus() : self.clients.openWindow('/');
    }));
});
