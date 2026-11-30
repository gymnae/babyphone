// The family: which devices belong, their keys, and removing one.
//
// Every device has its own key pair (ECDH, P-256). It announces its public key in the family room,
// sealed with the family key like every message there, so all devices learn who belongs: only a
// device with the family key can announce itself. Families paired before this existed fill their
// list the same way, as soon as their devices meet.
//
// Removing a device means a new family key. It is wrapped separately for every remaining device
// (ECDH with that device's public key, then AES-GCM), so the removed device cannot read it even
// though it still has the old key and may be in the room. Then the old room is retired at the
// server, which refuses tokens for it from then on: a device that was off at the time is told it
// has to be paired again, instead of waiting in an empty room.
import { store, deviceId, newFamilyKey, isValidKey } from './store.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));

const ID_RE = /^[a-z0-9]{8,32}$/;
const PUB_RE = /^[A-Za-z0-9_-]{87}$/;      // 65-byte uncompressed P-256 point
const MAX_NAME = 40;

export function validMember(m) {
    return !!m && ID_RE.test(m.id) && PUB_RE.test(m.pub) && typeof m.name === 'string' && m.name.length <= MAX_NAME;
}

/** The device of a participant: identities are `${role}-${device}`, assigned by the server. */
export function deviceOf(participant) {
    return participant?.identity?.split('-')[1];
}

// ---------- This device ----------
export async function deviceKeys() {
    let k = store.get('deviceKey');
    if (!k) {
        const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        k = {
            priv: await crypto.subtle.exportKey('jwk', pair.privateKey),
            pub: b64(await crypto.subtle.exportKey('raw', pair.publicKey)),
        };
        store.set('deviceKey', k);
    }
    return k;
}

function defaultName() {
    const ua = navigator.userAgent;
    // iPads ask for desktop pages and say "Macintosh", but have a touch screen.
    const kind = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
        : /iPhone/.test(ua) ? 'iPhone'
        : /Android/.test(ua) ? 'Android'
        : /Macintosh/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows PC'
        : /CrOS/.test(ua) ? 'Chromebook'
        : /Linux/.test(ua) ? 'Linux PC'
        : 'Computer';
    return `${kind} ${deviceId().slice(0, 3).toUpperCase()}`;
}

export function myName() { return store.get('name') || defaultName(); }

export function setMyName(name) {
    const clean = String(name || '').trim().slice(0, MAX_NAME);
    store.set('name', clean || null);
    const m = members();
    if (m[deviceId()]) { m[deviceId()].name = myName(); saveMembers(m); }
}

// ---------- Device-to-device encryption ----------
async function pairKey(theirPub, info) {
    const { priv } = await deviceKeys();
    const mine = await crypto.subtle.importKey('jwk', priv, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const theirs = await crypto.subtle.importKey('raw', unb64(theirPub), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine, 256);
    const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('babyphone'), info: enc.encode(info) },
        hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypts obj so that only the device with theirPub can read it (and knows it came from us). */
export async function wrapFor(theirPub, info, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pairKey(theirPub, info), enc.encode(JSON.stringify(obj)));
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv);
    out.set(new Uint8Array(ct), 12);
    return b64(out);
}

export async function unwrapFrom(theirPub, info, text) {
    try {
        const bytes = unb64(text);
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await pairKey(theirPub, info), bytes.slice(12));
        return JSON.parse(dec.decode(pt));
    } catch {
        return null;
    }
}

// ---------- The member list (kept on every device) ----------
// { [deviceId]: { name, pub, role, seen } }. role and seen are this device's own observations.
export function members() { return store.get('members', {}); }
function saveMembers(m) { store.set('members', m); }

export function memberList() {
    return Object.entries(members()).map(([id, m]) => ({ id, name: m.name, pub: m.pub }));
}

export async function ensureSelf() {
    const { pub } = await deviceKeys();
    const m = members();
    const me = deviceId();
    if (m[me]?.pub !== pub || m[me]?.name !== myName() || m[me]?.role !== store.get('role')) {
        m[me] = { ...m[me], name: myName(), pub, role: store.get('role') || m[me]?.role };
        saveMembers(m);
    }
}

/** authoritative: the entry comes from the device itself, so it may change its name. */
export function addMember(entry, { authoritative = false, role } = {}) {
    if (!validMember(entry)) return false;
    const m = members();
    const old = m[entry.id];
    if (old && !authoritative) return false;
    if (old && old.name === entry.name && old.pub === entry.pub && (!role || old.role === role)) return false;
    m[entry.id] = { ...old, name: entry.name, pub: entry.pub, role: role || old?.role };
    saveMembers(m);
    return true;
}

/** Starts the family over with a new member list (pairing into a family, or a new key). */
export function replaceMembers(list) {
    const old = members();
    const m = {};
    for (const e of list) if (validMember(e)) m[e.id] = { ...old[e.id], name: e.name, pub: e.pub };
    saveMembers(m);
}

const rekeyInfo = (epoch, id) => `babyphone-rekey-v1|${epoch}|${id}`;

