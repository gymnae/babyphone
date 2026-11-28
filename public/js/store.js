// Everything this device remembers lives in localStorage: the family key, its role, its
// settings. Nothing is stored on the server.
const K = 'babyphone.v1';

function load() {
    try { return JSON.parse(localStorage.getItem(K)) || {}; } catch { return {}; }
}
let data = load();

export const store = {
    get(key, fallback) { return data[key] ?? fallback; },
    set(key, value) {
        data[key] = value;
        localStorage.setItem(K, JSON.stringify(data));
    },
    clear() { data = {}; localStorage.removeItem(K); },
};

function randomChars(n, alphabet) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

/** A stable random id per device, so a reconnecting device replaces its own old session. */
export function deviceId() {
    let id = store.get('device');
    if (!id) {
        id = randomChars(16, 'abcdefghijklmnopqrstuvwxyz0123456789');
        store.set('device', id);
    }
    return id;
}

/** 128 random bits, base64url. This is the family secret. */
export function newFamilyKey() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isValidKey(key) {
    return typeof key === 'string' && /^[A-Za-z0-9_-]{22}$/.test(key);
}

/**
 * Proof of the key for the token server. The server hashes it once more for the room name, so
 * a room name seen on the LiveKit server cannot be used to join.
 */
export async function roomAuthFor(key) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`babyphone-room:${key}`));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export function pairLink(key) {
    return `${location.origin}/#pair=${key}`;
}
