// The connection to the family's LiveKit room.
//
// Trust model: only someone with the family key counts as family. Joining the room is not enough,
// because a LiveKit room can be joined by anyone the server (or a leaked token) lets in. So:
//   - all audio, video and data are end-to-end encrypted with the key (LiveKit E2EE);
//   - on top, every data message is sealed with AES-GCM under a key derived from the family key,
//     because LiveKit (2.25) reports decrypted and plain data packets the same way, so a receiver
//     cannot tell them apart. Messages that do not open are dropped. Inside the seal: the sender's
//     role, device, a sequence number and a timestamp (no replays, no relabelling);
//   - a participant counts as family ("verified") only after sending a valid encrypted message;
//   - tracks are used only if they are encrypted and come from a verified participant.
//
// On the same network, the parent station also connects straight to the baby station
// (direct.js). Then sound and picture go between the two phones only, and every message goes
// both ways at once: whichever arrives first counts, the copy is dropped as a replay. If the
// internet goes, the direct connection carries on alone.
import { roomAuthFor, deviceId } from './store.js';
import { Direct } from './direct.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const MAX_CLOCK_SKEW_MS = 60_000;
const ROLES = new Set(['baby', 'parent', 'pair']);   // pair: the room where a new device is added

export class Link {
    constructor({ key, role }) {
        this.key = key;
        this.role = role;
        this.handlers = {};
        this.room = null;
        this.status = 'idle';
        this.wanted = false;
        this.retryDelay = 0;
        this.retryTimer = null;
        this.sid = randomId();          // this page's sender session, for replay protection
        this.seq = {};                  // per topic
        this.seen = new Map();          // `${sid}|${topic}` → highest sequence number accepted
        this.verified = new Map();      // participant sid → role, once it proved the key
        this.warnedSkew = false;
        this.sendQueue = Promise.resolve();   // keep sealing and opening in order
        this.recvQueue = Promise.resolve();
        this.directs = new Map();       // peer identity → Direct
        this.directRetry = new Map();   // peer identity → { at, delay }
        this.media = {};                // { audio, video }: what direct connections send (see setMedia)
        this.directOff = role === 'pair' || !window.RTCPeerConnection || localStorage.getItem('babyphone.direct') === 'off';
    }

    get identity() { return `${this.role}-${deviceId()}`; }

    on(event, fn) { (this.handlers[event] ||= []).push(fn); return this; }
    emit(event, ...args) { (this.handlers[event] || []).forEach(fn => { try { fn(...args); } catch (e) { console.error(e); } }); }

    setStatus(s) {
        if (this.status === s) return;
        this.status = s;
        this.emit('status', s);
    }

    static supported() {
        return !!window.LivekitClient?.isE2EESupported?.();
    }

