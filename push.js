// Push notifications for parent phones whose page is in the background or closed.
//
// Two sources:
//   - the baby station asks for "noise", "cry" and "call" pushes (it already proves the family key);
//   - the server itself watches each room that has subscribers and pushes "lost" when no baby
//     station has been in the room for LOST_MS, and "back" when it returns. It only sees who is
//     in the room, never what is said.
// The payload is just the kind and a timestamp, encrypted to each browser by the Web Push
// standard. The push service (Google, Apple, Mozilla, Microsoft) learns when a push is sent, not
// what it says. Subscriptions are kept per room and dropped when the room is retired.
import * as webpush from 'web-push';

const KINDS_FROM_CLIENTS = new Set(['noise', 'cry', 'call']);
const THROTTLE_MS = { noise: 60_000, cry: 60_000, call: 15_000 };
const TTL_S = { noise: 120, cry: 300, call: 300, lost: 3600, back: 600 };
const MAX_SUBS_PER_ROOM = 8;
// Only real push services: the server sends requests to these addresses, so they must not be
// anywhere a client likes (that would make the server an open relay into other networks).
const PUSH_HOSTS = new Set(['fcm.googleapis.com', 'android.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com']);
const PUSH_HOST_SUFFIXES = ['.notify.windows.com', '.push.apple.com'];

export function createPush({ store, roomService, extraOrigins = [], watchMs = 10_000, lostMs = 20_000 }) {
    const { data, save } = store;
    if (!data.vapid) { data.vapid = webpush.generateVAPIDKeys(); save(); }
    const vapid = {
        publicKey: process.env.VAPID_PUBLIC_KEY || data.vapid.publicKey,
        privateKey: process.env.VAPID_PRIVATE_KEY || data.vapid.privateKey,
    };

    function allowedEndpoint(endpoint) {
        if (typeof endpoint !== 'string' || endpoint.length > 1024) return false;
        let u;
        try { u = new URL(endpoint); } catch { return false; }
        if (extraOrigins.includes(u.origin)) return true;
        return u.protocol === 'https:' && !u.port && !u.username && !u.password
            && (PUSH_HOSTS.has(u.hostname) || PUSH_HOST_SUFFIXES.some(s => u.hostname.endsWith(s)));
    }

    function validSubscription(sub) {
        return !!sub && allowedEndpoint(sub.endpoint)
            && /^[A-Za-z0-9_-]{86,88}={0,2}$/.test(sub.keys?.p256dh || '')
            && /^[A-Za-z0-9_-]{22}={0,2}$/.test(sub.keys?.auth || '');
    }

    // quiet: this phone wants no push for every sound, only crying, the child's call and "offline".
    function subscribe(room, { sub, device, origin, lang, quiet = false }) {
        const list = (data.subs[room] || []).filter(s => s.device !== device && s.endpoint !== sub.endpoint);
        list.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, device, origin, lang, quiet, at: Date.now() });
        data.subs[room] = list.slice(-MAX_SUBS_PER_ROOM);
        save();
    }

    function unsubscribe(room, endpoint) {
        const list = (data.subs[room] || []).filter(s => s.endpoint !== endpoint);
        if (list.length) data.subs[room] = list;
        else { delete data.subs[room]; delete data.watch[room]; }
        save();
    }

    function dropRoom(room) {
        delete data.subs[room];
        delete data.watch[room];
        save();
    }

    function subjectFor(origin) {
        // Apple insists on a mailto: or https: subject; local test servers get a placeholder.
        return /^https:\/\//.test(origin || '') ? origin : 'mailto:babyphone@example.org';
    }

    async function send(room, kind) {
        const subs = (data.subs[room] || []).filter(s => !(kind === 'noise' && s.quiet));
        const payload = JSON.stringify({ k: kind, t: Date.now() });
        await Promise.all(subs.map(async sub => {
            try {
                // web-push encrypts and signs; we send it ourselves, never following a redirect
                // (a push service has no reason to send us anywhere else).
                const req = webpush.generateRequestDetails(sub, payload, {
                    vapidDetails: { subject: subjectFor(sub.origin), ...vapid },
                    TTL: TTL_S[kind],
                    urgency: 'high',
                    topic: kind,               // a newer push of the same kind replaces a queued one
                });
                const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
                delete headers['Content-Length'];
                const res = await fetch(req.endpoint, {
                    method: req.method, headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(10_000),
                });
                if (res.status === 404 || res.status === 410) unsubscribe(room, sub.endpoint);
                else if (!res.ok) console.warn(`[push] ${kind} failed: ${res.status}`);
            } catch (err) {
                console.warn(`[push] ${kind} failed: ${err.message}`);
            }
        }));
    }

    const lastSent = new Map();
    function notify(room, kind) {
        if (!KINDS_FROM_CLIENTS.has(kind) || !data.subs[room]?.length) return false;
        const key = `${room}|${kind}`;
        if (Date.now() - (lastSent.get(key) || 0) < THROTTLE_MS[kind]) return false;
        lastSent.set(key, Date.now());
        if (lastSent.size > 10_000) lastSent.delete(lastSent.keys().next().value);
        send(room, kind);
        return true;
    }

    /** The baby station was stopped on purpose: no "lost" push until it is back. */
    function pause(room) {
        if (!data.subs[room]) return;
        data.watch[room] = { ...data.watch[room], paused: true };
        save();
    }

    // ---- The watchdog ----
    let running = false;
    async function check() {
        if (running) return;
        running = true;
        try {
            for (const room of Object.keys(data.subs)) {
                let participants;
                try {
                    participants = await roomService.listParticipants(room);
                } catch (err) {
                    if (err?.code === 'not_found' || err?.status === 404) participants = [];
                    else { console.warn(`[push] LiveKit unreachable, not judging rooms: ${err.message}`); break; }
                }
                const now = Date.now();
                const w = data.watch[room] || {};
                const babyHere = participants.some(p => p.identity.startsWith('baby-'));
                if (babyHere) {
                    if (w.lost) send(room, 'back');
                    if (!w.last || w.lost || w.paused || now - w.last > watchMs * 3) {
                        data.watch[room] = { last: now };
                        save();
                    } else {
                        w.last = now;          // in memory; written with the next change
                        data.watch[room] = w;
                    }
                } else if (w.last && !w.paused && !w.lost && now - w.last > lostMs) {
                    data.watch[room] = { ...w, lost: true };
                    save();
                    send(room, 'lost');
                }
            }
        } finally {
            running = false;
        }
    }
    setInterval(check, watchMs).unref();

    return { publicKey: vapid.publicKey, validSubscription, subscribe, unsubscribe, dropRoom, notify, pause, check };
}
