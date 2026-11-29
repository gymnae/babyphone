// Push notifications through the server (see push.js next to server.js).
// Parent phones subscribe; the baby station asks for "noise", "cry" and "call" pushes and says
// when it was stopped on purpose. The server itself pushes "lost" when no baby station is in the room.
import { deviceId } from './store.js';
import { lang } from './i18n.js';

const post = (url, body, opts = {}) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body), ...opts,
});

export function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** iPhones and iPads only allow web push for apps added to the home screen. */
export function needsHomeScreen() {
    return /iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches;
}

function keyBytes(base64url) {
    const s = base64url.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
}

async function subscription() {
    const reg = await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    if (existing) return existing;
    const { publicKey } = await (await fetch('/api/push/key')).json();
    return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
}

/**
 * Registers this phone for the family's pushes. auth: the room proof (changes with a new key).
 * quiet: no push for every sound, only for crying, the child's call and "offline".
 */
export async function registerPush(auth, { quiet = false } = {}) {
    const sub = (await subscription()).toJSON();
    const res = await post('/api/push/subscribe', { auth, device: deviceId(), sub, lang, quiet });
    if (!res.ok) throw new Error(`push ${res.status}`);
}

export async function unregisterPush(auth) {
    try {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        if (sub) await post('/api/push/unsubscribe', { auth, endpoint: sub.endpoint });
    } catch { /* offline: the server drops it when it expires */ }
}

// ---------- Baby station ----------
const lastAsked = {};
export function askPush(auth, kind) {
    // The server throttles as well; this just saves requests during a long cry.
    if (Date.now() - (lastAsked[kind] || 0) < 30_000) return;
    lastAsked[kind] = Date.now();
    post('/api/push/notify', { auth, kind }).catch(() => {});
}

export function pausePush(auth) {
    return post('/api/push/pause', { auth }, { keepalive: true }).catch(() => {});
}
