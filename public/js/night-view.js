// Night view on the parent phone: makes a dark picture visible without touching the baby station.
// It averages the last few frames (less sensor noise; the night stream is slow anyway) and lifts
// the brightness towards a steady level, measured a few times a second on a tiny copy.
const TARGET = 0.42;     // mean brightness to aim for (0..1)
const MAX_GAIN = 4;

export class NightView {
    constructor(video, canvas) {
        this.video = video;
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d');
        this.small = document.createElement('canvas');
        this.small.width = 32;
        this.small.height = 18;
        this.sctx = this.small.getContext('2d', { willReadFrequently: true });
        this.on = false;
        this.gain = 1.5;
        this.frames = 0;
    }

    get active() { return this.on; }

    start() {
        if (this.on) return;
        this.on = true;
        this.canvas.hidden = false;
        this.frames = 0;
        this.tick();
    }

    stop() {
        this.on = false;
        clearTimeout(this.timer);
        this.canvas.hidden = true;
    }

    tick() {
        if (!this.on) return;
        const v = this.video;
        if (v.videoWidth && v.readyState >= 2) {
            const { canvas, ctx } = this;
            if (canvas.width !== v.videoWidth || canvas.height !== v.videoHeight) {
                canvas.width = v.videoWidth;
                canvas.height = v.videoHeight;
                ctx.globalAlpha = 1;
                ctx.drawImage(v, 0, 0);
            }
            // Exponential average: each frame counts 30 %, older ones fade out.
            ctx.globalAlpha = 0.3;
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            if (++this.frames % 5 === 0) this.measure();
        }
        this.timer = setTimeout(() => this.tick(), 100);
    }

    measure() {
        this.sctx.drawImage(this.canvas, 0, 0, 32, 18);
        const px = this.sctx.getImageData(0, 0, 32, 18).data;
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        const mean = sum / (px.length / 4) / 255;
        const want = Math.min(MAX_GAIN, Math.max(1, TARGET / Math.max(mean, 0.01)));
        this.gain = this.gain * 0.6 + want * 0.4;
        // Colour is mostly noise in the dark, so it is toned down.
        this.canvas.style.filter = `brightness(${this.gain.toFixed(2)}) contrast(1.12) saturate(0.6)`;
        this.canvas.dataset.gain = this.gain.toFixed(2);
    }
}
