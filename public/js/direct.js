// A direct connection between the baby station and one parent station on the same network.
//
// It is set up through the family room: offer, answer and network addresses travel as sealed
// messages (link.js), so only a family device can set one up, and the server can neither read
// nor change them. That includes the DTLS fingerprints in offer and answer, which is what makes
// the direct connection itself end-to-end encrypted, with exactly that phone.
//
// Without STUN servers only this network's own addresses are offered: no outside server hears
// about it, and away from home there is no direct connection; the family room carries on. With
// the family server's STUN servers (STUN_URLS) phones also find a way across networks when the
// routers allow it. Never TURN: relaying is what the family room does already.
//
// Sound and picture: one audio and one video slot each way, set up once, so turning the camera
// or the microphone on and off never needs a new offer. Each slot sends its own copy (clone) of
// the app's track: it keeps going while the family room reconnects.

const CONNECT_TIMEOUT_MS = 15_000;
const DROP_AFTER_MS = 8_000;            // "disconnected" for this long: give up, try again later
const MAX_BUFFERED = 256 * 1024;        // data waiting to go out: drop rather than pile up
const RESEND_MS = 3000;                 // no answer yet: send the offer again
const GATHER_MS = 3000;                 // waiting for addresses at most this long (STUN can be slow)

const enc = new TextEncoder();
const dec = new TextDecoder();

export class Direct {
    /**
     * peer: the other station's identity. initiator: the parent station makes the offer.
     * signal(msg): sends to the peer through the family room. onMessage(topic, bytes): a sealed
     * message arrived. onChange(): came up, went down or closed.
     */
    constructor({ peer, id, initiator, iceServers = [], signal, onMessage, onChange }) {
        this.peer = peer;
        this.id = id;
        this.initiator = initiator;
        this.signal = signal;
        this.onMessage = onMessage;
        this.onChange = onChange;
        this.up = false;
        this.everUp = false;
        this.closed = false;
        this.remote = { audio: new MediaStream(), video: new MediaStream() };
        this.out = { audio: null, video: null };     // { src, copy }: what each slot sends
        this.tx = { audio: null, video: null };
        this.mediaQueue = Promise.resolve();
        this.signalQueue = Promise.resolve();
        // Stands in for the peer's LiveKit participant while the family room is down.
        this.participant = {
            identity: peer, sid: `direct:${id}`, trackPublications: new Map(), getTrackPublication: () => undefined,
        };

        const pc = this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
        this.dc = pc.createDataChannel('bp', { negotiated: true, id: 0 });
        this.dc.binaryType = 'arraybuffer';
        this.dc.onopen = () => this.update();
        this.dc.onclose = () => this.close();
        this.dc.onmessage = e => this.receive(e.data);
        if (initiator) {
            this.tx.audio = pc.addTransceiver('audio', { direction: 'sendrecv' });
            this.tx.video = pc.addTransceiver('video', { direction: 'sendrecv' });
        }
        pc.ontrack = e => {
            const stream = this.remote[e.track.kind];
            if (!stream) return;
            stream.getTracks().forEach(tr => stream.removeTrack(tr));
            stream.addTrack(e.track);
        };
        pc.onconnectionstatechange = () => this.update();
        this.timeout = setTimeout(() => { if (!this.up) this.close(); }, CONNECT_TIMEOUT_MS);
    }

    get open() { return !this.closed && this.dc.readyState === 'open'; }

    // Offer and answer each carry all their addresses (no trickling), so one message is the whole
    // story, and a lost one is simply sent again: the first messages of a phone that just joined
    // the family room sometimes do not arrive.
    async start() {
        await this.pc.setLocalDescription(await this.pc.createOffer());
        await gathered(this.pc);
        const offer = { k: 'offer', sdp: this.pc.localDescription.sdp };
        const send = () => {
            if (this.closed || this.pc.signalingState !== 'have-local-offer') return;
            this.signal(offer);
            this.resend = setTimeout(send, RESEND_MS);
        };
        send();
    }

