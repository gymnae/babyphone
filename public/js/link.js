// The connection to the family's LiveKit room: end-to-end encrypted with the family key,
// small JSON messages on data topics, and a babyphone never gives up reconnecting.
import { roomIdFor, deviceId } from './store.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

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
    }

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
        this.roomId = await roomIdFor(this.key);

        const keyProvider = new LK.ExternalE2EEKeyProvider();
        await keyProvider.setKey(`babyphone-e2ee:${this.key}`);
        const room = new LK.Room({
            adaptiveStream: false,
            dynacast: true,
            // Baby sounds, not speech: keep quiet sounds instead of filtering them out.
            audioCaptureDefaults: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
            publishDefaults: { dtx: true, red: true, videoCodec: 'vp8' },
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
                this.setStatus('disconnected');
                this.emit('disconnected', reason);
                if (this.wanted) this.scheduleRetry();
            })
            .on(E.ParticipantConnected, p => this.emit('participants', p))
            .on(E.ParticipantDisconnected, p => this.emit('participants', p))
            .on(E.TrackSubscribed, (track, pub, p) => this.emit('track', track, p, true))
            .on(E.TrackUnsubscribed, (track, pub, p) => this.emit('track', track, p, false))
            .on(E.TrackMuted, (pub, p) => this.emit('muted', pub, p))
            .on(E.TrackUnmuted, (pub, p) => this.emit('muted', pub, p))
            .on(E.AudioPlaybackStatusChanged, () => this.emit('playback', room.canPlaybackAudio))
            .on(E.EncryptionError, err => this.emit('encryption-error', err))
            .on(E.DataReceived, (payload, participant, kind, topic) => {
                if (!topic?.startsWith('bp.')) return;
                let msg;
                try { msg = JSON.parse(dec.decode(payload)); } catch { return; }
                this.emit('data', topic, msg, participant);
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

        await this.connect();
    }

    async connect() {
        if (!this.wanted || this.status === 'connecting') return;
        this.setStatus('connecting');
        try {
            const res = await fetch('/api/token', {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain' },
                body: JSON.stringify({ room: this.roomId, role: this.role, device: deviceId() }),
            });
            if (!res.ok) throw new Error(`token ${res.status}`);
            const { token, serverUrl } = await res.json();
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
        await this.room?.disconnect(true);
    }

    get connected() { return this.room?.state === 'connected'; }

    send(topic, msg, { reliable = true, to } = {}) {
        if (!this.connected) return;
        const opts = { reliable, topic };
        if (to) opts.destinationIdentities = [].concat(to);
        this.room.localParticipant.publishData(enc.encode(JSON.stringify(msg)), opts).catch(() => {});
    }

    peers(role) {
        if (!this.room) return [];
        return [...this.room.remoteParticipants.values()].filter(p => !role || p.identity.startsWith(`${role}-`));
    }
}

export function roleOf(participant) {
    return participant?.identity?.split('-')[0];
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
