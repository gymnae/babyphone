// Turning the picture, for phones that stand upside down or on their side because the charging
// port is at the bottom.
//
// Phones turn the page by themselves for landscape (when rotation lock is off), but almost none
// turn it for "portrait, upside down", and none do with rotation lock on. So the app can turn its
// own picture: html[data-rot] rotates #app (see app.css). "Automatic" turns it upside down when
// the phone is: the browser still reports portrait, but the phone's tilt sensor says it stands on
// its head.
import { store } from './store.js';
import { t } from './i18n.js';

const MODES = ['auto', '0', '180', '90', '270'];
const FLIP_AFTER_MS = 1200;       // the phone has to stay that way for a moment, not just wobble
let mode = MODES.includes(store.get('rotate')) ? store.get('rotate') : 'auto';
let autoDeg = 0;
let candidate = null;
let listening = false;

function screenAngle() {
    const a = screen.orientation?.angle ?? window.orientation ?? 0;
    return ((Number(a) % 360) + 360) % 360;
}

function apply() {
    const deg = mode === 'auto' ? autoDeg : Number(mode);
    document.documentElement.dataset.rot = String(deg);
    document.querySelectorAll('[data-rotate-pills] [data-rotate]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.rotate === mode)));
}

function onTilt(e) {
    if (mode !== 'auto' || e.beta == null) return;
    // Upright: beta ≈ +90. On its head: beta ≈ −90. Lying flat (around 0): keep what we have.
    // Only while the browser shows portrait the normal way up; if it turned the page itself, it knows best.
    let want = autoDeg;
    if (screenAngle() !== 0) want = 0;
    else if (e.beta < -35 && Math.abs(e.gamma ?? 0) < 50) want = 180;
    else if (e.beta > 35) want = 0;
    if (want === autoDeg) { candidate = null; return; }
    if (!candidate || candidate.deg !== want) { candidate = { deg: want, since: Date.now() }; return; }
    if (Date.now() - candidate.since >= FLIP_AFTER_MS) {
        autoDeg = want;
        candidate = null;
        apply();
    }
}

function listen() {
    if (listening) return;
    listening = true;
    window.addEventListener('deviceorientation', onTilt);
    screen.orientation?.addEventListener?.('change', () => { if (screenAngle() !== 0 && autoDeg) { autoDeg = 0; apply(); } });
}

/**
 * iPhones ask before a page may read the tilt sensor, and only from a tap. Call this from one
 * (synchronously, before any await). Elsewhere it does nothing.
 */
export function askTiltPermission() {
    const ask = window.DeviceOrientationEvent?.requestPermission;
    if (mode !== 'auto' || typeof ask !== 'function') return;
    ask.call(DeviceOrientationEvent).catch(() => {});
}

export function setRotation(m) {
    if (!MODES.includes(m)) return;
    mode = m;
    store.set('rotate', m);
    if (m === 'auto') askTiltPermission();
    candidate = null;
    apply();
}

/** Fills every [data-rotate-pills] with the choices and keeps the picture turned as chosen. */
export function initOrientation() {
    const labels = { auto: 'rotAuto', 0: 'rotNormal', 180: 'rotUpsideDown', 90: 'rotRight', 270: 'rotLeft' };
    document.querySelectorAll('[data-rotate-pills]').forEach(box => {
        if (box.childElementCount) return;
        box.replaceChildren(...MODES.map(m => {
            const b = document.createElement('button');
            b.className = 'pill';
            b.dataset.rotate = m;
            b.textContent = t(labels[m]);
            b.addEventListener('click', () => setRotation(m));
            return b;
        }));
    });
    listen();
    apply();
}
