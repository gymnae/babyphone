// Reading a QR code with the camera, inside the app: a family device scans the code a new device
// shows. The browser's own reader where there is one (Chrome on Android), jsQR otherwise (Safari,
// Firefox). Everything stays on this device: the picture is never sent anywhere.

const EVERY_MS = 200;
const MAX_SIDE = 640;          // decode a smaller copy: faster, and plenty for a code on a screen

let jsqr = null;
function loadJsQR() {
    jsqr ||= new Promise((resolve, reject) => {
        if (window.jsQR) return resolve(window.jsQR);
        const s = document.createElement('script');
        s.src = '/vendor/jsQR.js';
        s.onload = () => (window.jsQR ? resolve(window.jsQR) : reject(new Error('jsQR')));
        s.onerror = () => { jsqr = null; reject(new Error('jsQR')); };
        document.head.append(s);
    });
    return jsqr;
}

async function nativeDetector() {
    try {
        if (!('BarcodeDetector' in window)) return null;
        const formats = await window.BarcodeDetector.getSupportedFormats();
        return formats.includes('qr_code') ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
    } catch {
        return null;
    }
}

/** Reads a QR code in an image, video or canvas: its text, or null. */
export async function decodeQr(source, detector) {
    if (detector === undefined) detector = await nativeDetector();
    if (detector) {
        try {
            const found = await detector.detect(source);
            if (found[0]?.rawValue) return found[0].rawValue;
            return null;
        } catch { /* fall back to jsQR */ }
    }
    const read = await loadJsQR();
    const w = source.videoWidth || source.naturalWidth || source.width;
    const h = source.videoHeight || source.naturalHeight || source.height;
    if (!w || !h) return null;
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const c = canvas.getContext('2d', { willReadFrequently: true });
    c.drawImage(source, 0, 0, canvas.width, canvas.height);
    const img = c.getImageData(0, 0, canvas.width, canvas.height);
    return read(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data || null;
}

/**
 * Shows the back camera in video and calls onText(text) for every code it reads until stopped.
 * Throws 'noCamera' when there is no camera or it was not allowed. Returns stop().
 */
export async function startScanner(video, onText) {
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch {
        throw new Error('noCamera');
    }
    let stopped = false;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play().catch(() => {});
    const detector = await nativeDetector();
    if (!detector) loadJsQR().catch(() => {});
    let timer = null;
    const tick = async () => {
        if (stopped) return;
        try {
            if (video.readyState >= 2) {
                const text = await decodeQr(video, detector);
                if (text && !stopped) onText(text);
            }
        } catch (e) { console.warn('scan', e); }
        if (!stopped) timer = setTimeout(tick, EVERY_MS);
    };
    tick();
    return () => {
        stopped = true;
        clearTimeout(timer);
        stream.getTracks().forEach(tr => tr.stop());
        video.srcObject = null;
    };
}
