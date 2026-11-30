// The sound meter on the parent station, like the row of lights on a classic babyphone.
//
// The baby station measures every 100 ms how far the sound is above the room's own background
// (in dB) and sends those values twice a second. They are played back here at the same pace, so
// the lights move smoothly. Ten lights in four bands, so a glance tells rustling from crying:
//   1–3 quiet sounds (breathing, rustling) · 4–6 sounds (moving, babbling)
//   7–8 loud (fussing, crying)             · 9–10 very loud (screaming)
// "Loud" and "very loud" need crying (a baby's pitch) or screaming-level sound: the baby station
// caps everything else, such as people talking nearby, at "sounds" (sound.js).

/** dB above the background at which each light comes on. */
export const LEDS = [5, 9, 13, 17, 21, 25, 29, 33, 37, 41];
export const BANDS = ['none', 'soft', 'sound', 'loud', 'veryloud'];

export function ledCount(above) {
    let n = 0;
    while (n < LEDS.length && above >= LEDS[n]) n++;
    return n;
}

/** 0 none, 1 quiet sounds, 2 sounds, 3 loud, 4 very loud. */
export function bandOf(leds) {
    return leds >= 9 ? 4 : leds >= 7 ? 3 : leds >= 4 ? 2 : leds >= 1 ? 1 : 0;
}

const FALL_DB_PER_TICK = 3;       // lights fall back smoothly, like a needle
const PEAK_HOLD_MS = 1500;
const RECENT_MS = 3000;

export class Meter {
    constructor(containers) {
        this.boxes = [...containers].map(box => {
            box.replaceChildren(...LEDS.map((_, i) => {
                const led = document.createElement('i');
                led.className = `led led-${i + 1}`;
                return led;
            }));
            const mark = document.createElement('b');
            mark.className = 'meter-mark';
            mark.hidden = true;
            box.append(mark);
            return { box, leds: [...box.querySelectorAll('.led')], mark };
        });
        this.queue = [];
        this.value = 0;
        this.leds = 0;
        this.peak = 0;
        this.peakAt = 0;
        this.recent = [];         // [time, leds] for the last few seconds
        this.threshold = null;
        this.drawn = '';
        this.timer = setInterval(() => this.tick(), 100);
    }

    /** Values from one state message, oldest first. */
    feed(values) {
        if (!Array.isArray(values)) return;
        for (const v of values) if (Number.isFinite(v)) this.queue.push(Math.max(0, Math.min(60, v)));
        // Running behind (a burst after a gap): skip ahead rather than show old sound.
        if (this.queue.length > 12) this.queue.splice(0, this.queue.length - 6);
    }

    /** Where the baby station starts sending sound, on the same scale (or null to hide it). */
    setThreshold(above) { this.threshold = Number.isFinite(above) ? above : null; }

    clear() { this.queue = []; this.value = 0; }

    /** The loudest band in the last few seconds (0–4). */
    recentBand() {
        const since = Date.now() - RECENT_MS;
        return bandOf(this.recent.reduce((m, [at, n]) => (at >= since ? Math.max(m, n) : m), this.leds));
    }

    tick() {
        const now = Date.now();
        const v = this.queue.length ? this.queue.shift() : 0;
        this.value = v >= this.value ? v : Math.max(v, this.value - FALL_DB_PER_TICK);
        this.leds = ledCount(this.value);
        if (this.leds >= this.peak || now - this.peakAt > PEAK_HOLD_MS) { this.peak = this.leds; this.peakAt = now; }
        if (this.leds) this.recent.push([now, this.leds]);
        while (this.recent.length && this.recent[0][0] < now - RECENT_MS) this.recent.shift();
        this.draw();
    }

    draw() {
        const markAt = this.threshold == null ? -1 : ledCount(this.threshold);
        const key = `${this.leds}|${this.peak}|${markAt}`;
        if (key === this.drawn) return;
        this.drawn = key;
        for (const { box, leds, mark } of this.boxes) {
            leds.forEach((led, i) => {
                led.classList.toggle('on', i < this.leds);
                led.classList.toggle('peak', i === this.peak - 1 && this.peak > this.leds);
            });
            box.dataset.band = BANDS[bandOf(this.leds)];
            box.setAttribute('aria-valuenow', String(this.leds));
            // The mark sits before the first light that would open the gate.
            mark.hidden = markAt < 0 || markAt >= LEDS.length;
            mark.style.setProperty('--at', String(markAt));
        }
    }
}