    async start() {
        this.wanted = true;
        const LK = window.LivekitClient;
        this.auth = await roomAuthFor(this.key);
        this.dataKey = await dataKeyFor(this.key);

        const keyProvider = new LK.ExternalE2EEKeyProvider();
        await keyProvider.setKey(`babyphone-e2ee:${this.key}`);
        const room = new LK.Room({
            adaptiveStream: false,
            dynacast: true,
            // Baby sounds, not speech: keep quiet sounds instead of filtering them out.
            audioCaptureDefaults: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
            publishDefaults: { dtx: true, red: true, videoCodec: 'vp8' },
            // `encryption` (not the older `e2ee` option) also encrypts data messages.
            encryption: {
                keyProvider,
                worker: new Worker('/vendor/livekit-client.e2ee.worker.mjs', { type: 'module' }),
            },
            disconnectOnPageLeave: true,
        });
        this.room = room;
        await room.setE2EEEnabled(true);

        const E = LK.RoomEvent;
        room.on(E.Connected, () => { this.retryDelay = 0; this.setStatus('connected'); this.emit('connected'); })
            .on(E.Reconnecting, () => this.setStatus('reconnecting'))
            .on(E.Reconnected, () => { this.setStatus('connected'); this.emit('connected'); })
            .on(E.Disconnected, reason => {
                this.verified.clear();
                this.setStatus('disconnected');
                this.emit('disconnected', reason);
                if (this.wanted) this.scheduleRetry();
            })
            .on(E.ParticipantConnected, p => this.emit('participants', p))
            .on(E.ParticipantDisconnected, p => { this.verified.delete(p.sid); this.emit('participants', p); })
            .on(E.TrackSubscribed, (track, pub, p) => this.onTrack(track, pub, p, true))
            .on(E.TrackUnsubscribed, (track, pub, p) => this.onTrack(track, pub, p, false))
            .on(E.TrackMuted, (pub, p) => this.emit('muted', pub, p))
            .on(E.TrackUnmuted, (pub, p) => this.emit('muted', pub, p))
            .on(E.AudioPlaybackStatusChanged, () => this.emit('playback', room.canPlaybackAudio))
            .on(E.EncryptionError, err => this.emit('encryption-error', err))
            .on(E.DataReceived, (payload, participant, kind, topic) => {
                this.recvQueue = this.recvQueue.then(() => this.onData(payload, participant, topic)).catch(() => {});
            });

        // Mobile pages come back from the background with a dead connection: retry right away.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && this.wanted && this.status === 'disconnected') {
                clearTimeout(this.retryTimer);
                this.connect();
            }
        });
        window.addEventListener('online', () => {
            if (this.wanted && this.status === 'disconnected') { clearTimeout(this.retryTimer); this.connect(); }
        });

        this.directTimer = setInterval(() => { this.maintainDirect(); this.syncMedia(); }, 1000);
        await this.connect();
    }

    async connect() {
        if (!this.wanted || this.status === 'connecting') return;
        this.setStatus('connecting');
        try {
            const res = await fetch('/api/token', {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain' },
                body: JSON.stringify({ auth: this.auth, role: this.role, device: deviceId() }),
            });
            if (res.status === 410) {
                // The family moved to a new key without this device (see family.js).
                this.wanted = false;
                this.setStatus('retired');
                this.emit('retired');
                return;
            }
            if (!res.ok) throw new Error(`token ${res.status}`);
            const { token, serverUrl, iceServers } = await res.json();
            // STUN servers the family's own server offers (if any), for direct connections
            // across networks. Only stun: addresses are taken.
            this.iceServers = (Array.isArray(iceServers) ? iceServers : [])
                .filter(s => [].concat(s?.urls).every(u => typeof u === 'string' && /^stuns?:/.test(u)))
                .slice(0, 4);
            await this.room.connect(serverUrl, token, { autoSubscribe: true });
        } catch (e) {
            console.warn('connect failed', e);
            this.setStatus('disconnected');
            this.emit('connect-failed', e);
            this.scheduleRetry();
        }
    }

    scheduleRetry() {
        clearTimeout(this.retryTimer);
        this.retryDelay = Math.min(this.retryDelay ? this.retryDelay * 2 : 1000, 15000);
        this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
    }

    async stop() {
        this.wanted = false;
        clearTimeout(this.retryTimer);
        clearInterval(this.directTimer);
        for (const d of this.directs.values()) { d.signal({ k: 'bye' }); d.close(); }
        await this.room?.disconnect(true);
    }

    get connected() { return this.room?.state === 'connected'; }

    /** Messages can reach someone: through the family room or a direct connection. */
    get canSend() { return this.connected || [...this.directs.values()].some(d => d.open); }

    // ---------- Data ----------
    /** to: one identity only (otherwise everyone in the room and every direct connection). */
    send(topic, msg, { reliable = true, to = null } = {}) {
        const directs = () => [...this.directs.values()].filter(d => d.open && (!to || d.peer === to));
        if (!this.connected && !directs().length) return;
        this.seq[topic] = (this.seq[topic] || 0) + 1;
        const envelope = { p: topic, r: this.role, d: deviceId(), s: this.sid, n: this.seq[topic], t: Date.now(), m: msg };
        this.sendQueue = this.sendQueue
            .then(() => seal(this.dataKey, topic, envelope))
            .then(bytes => {
                directs().forEach(d => d.send(topic, bytes));
                if (this.connected) {
                    return this.room.localParticipant.publishData(bytes, { reliable, topic, ...(to ? { destinationIdentities: [to] } : {}) });
                }
            })
            .catch(() => {});
    }

    async onData(payload, participant, topic) {
        if (!/^(bp|pair)\./.test(topic || '') || !participant) return;
        // Only the family key can seal a message. Anything that does not open is not from the family.
        const env = await open(this.dataKey, topic, payload);
        if (!env) {
            this.emit('rejected', participant, 'not sealed with the family key');
            return;
        }
        if (!env || env.p !== topic || !ROLES.has(env.r) || typeof env.s !== 'string'
            || !Number.isSafeInteger(env.n) || typeof env.t !== 'number' || typeof env.m !== 'object' || env.m === null) return;
        // The server assigns identities; the encrypted claim must match it.
        if (participant.identity !== `${env.r}-${env.d}`) {
            this.emit('rejected', participant, 'identity mismatch');
            return;
        }
        if (Math.abs(Date.now() - env.t) > MAX_CLOCK_SKEW_MS) {
            if (!this.warnedSkew) { this.warnedSkew = true; this.emit('clock-skew', participant); }
            return;
        }
        const replayKey = `${env.s}|${topic}`;
        if (env.n <= (this.seen.get(replayKey) || 0)) return;
        this.seen.set(replayKey, env.n);
        if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value);

        if (!this.verified.has(participant.sid)) {
            this.verified.set(participant.sid, env.r);
            // Tracks that arrived before the participant proved the key are released now.
            for (const pub of participant.trackPublications.values()) {
                if (pub.track && pub.isSubscribed && pub.isEncrypted) this.emit('track', pub.track, participant, true);
            }
            this.emit('participants', participant);
        }
        if (topic === 'bp.rtc') return this.onSignal(env.m, participant, env.r);
        this.emit('data', topic, env.m, participant, env.r);
    }

    // ---------- Direct connections (parent station ↔ baby station) ----------
    /** The direct connection to a peer, while it is up. */
    direct(identity) {
        const d = this.directs.get(identity);
        return d?.up ? d : null;
    }

    anyDirect() { return [...this.directs.values()].some(d => d.up); }

    /**
     * What direct connections send: { audio, video }, each a function returning { track, on },
     * null or undefined (see Direct.setMedia). Called again on every change (syncMedia).
     */
    setMedia(media) { this.media = media; this.syncMedia(); }

    syncMedia(only = null) {
        for (const d of only ? [only] : this.directs.values()) {
            for (const kind of ['audio', 'video']) {
                let want;
                try { want = this.media[kind]?.(d.peer); } catch { want = undefined; }
                d.setMedia(kind, want === undefined && !this.media[kind] ? null : want);
            }
        }
    }

    /** Parent stations start the direct connection to each baby station they see. */
    maintainDirect() {
        if (this.directOff || this.role !== 'parent' || !this.connected) return;
        for (const p of this.peers('baby')) {
            if (this.directs.has(p.identity)) continue;
            if (Date.now() < (this.directRetry.get(p.identity)?.at || 0)) continue;
            this.newDirect(p.identity, randomId(), true).start().catch(e => console.warn('direct', e));
        }
    }

    newDirect(peer, id, initiator) {
        const d = new Direct({
            peer, id, initiator, iceServers: this.iceServers || [],
            signal: m => this.send('bp.rtc', { ...m, to: peer, id }, { to: peer }),
            onMessage: (topic, bytes) => {
                const lk = [...(this.room?.remoteParticipants.values() || [])].find(p => p.identity === peer);
                this.recvQueue = this.recvQueue.then(() => this.onData(bytes, lk || d.participant, topic)).catch(() => {});
            },
            onChange: () => this.onDirectChange(d),
        });
        d.onReady = () => this.syncMedia(d);
        this.directs.set(peer, d);
        this.syncMedia(d);
        return d;
    }

    onSignal(msg, participant, role) {
        if (this.directOff || msg.to !== this.identity || typeof msg.id !== 'string') return;
        const pair = (this.role === 'baby' && role === 'parent') || (this.role === 'parent' && role === 'baby');
        if (!pair) return;
        const peer = participant.identity;
        let d = this.directs.get(peer);
        if (msg.k === 'offer' && this.role === 'baby' && d?.id !== msg.id) {
            d?.close();
            d = this.newDirect(peer, msg.id, false);
        }
        if (d?.id === msg.id) d.onSignal(msg);
    }

    onDirectChange(d) {
        const current = this.directs.get(d.peer) === d;
        if (d.closed) {
            this.verified.delete(d.participant.sid);
            if (current) this.directs.delete(d.peer);
            // Worked before (the network blinked): again soon. Never worked (not at home): rarely.
            const last = this.directRetry.get(d.peer)?.delay || 0;
            const delay = d.everUp ? 3000 : Math.min(last ? last * 2 : 20_000, 5 * 60_000);
            this.directRetry.set(d.peer, { at: Date.now() + delay, delay: d.everUp ? 0 : delay });
        }
        if (!current) return;
        // Direct up: the family room stops sending us this peer's sound and picture. Down: again.
        const lk = [...(this.room?.remoteParticipants.values() || [])].find(p => p.identity === d.peer);
        for (const pub of lk?.trackPublications.values() || []) {
            if (pub.isEncrypted) pub.setSubscribed(!d.up);
        }
        this.emit('direct', d.peer, d.up);
        this.emit('participants', lk || d.participant);
    }

    // ---------- Tracks ----------
    onTrack(track, pub, participant, subscribed) {
        if (!subscribed) return this.emit('track', track, participant, false);
        if (!pub.isEncrypted) {
            // Never play media that is not end-to-end encrypted, and stop downloading it.
            pub.setSubscribed(false);
            this.emit('rejected', participant, 'unencrypted track');
            return;
        }
        // Coming straight from the phone: not through the server as well.
        if (this.direct(participant.identity)) { pub.setSubscribed(false); return; }
        if (this.verified.has(participant.sid)) this.emit('track', track, participant, true);
    }

    /** Role of a participant that proved the family key, otherwise undefined. */
    roleOf(participant) { return participant ? this.verified.get(participant.sid) : undefined; }

    /** A publication we may use: encrypted, subscribed, from a verified participant. */
    trusted(pub, participant) {
        return !!pub && pub.isSubscribed && pub.isEncrypted && this.verified.has(participant?.sid);
    }

    /** Verified participants, optionally of one role. */
    peers(role) {
        const out = new Map();
        const add = p => {
            const r = this.verified.get(p.sid);
            if (r && (!role || r === role) && !out.has(p.identity)) out.set(p.identity, p);
        };
        for (const p of this.room?.remoteParticipants.values() || []) add(p);
        // Reachable only directly right now (the family room is down).
        for (const d of this.directs.values()) if (d.up) add(d.participant);
        return [...out.values()];
    }
}