    onSignal(msg) {
        this.signalQueue = this.signalQueue.then(() => this.handleSignal(msg)).catch(e => {
            console.warn('direct', e);
            this.close();
        });
    }

    async handleSignal(msg) {
        if (this.closed || typeof msg.sdp !== 'string' && msg.k !== 'bye') return;
        const pc = this.pc;
        if (msg.k === 'offer' && !this.initiator) {
            // The same offer again: our answer got lost.
            if (this.answer) return this.signal(this.answer);
            await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
            for (const t of pc.getTransceivers()) {
                const kind = t.receiver.track?.kind;
                if (kind in this.tx && !this.tx[kind]) { this.tx[kind] = t; t.direction = 'sendrecv'; }
            }
            this.onReady?.();
            await this.mediaQueue;
            await pc.setLocalDescription(await pc.createAnswer());
            await gathered(pc);
            this.answer = { k: 'answer', sdp: pc.localDescription.sdp };
            this.signal(this.answer);
        } else if (msg.k === 'answer' && this.initiator && pc.signalingState === 'have-local-offer') {
            clearTimeout(this.resend);
            await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        } else if (msg.k === 'bye') {
            this.close();
        }
    }

    /**
     * What a slot sends: { track, on } (a copy of track, silent or dark while !on), null (nothing),
     * or undefined (keep what it sends now, e.g. while the family room that owns the track is down).
     */
    setMedia(kind, want) {
        this.mediaQueue = this.mediaQueue.then(async () => {
            const tx = this.tx[kind];
            if (want === undefined || !tx || this.closed) return;
            const src = want?.track?.readyState === 'live' ? want.track : null;
            const cur = this.out[kind];
            if ((cur?.src || null) !== src) {
                const copy = src ? src.clone() : null;
                await tx.sender.replaceTrack(copy).catch(() => {});
                cur?.copy.stop();
                this.out[kind] = copy ? { src, copy } : null;
            }
            if (this.out[kind]) this.out[kind].copy.enabled = !!want.on;
        }).catch(() => {});
        return this.mediaQueue;
    }

    /** Sends a sealed message: one byte topic length, the topic, the sealed bytes. */
    send(topic, bytes) {
        if (!this.open || this.dc.bufferedAmount > MAX_BUFFERED) return false;
        const t = enc.encode(topic);
        const frame = new Uint8Array(1 + t.length + bytes.length);
        frame[0] = t.length;
        frame.set(t, 1);
        frame.set(bytes, 1 + t.length);
        try { this.dc.send(frame); return true; } catch { return false; }
    }

    receive(data) {
        if (!(data instanceof ArrayBuffer) || data.byteLength < 2) return;
        const b = new Uint8Array(data);
        const n = b[0];
        if (b.length < 1 + n) return;
        this.onMessage(dec.decode(b.subarray(1, 1 + n)), b.slice(1 + n));
    }

    update() {
        if (this.closed) return;
        const state = this.pc.connectionState;
        if (state === 'failed' || state === 'closed') return this.close();
        if (state === 'disconnected') this.dropTimer ||= setTimeout(() => this.close(), DROP_AFTER_MS);
        else { clearTimeout(this.dropTimer); this.dropTimer = null; }
        const up = state === 'connected' && this.dc.readyState === 'open';
        if (up === this.up) return;
        this.up = up;
        if (up) { this.everUp = true; clearTimeout(this.timeout); }
        this.onChange();
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.up = false;
        clearTimeout(this.timeout);
        clearTimeout(this.dropTimer);
        clearTimeout(this.resend);
        for (const o of Object.values(this.out)) o?.copy.stop();
        try { this.pc.close(); } catch { /* closed */ }
        this.onChange();
    }
}

/** Resolves when the connection knows all its addresses (or after GATHER_MS). */
function gathered(pc) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
        const check = () => { if (pc.iceGatheringState === 'complete') done(); };
        const timer = setTimeout(done, GATHER_MS);
        pc.addEventListener('icegatheringstatechange', check);
    });
}
