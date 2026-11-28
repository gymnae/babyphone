// Web Audio helpers: one shared context, a loudness meter with a noise gate, and alarm tones.
let ctx = null;

export function audioCtx() {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
}

/** Call from a tap: browsers only start audio after a user gesture. */
export function unlockAudio() {
    const c = audioCtx();
    if (c.state !== 'running') c.resume().catch(() => {});
}

/**
 * Listens to a microphone track and decides when the room is "loud".
 * The threshold follows the sensitivity setting, and never sits closer than 10 dB to the
 * room's own background noise (a fan, a humidifier), which the gate learns as it runs.
 */
export class NoiseGate {
    constructor(mediaStreamTrack, { onOpen, onClose } = {}) {
        const c = audioCtx();
        this.source = c.createMediaStreamSource(new MediaStream([mediaStreamTrack]));
        this.analyser = c.createAnalyser();
        this.analyser.fftSize = 2048;
        this.source.connect(this.analyser);
        this.buf = new Float32Array(this.analyser.fftSize);
        this.floor = -70;
        this.sensitivity = 0.5;
        this.open = false;
        this.history = 0;
        this.lastLoud = 0;
        this.holdMs = 8000;
        this.peak = 0;
        this.onOpen = onOpen;
        this.onClose = onClose;
        this.relearnUntil = 0;
        this.timer = setInterval(() => this.tick(), 100);
    }

    get thresholdDb() {
        // sensitivity 0 → -25 dBFS (only loud crying), 1 → -60 dBFS (soft rustling)
        return Math.max(-25 - this.sensitivity * 35, this.floor + 10);
    }

    tick() {
        this.analyser.getFloatTimeDomainData(this.buf);
        let sum = 0;
        for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
        const db = 10 * Math.log10(sum / this.buf.length + 1e-12);

        // Learn the background: fall quickly to quieter levels, rise very slowly, and never
        // learn from loud moments, so long crying does not become the "new normal".
        // While relearning (our own sleep sound just got louder), rise quickly too, and do not open.
        const relearning = Date.now() < this.relearnUntil;
        if (db < this.floor) this.floor = Math.max(-90, this.floor * 0.8 + db * 0.2);
        else if (relearning) this.floor = this.floor * 0.8 + db * 0.2;
        else if (db < this.thresholdDb) this.floor = this.floor * 0.9995 + db * 0.0005;

        const level = Math.min(1, Math.max(0, (db + 70) / 60));
        this.peak = Math.max(this.peak, level);
        this.db = db;

        // Loud in at least 2 of the last 4 frames (400 ms): a single click or knock does not count.
        const now = Date.now();
        this.history = relearning ? 0 : ((this.history << 1) | (db > this.thresholdDb ? 1 : 0)) & 0b1111;
        const loud = popcount(this.history) >= 2;
        if (loud) this.lastLoud = now;
        if (!this.open && loud) {
            this.open = true;
            this.onOpen?.();
        } else if (this.open && now - this.lastLoud > this.holdMs) {
            this.open = false;
            this.onClose?.();
        }
    }

    /**
     * The room is about to get steadily louder for a known reason (the baby station's own sleep
     * sound): for `ms`, take the new level as background instead of opening.
     */
    relearn(ms) {
        this.relearnUntil = Math.max(this.relearnUntil, Date.now() + ms);
    }

    /** Highest level since the last call, 0..1. */
    takePeak() {
        const p = this.peak;
        this.peak = 0;
        return p;
    }

    get thresholdLevel() { return Math.min(1, Math.max(0, (this.thresholdDb + 70) / 60)); }

    stop() {
        clearInterval(this.timer);
        this.source.disconnect();
    }
}

function popcount(n) { let c = 0; while (n) { c += n & 1; n >>= 1; } return c; }

function beep(c, at, freq, dur, gain = 0.5, type = 'sine') {
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(gain, at + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, at + dur);
    o.connect(g).connect(c.destination);
    o.start(at);
    o.stop(at + dur + 0.05);
}

const PATTERNS = {
    // Rising and getting louder: a wake-up alarm, gentle at first.
    nap(c, t, round) {
        const g = Math.min(0.15 + round * 0.08, 0.7);
        [523, 659, 784, 1047].forEach((f, i) => beep(c, t + i * 0.18, f, 0.3, g));
        return 1.6;
    },
    // Urgent two-tone: something is wrong.
    lost(c, t) {
        for (let i = 0; i < 3; i++) {
            beep(c, t + i * 0.5, 880, 0.22, 0.6, 'square');
            beep(c, t + i * 0.5 + 0.25, 660, 0.22, 0.6, 'square');
        }
        return 2.2;
    },
    // A friendly ring for the child's call.
    call(c, t) {
        [784, 988, 784, 988].forEach((f, i) => beep(c, t + i * 0.15, f, 0.14, 0.4, 'triangle'));
        return 2.0;
    },
};

/** Plays an alarm on repeat until stopped. Returns a stop function. */
export function startAlarm(kind, { vibrate = true } = {}) {
    const c = audioCtx();
    c.resume().catch(() => {});
    let round = 0;
    let stopped = false;
    let timer = null;
    const loop = () => {
        if (stopped) return;
        const len = PATTERNS[kind](c, c.currentTime + 0.05, round++);
        if (vibrate) navigator.vibrate?.(kind === 'lost' ? [400, 150, 400, 150, 400] : [250, 120, 250]);
        timer = setTimeout(loop, len * 1000);
    };
    loop();
    return () => { stopped = true; clearTimeout(timer); navigator.vibrate?.(0); };
}

export function chime() {
    const c = audioCtx();
    const t = c.currentTime + 0.05;
    beep(c, t, 880, 0.25, 0.25);
    beep(c, t + 0.15, 1175, 0.35, 0.25);
}