async function retireRoom(auth) {
    const res = await fetch('/api/retire', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ auth }) });
    if (!res.ok) throw new Error(`retire ${res.status}`);
}

// ---------- The family protocol in the family room ----------
// Topics: bp.member (a device about itself), bp.members (everyone a device knows about),
// bp.rekey (a new key after a removal), bp.rekey-ack.
export class Family {
    constructor({ onRekey, onRemoved, onChange } = {}) {
        this.handlers = { onRekey, onRemoved, onChange };
        this.link = null;
        this.lastAnnounce = 0;
        this.acks = null;
        setInterval(() => { this.markSeen(); this.announce(true); }, 60_000);
        // A retire that failed last time (offline at that moment) is sent again.
        const pending = store.get('pendingRetire');
        if (pending) retireRoom(pending).then(() => store.set('pendingRetire', null), () => {});
    }

    attach(link) {
        this.link = link;
        link.on('connected', () => this.announce(true))
            .on('participants', () => { this.markSeen(); this.announce(false); this.changed(); })
            .on('data', (topic, msg, participant) => this.onData(topic, msg, participant));
    }

    changed() {
        this.handlers.onChange?.();
        window.dispatchEvent(new Event('family-change'));
    }

    online() { return new Set((this.link?.peers() || []).map(deviceOf)); }

    markSeen() {
        const peers = this.link?.peers() || [];
        if (!peers.length) return;
        const m = members();
        let dirty = false;
        for (const p of peers) {
            const e = m[deviceOf(p)];
            if (e) { e.seen = Date.now(); e.role = this.link.roleOf(p); dirty = true; }
        }
        if (dirty) saveMembers(m);
    }

    async announce(force) {
        const link = this.link;
        if (!link?.connected || (!force && Date.now() - this.lastAnnounce < 1500)) return;
        this.lastAnnounce = Date.now();
        await ensureSelf();
        link.send('bp.member', { id: deviceId(), name: myName(), pub: (await deviceKeys()).pub });
        link.send('bp.members', { list: memberList() });
    }

    async onData(topic, msg, participant) {
        const from = deviceOf(participant);
        if (topic === 'bp.member') {
            if (msg.id !== from) return;
            if (addMember(msg, { authoritative: true, role: this.link.roleOf(participant) })) this.changed();
        } else if (topic === 'bp.members') {
            if (!Array.isArray(msg.list) || msg.list.length > 32) return;
            let added = false;
            for (const e of msg.list) added = addMember(e) || added;
            if (added) this.changed();
        } else if (topic === 'bp.rekey') {
            await this.onRekey(msg, from);
        } else if (topic === 'bp.rekey-ack') {
            if (this.acks && msg.e === this.acks.epoch) this.acks.got(from);
        }
    }

    async onRekey(msg, from) {
        const epoch = store.get('epoch', 0);
        if (msg.by !== from || !Number.isSafeInteger(msg.e) || msg.e <= epoch || typeof msg.w !== 'object' || !Array.isArray(msg.list)) return;
        const me = deviceId();
        if (!msg.w[me]) {
            // A family device made a new key without us: this phone was removed.
            this.handlers.onRemoved?.('removed');
            return;
        }
        const sender = members()[from];
        const opened = sender && await unwrapFrom(sender.pub, rekeyInfo(msg.e, me), msg.w[me]);
        if (!opened || !isValidKey(opened.k)) {
            this.handlers.onRemoved?.('retired');
            return;
        }
        this.link.send('bp.rekey-ack', { e: msg.e });
        setTimeout(() => this.switchTo(opened.k, msg.e, msg.list), 300);
    }

    switchTo(key, epoch, list) {
        store.set('key', key);
        store.set('epoch', epoch);
        replaceMembers(list);
        this.handlers.onRekey?.(key);
        this.changed();         // open device lists drop the removed device right away
    }

    /** Removes a device: new key for everyone else, then the old room is retired. */
    async remove(id) {
        const link = this.link;
        if (!link?.connected) throw new Error('offline');
        const me = deviceId();
        if (id === me) throw new Error('self');
        const keep = memberList().filter(e => e.id !== id);
        const epoch = store.get('epoch', 0) + 1;
        const key = newFamilyKey();
        const w = {};
        for (const e of keep) if (e.id !== me) w[e.id] = await wrapFor(e.pub, rekeyInfo(epoch, e.id), { k: key });

        // Wait (a few seconds at most) until the remaining devices that are online have the key.
        const waiting = new Set([...this.online()].filter(d => d in w));
        const done = new Promise(resolve => {
            const timer = setTimeout(resolve, 5000);
            this.acks = { epoch, got: d => { waiting.delete(d); if (!waiting.size) { clearTimeout(timer); resolve(); } } };
            if (!waiting.size) { clearTimeout(timer); resolve(); }
        });
        link.send('bp.rekey', { e: epoch, by: me, list: keep, w });
        await done;
        this.acks = null;
        // The others have moved on already, so we do too, even if the server cannot be reached now.
        await retireRoom(link.auth).catch(() => store.set('pendingRetire', link.auth));
        this.switchTo(key, epoch, keep);
    }
}