// ---------- Sealed messages: AES-GCM, key derived from the family key ----------
async function dataKeyFor(key) {
    const ikm = await crypto.subtle.importKey('raw', enc.encode(key), 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('babyphone'), info: enc.encode('babyphone-data-v1') },
        ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function seal(dataKey, topic, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(topic) }, dataKey, enc.encode(JSON.stringify(obj)));
    const out = new Uint8Array(12 + ct.byteLength);
    out.set(iv);
    out.set(new Uint8Array(ct), 12);
    return out;
}

async function open(dataKey, topic, bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12 + 16 || bytes.byteLength > 16_384) return null;
    try {
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(topic) }, dataKey, bytes.slice(12));
        return JSON.parse(dec.decode(pt));
    } catch {
        return null;
    }
}

function randomId() {
    const b = crypto.getRandomValues(new Uint8Array(12));
    return btoa(String.fromCharCode(...b)).replace(/[+/=]/g, '');
}

/** Keeps the screen on while the page is visible; browsers drop the lock whenever it is hidden. */
export function keepAwake() {
    let lock = null;
    let on = true;
    async function request() {
        if (!on || lock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
        try {
            lock = await navigator.wakeLock.request('screen');
            lock.addEventListener('release', () => { lock = null; });
        } catch { /* battery saver or unsupported */ }
    }
    document.addEventListener('visibilitychange', request);
    request();
    return {
        release() { on = false; lock?.release().catch(() => {}); lock = null; },
        get active() { return !!lock; },
    };
}
