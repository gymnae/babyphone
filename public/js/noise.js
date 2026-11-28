// Sleep sounds on the baby station: pink or brown noise, made here (no audio files), looped
// seamlessly, faded in and out.
//
// Pink noise has equal energy per octave (like steady rain); brown noise falls off further
// towards the highs (a deep rumble, like a waterfall far away).
import { audioCtx } from './sound.js';

const LOOP_S = 20;       // long enough that nobody hears it repeat
const XFADE_S = 1;       // the loop's end runs into its start
const TARGET_RMS = 0.12; // both colours equally loud at the same volume
const DUCK = 0.3;        // quieter while a parent talks or is in a call
export const NOISE_COLORS = ['pink', 'brown'];

const buffers = new Map();

function generate(color, n) {
    const out = new Float32Array(n);
    if (color === 'pink') {
        // Paul Kellet's filter: white noise through a set of one-pole filters, within 0.05 dB of -3 dB/octave.
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
        for (let i = 0; i < n; i++) {
            const w = Math.random() * 2 - 1;
            b0 = 0.99886 * b0 + w * 0.0555179;
            b1 = 0.99332 * b1 + w * 0.0750759;
            b2 = 0.96900 * b2 + w * 0.1538520;
            b3 = 0.86650 * b3 + w * 0.3104856;
            b4 = 0.55000 * b4 + w * 0.5329522;
            b5 = -0.7616 * b5 - w * 0.0168980;
            out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
            b6 = w * 0.115926;
        }
    } else {
        // Brown: integrated white noise (-6 dB/octave), slightly leaky (below ~15 Hz) so it cannot drift away.
        let last = 0;
        for (let i = 0; i < n; i++) {
            last = last * 0.998 + 0.02 * (Math.random() * 2 - 1);
            out[i] = last;
        }
    }
    // Remove any offset (a speaker should not sit pushed out all night).
    let mean = 0;
    for (let i = 0; i < n; i++) mean += out[i];
    mean /= n;
    for (let i = 0; i < n; i++) out[i] -= mean;
    return out;
}

function bufferFor(c, color) {
    if (buffers.has(color)) return buffers.get(color);
    const sr = c.sampleRate, len = sr * LOOP_S, fade = sr * XFADE_S;
    const raw = generate(color, len + fade);
    const data = raw.subarray(0, len);
    // Equal-power crossfade of the extra second into the start: playing on from the last sample
    // back to the first is then exactly where the raw noise would have continued.
    for (let i = 0; i < fade; i++) {
        const w = (i / fade) * Math.PI / 2;
        data[i] = raw[i] * Math.sin(w) + raw[len + i] * Math.cos(w);
    }
    let sum = 0;
    for (let i = 0; i < len; i++) sum += data[i] * data[i];
    const scale = TARGET_RMS / Math.sqrt(sum / len);
    for (let i = 0; i < len; i++) data[i] *= scale;
    const buf = c.createBuffer(1, len, sr);
    buf.copyToChannel(data, 0);
    buffers.set(color, buf);
    return buf;
}

export class NoisePlayer {
    /** onLouder(ms): the room is about to get louder for about ms (the noise gate relearns). */
    constructor({ onLouder } = {}) {
        this.onLouder = onLouder;
        this.color = 'off';
        this.volume = 0.4;
        this.ducked = false;
        this.src = null;
        this.gain = null;
        this.out = null;        // everything that goes to the speaker passes here
        this.analyser = null;
    }

    output() {
        if (!this.out) {
            const c = audioCtx();
            this.out = c.createGain();
            this.out.connect(c.destination);
            this.analyser = c.createAnalyser();
            this.analyser.fftSize = 8192;
            this.out.connect(this.analyser);
        }
        return this.out;
    }

    get playing() { return !!this.src; }

    target() { return this.volume * this.volume * 1.5 * (this.ducked ? DUCK : 1); }

    /** color: 'off' | 'pink' | 'brown'; volume 0..1. */
    set(color, volume = this.volume) {
        volume = Math.min(1, Math.max(0.05, volume));
        if (color === 'off' || !NOISE_COLORS.includes(color)) return this.stop(3);
        const louder = color !== this.color || volume > this.volume;
        this.volume = volume;
        if (color !== this.color || !this.src) this.start(color);
        else this.ramp(1.5);
        if (louder) this.onLouder?.(6000);
    }

    duck(on) {
        if (on === this.ducked) return;
        this.ducked = on;
        if (!this.src) return;
        this.ramp(on ? 0.5 : 4);
        if (!on) this.onLouder?.(8000);
    }

    start(color) {
        const c = audioCtx();
        this.stop(1);
        const src = c.createBufferSource();
        src.buffer = bufferFor(c, color);
        src.loop = true;
        const gain = c.createGain();
        gain.gain.value = 0;
        src.connect(gain).connect(this.output());
        src.start();
        Object.assign(this, { src, gain, color });
        this.ramp(4);    // fade in gently
    }

    ramp(seconds) {
        const c = audioCtx(), g = this.gain.gain;
        g.cancelScheduledValues(c.currentTime);
        g.setValueAtTime(g.value, c.currentTime);
        g.linearRampToValueAtTime(this.target(), c.currentTime + seconds);
    }

    /** Fades out over `seconds` (0: at once). */
    stop(seconds = 3) {
        this.color = 'off';
        if (!this.src) return;
        const c = audioCtx(), { src, gain } = this;
        gain.gain.cancelScheduledValues(c.currentTime);
        gain.gain.setValueAtTime(gain.gain.value, c.currentTime);
        gain.gain.linearRampToValueAtTime(0, c.currentTime + seconds);
        src.stop(c.currentTime + seconds + 0.05);
        src.onended = () => gain.disconnect();
        this.src = this.gain = null;
    }
}
