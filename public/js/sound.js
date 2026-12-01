// Web Audio helpers: one shared context, a loudness meter with a noise gate, and alarm tones.
import { LEDS } from './meter.js';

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

// ---------- Crying ----------
// A frame (100 ms) sounds like crying when it is well above the room's background and either
// voiced in a baby's pitch (300–900 Hz; adults speak at 85–255 Hz) or very loud whatever it is
// (screaming). Crying = enough such frames within 3 s, with gaps for breathing in between.
const CRY_ABOVE_DB = 20;          // above the learned background
const CRY_MIN_DB = -55;           // and never in a near-silent room's hiss
const SCREAM_DB = -15;            // this loud and sustained counts without the pitch check
const CRY_FRAMES = 12;            // of the last 30 frames (3 s)
const CALM_AFTER_MS = 15_000;     // no crying frame for this long: calm again
const PITCH_MIN_HZ = 300, PITCH_MAX_HZ = 900, VOICED = 0.5;

// The meter's top lights ("loud", "very loud") are for crying and screaming. A level that is merely
// far above a quiet room's background (people talking nearby) stops just below them, at "sounds".
// Crying itself flickers between voiced frames and breaths, hence the short hold.
const LOUD_FROM = LEDS[6];        // the first "loud" light
const CRY_HOLD_MS = 600;

// Open this long without a break and without crying: the sound is the room's new normal (a fan
// switched on, a TV next door, or the parent device playing this room back within earshot, which
// otherwise feeds itself forever). Take it as background, so the gate can close again.
const STUCK_OPEN_MS = 60_000;

/** Loudness in dB above the room's background, as reported to parents: 0 = background. */
export const REF_MIN_DB = -70;

/**
 * Listens to a microphone track and decides when the room is "loud", and when it is crying.
 * The threshold follows the sensitivity setting, and never sits closer than 10 dB to the
 * room's own background noise (a fan, a humidifier), which the gate learns as it runs.
 */
export class NoiseGate {
    constructor(mediaStreamTrack, { onOpen, onClose, onCry, onCalm } = {}) {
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
        this.onCry = onCry;
        this.onCalm = onCalm;
        this.relearnUntil = 0;
        this.sampleRate = c.sampleRate;
        this.levels = [];       // dB above the background, one per frame since takeLevels()
        this.cryRing = 0;       // the last 30 frames, 1 = sounded like crying
        this.lastCry = 0;
        this.lastCryLike = 0;
        this.crying = false;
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
        const above = Math.max(0, db - this.reference);
        this.listenForCrying(db, above, relearning);
        const strong = db >= SCREAM_DB || Date.now() - this.lastCryLike < CRY_HOLD_MS;
        this.levels.push(Math.round(strong ? above : Math.min(above, LOUD_FROM - 1)));
        if (this.levels.length > 20) this.levels.shift();

        // Loud in at least 2 of the last 4 frames (400 ms): a single click or knock does not count.
        const now = Date.now();
        this.history = relearning ? 0 : ((this.history << 1) | (db > this.thresholdDb ? 1 : 0)) & 0b1111;
        const loud = popcount(this.history) >= 2;
        if (loud) this.lastLoud = now;
        if (!this.open && loud) {
            this.open = true;
            this.openSince = now;
            this.onOpen?.();
        } else if (this.open && now - this.lastLoud > this.holdMs) {
            this.open = false;
            this.onClose?.();
        }
        if (this.open && !this.crying && now - this.openSince > STUCK_OPEN_MS) {
            this.relearn(3000);
            this.openSince = now;
        }
    }

    /** The level parents see as "background": the learned floor, but not below a quiet room. */
    get reference() { return Math.max(this.floor, REF_MIN_DB); }

    listenForCrying(db, above, relearning) {
        const now = Date.now();
        const cryLike = !relearning && above >= CRY_ABOVE_DB && db >= CRY_MIN_DB && (db >= SCREAM_DB || this.voiced());
        this.cryRing = ((this.cryRing << 1) | (cryLike ? 1 : 0)) & 0x3fffffff;
        if (cryLike) this.lastCry = this.lastCryLike = now;
        if (!this.crying && popcount(this.cryRing) >= CRY_FRAMES) {
            this.crying = true;
            this.onCry?.();
        } else if (this.crying && now - this.lastCry > CALM_AFTER_MS) {
            this.crying = false;
            this.cryRing = 0;
            this.onCalm?.();
        }
    }

    /**
     * Is the current frame voiced in a baby's pitch range? Normalised autocorrelation: a clear
     * peak at one period, with a dip before it. Rumble and noise decay smoothly instead (their
     * best value sits at the shortest lag), so they do not pass.
     */
    voiced() {
        const b = this.buf, n = b.length;
        const minLag = Math.floor(this.sampleRate / PITCH_MAX_HZ), maxLag = Math.ceil(this.sampleRate / PITCH_MIN_HZ);
        let best = -1, bestLag = 0, dip = 1;
        let lowest = 1;
        for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
            let xy = 0, xx = 0, yy = 0;
            for (let i = 0; i + lag < n; i++) { const a = b[i], c = b[i + lag]; xy += a * c; xx += a * a; yy += c * c; }
            const r = xy / Math.sqrt(xx * yy + 1e-20);
            if (r > best) { best = r; bestLag = lag; dip = lowest; }
            lowest = Math.min(lowest, r);
        }
        this.pitch = bestLag ? this.sampleRate / bestLag : 0;
        this.clarity = best;
        // At the edges of the range the peak lies outside it (or there is none).
        return best >= VOICED && bestLag > minLag && bestLag < maxLag + 1 && best - dip >= 0.3;
    }

    /** Meter values (dB above the background, capped below "loud" unless crying or screaming) for every frame since the last call (about 5 per state message). */
    takeLevels() {
        const l = this.levels;
        this.levels = [];
        return l.slice(-10);
    }

    /** The gate's threshold on the same scale as the levels. */
    get thresholdAbove() { return Math.max(0, Math.round(this.thresholdDb - this.reference)); }

    /**
     * The room is about to get steadily louder for a known reason (the baby station's own sleep
     * sound): for `ms`, take the new level as background instead of opening.
     */
    relearn(ms) {
        this.relearnUntil = Math.max(this.relearnUntil, Date.now() + ms);
    }

    /**
     * Live listening or a call just ended: close now and take what the room sounds like as
     * background for a moment. If the parent device was playing this room back within earshot,
     * that echo would otherwise keep the gate open and the sound flowing. Real noise opens it
     * again as soon as the moment is over.
     */
    settle(ms = 1500) {
        this.relearn(ms);
        this.history = 0;
        if (this.open) { this.open = false; this.onClose?.(); }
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
    // Crying: insistent but not harsh, with room between the notes to hear the baby.
    cry(c, t, round) {
        const g = Math.min(0.3 + round * 0.05, 0.55);
        [740, 988, 740, 988].forEach((f, i) => beep(c, t + i * 0.22, f, 0.2, g, 'triangle'));
        return 3.2;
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
        if (vibrate) navigator.vibrate?.(kind === 'lost' || kind === 'cry' ? [400, 150, 400, 150, 400] : [250, 120, 250]);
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
