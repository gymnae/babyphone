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

// ---------- Pairing codes: short enough to type on a laptop ----------
// 12 characters of Crockford base32 = 60 random bits, shown as "K7P2-M9QX-HD4A". A code only
// opens a pairing room for 10 minutes, and nothing is handed over without an "Allow" on a family
// device that compares a second code, so it does not need the 128 bits of the family key.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const INVITE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;

export function newInvite() {
    return randomChars(12, CODE_ALPHABET);      // 256 is a multiple of 32: no bias
}

/** What people type: any case, with or without dashes and spaces; O, I and L read as 0, 1, 1. */
export function normalizeInvite(text) {
    const s = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    return INVITE_RE.test(s) ? s : null;
}

export const formatInvite = code => code.replace(/(.{4})(?=.)/g, '$1-');

/**
 * Proof of the key for the token server. The server hashes it once more for the room name, so
 * a room name seen on the LiveKit server cannot be used to join.
 */
export async function roomAuthFor(key) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`babyphone-room:${key}`));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

