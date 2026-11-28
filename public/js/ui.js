// Shared UI: screens, sheets, toast, the alarm overlay and the pairing QR code.
import { t } from './i18n.js';
import { startAlarm } from './sound.js';
import { pairLink } from './store.js';

export const $ = sel => document.querySelector(sel);

export function showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => { s.hidden = s.id !== id; });
}

let toastTimer = null;
export function toast(text, ms = 3000) {
    const el = $('#toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

export function openSheet(dialog) {
    if (!dialog.dataset.wired) {
        dialog.dataset.wired = '1';
        dialog.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => dialog.close()));
        dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    }
    if (!dialog.open) dialog.showModal();
}

// ---------- Alarms: one overlay, highest priority shown first ----------
const PRIORITY = { lost: 4, call: 3, nap: 2, battery: 1 };
const active = new Map();

/**
 * kind: lost | call | nap | battery. actions: [{ label, primary, run }]. Every action closes the alarm.
 * sound: true repeats the alarm tone for this kind until closed.
 */
export function raiseAlarm(kind, { title, text, actions = [], sound = true, vibrate = true }) {
    if (active.has(kind)) return;
    const stopSound = sound ? startAlarm(kind === 'battery' ? 'call' : kind, { vibrate }) : null;
    active.set(kind, { title, text, actions, stopSound });
    renderAlarm();
}

export function clearAlarm(kind) {
    const a = active.get(kind);
    if (!a) return;
    a.stopSound?.();
    active.delete(kind);
    renderAlarm();
}

export function hasAlarm(kind) { return active.has(kind); }

function renderAlarm() {
    const el = $('#alarm');
    const top = [...active.entries()].sort((a, b) => PRIORITY[b[0]] - PRIORITY[a[0]])[0];
    if (!top) { el.hidden = true; return; }
    const [kind, a] = top;
    el.dataset.kind = kind;
    $('#alarm-title').textContent = a.title;
    $('#alarm-text').textContent = a.text;
    const box = $('#alarm-actions');
    box.replaceChildren(...a.actions.map(act => {
        const b = document.createElement('button');
        b.className = `btn ${act.primary ? 'btn-primary' : ''}`;
        b.textContent = act.label;
        b.addEventListener('click', () => { clearAlarm(kind); act.run?.(); });
        return b;
    }));
    el.hidden = false;
    box.querySelector('button')?.focus();
}

// ---------- Pairing QR ----------
let qrModule = null;
export async function showPairSheet(key) {
    qrModule ||= await import('./vendor/qrcode.mjs');
    const link = pairLink(key);
    const qr = qrModule.qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
    $('#pair-qr').innerHTML = `<svg viewBox="0 0 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#1d1b33" d="${d}"/></svg>`;
    const copy = $('#btn-pair-copy');
    copy.onclick = async () => {
        try { await navigator.clipboard.writeText(link); toast(t('copied')); } catch { prompt('', link); }
    };
    openSheet($('#pair-sheet'));
}
