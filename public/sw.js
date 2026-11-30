// Service worker: makes the app installable and shows push notifications for parent phones.
// It caches nothing, so every start loads the current version.
const TEXT = {
    en: {
        noise: ['Sound from the baby station', 'Your child may be awake.'],
        cry: ['Your baby is crying', 'The baby station hears crying. Open the babyphone to listen.'],
        call: ['Your child is calling', 'Someone pressed the heart on the baby station.'],
        lost: ['Baby station offline', 'The baby station has not been connected for a while. Check the device.'],
        back: ['Baby station back online', 'The connection is back.'],
    },
    de: {
        noise: ['Geräusche von der Babystation', 'Dein Kind ist vielleicht wach.'],
        cry: ['Dein Baby weint', 'Die Babystation hört Weinen. Öffne das Babyphone, um zuzuhören.'],
        call: ['Dein Kind ruft', 'Jemand hat das Herz auf der Babystation gedrückt.'],
        lost: ['Babystation offline', 'Die Babystation ist seit einer Weile nicht verbunden. Bitte das Gerät prüfen.'],
        back: ['Babystation wieder online', 'Die Verbindung ist wieder da.'],
    },
};
const URGENT = new Set(['lost', 'call', 'cry']);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
    let msg = {};
    try { msg = e.data?.json() || {}; } catch { /* not ours */ }
    const kind = TEXT.en[msg.k] ? msg.k : 'noise';
    const [title, body] = TEXT[(self.navigator.language || '').startsWith('de') ? 'de' : 'en'][kind];
    e.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        // An open parent page alarms by itself. Browsers still expect a notification for every
        // push, so show it silently and take it away again.
        const visible = windows.some(w => w.visibilityState === 'visible');
        const tag = `bp-${kind}`;
        await self.registration.showNotification(title, {
            body, tag, renotify: !visible, silent: visible,
            requireInteraction: URGENT.has(kind) && !visible,
            vibrate: visible ? undefined : URGENT.has(kind) ? [400, 200, 400, 200, 400] : [200, 100, 200],
            icon: '/icon-192.png', badge: '/icon-192.png',
            data: { kind, t: msg.t },
        });
        if (visible) (await self.registration.getNotifications({ tag })).forEach(n => n.close());
        if (kind === 'back') (await self.registration.getNotifications({ tag: 'bp-lost' })).forEach(n => n.close());
    })());
});

self.addEventListener('notificationclick', e => {
    e.notification.close();
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
        const open = list.find(c => 'focus' in c);
        return open ? open.focus() : self.clients.openWindow('/');
    }));
});
