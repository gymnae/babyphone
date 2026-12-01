// Shared UI: screens, sheets, toast, the alarm overlay and the pairing QR code.
import { t } from './i18n.js';
import { startAlarm, chime } from './sound.js';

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
const PRIORITY = { lost: 5, cry: 4, call: 3, nap: 2, battery: 1 };
const active = new Map();
const appTitle = document.title;

/**
 * kind: lost | cry | call | nap | battery. actions: [{ label, primary, run }]. Every action closes the alarm.
 * sound: true repeats the alarm tone for this kind until closed.
 */
export function raiseAlarm(kind, { title, text, actions = [], sound = true, vibrate = true }) {
    if (active.has(kind)) return;
    const stopSound = sound ? startAlarm(kind === 'battery' ? 'call' : kind, { vibrate }) : null;
    active.set(kind, { title, text, actions, stopSound });
    renderAlarm();
}

/** Changes a raised alarm in place: new text, or sound: false to silence it but keep it shown. */
export function updateAlarm(kind, { title, text, sound }) {
    const a = active.get(kind);
    if (!a) return;
    if (title) a.title = title;
    if (text) a.text = text;
    if (sound === false) { a.stopSound?.(); a.stopSound = null; a.quiet = true; }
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
    if (!top) { el.hidden = true; document.title = appTitle; return; }
    const [kind, a] = top;
    el.dataset.kind = kind;
    el.dataset.quiet = a.quiet ? '1' : '';
    const icon = { cry: 'i-baby', call: 'i-heart', battery: 'i-battery', lost: 'i-alarm', nap: 'i-alarm' }[kind];
    $('#alarm-icon use').setAttribute('href', `#${a.quiet ? 'i-check' : icon}`);
    // In a background tab (a laptop), the title is what gets noticed.
    document.title = `${a.quiet ? '' : '● '}${a.title} – ${appTitle}`;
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
    const wasHidden = el.hidden;
    el.hidden = false;
    if (wasHidden) box.querySelector('button')?.focus();
}

// ---------- Adding a device: QR code, then approval ----------
let qrModule = null;
let invite = null;            // the Invite being hosted
let pairSession = null;       // the panel's current use (stop() ends it)

export async function qrSvgFor(text) {
    qrModule ||= await import('./vendor/qrcode.mjs');
    return qrSvg(text);
}

function qrSvg(text) {
    const qr = qrModule.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
    return `<svg viewBox="0 0 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="100%" height="100%" fill="#fff"/><path fill="#1d1b33" d="${d}"/></svg>`;
}

/**
 * Shows the pairing panel (QR code, typeable code, then the approval) inside slot, and opens a
 * one-time invite. Used by the "Add a device" sheet and by step 2 of the first set-up.
 * The other way round, the panel scans the new device's code and hosts that one instead
 * (addInvite: such a code, already scanned, e.g. from an #add= link).
 * onDone: the "Done" button after a device was added (doneLabel names it). Returns stop().
 */
export async function startPairing(slot, { onDone, onAdded, doneLabel, addInvite = null } = {}) {
    const panel = $('#pair-panel');
    const stage = name => ['wait', 'scan', 'link', 'ask', 'done'].forEach(s => { $(`#pair-${s}`).hidden = s !== name; });
    const session = {};
    pairSession?.stop();
    pairSession = session;
    slot.append(panel);
    $('#btn-pair-done').textContent = doneLabel || t('done');
    $('#btn-pair-done').onclick = () => onDone?.();

    qrModule ||= await import('./vendor/qrcode.mjs');
    const { Invite, readCode } = await import('./pair.js');
    const { formatInvite } = await import('./store.js');
    let stopScan = null;
    let linkTimer = null;
    const endScan = () => { stopScan?.(); stopScan = null; };

    // Hosts an invite: our own (shown as a QR code) or, scanned, the new device's.
    const host = async (scanned = null) => {
        invite?.stop();
        clearTimeout(linkTimer);
        const current = invite = new Invite({
            invite: scanned,
            onRequest: ({ name, code, allow, deny }) => {
                clearTimeout(linkTimer);
                endScan();
                $('#pair-name').textContent = name;
                $('#pair-code').textContent = code;
                $('#btn-pair-allow').onclick = async () => {
                    await allow();
                    $('#pair-done-text').textContent = t('pairAdded', name);
                    stage('done');
                    $('#btn-pair-done').focus();
                    window.dispatchEvent(new Event('family-change'));
                    onAdded?.(name);
                };
                // A scanned code belongs to that one device: after a "No", back to our own code.
                $('#btn-pair-deny').onclick = () => { deny(); toast(t('pairDenied')); if (scanned) showOwn(); else stage('wait'); };
                stage('ask');
                chime();
                navigator.vibrate?.([200, 100, 200]);
            },
            // Cannot connect: say why (it would not work for the new device either).
            onProblem: p => {
                const el = scanned ? $('#pair-link-status') : $('#pair-problem');
                el.textContent = p ? problemText(p) : '';
                if (!scanned) el.hidden = !p;
            },
            onClosed: () => {
                if (invite !== current || !panel.isConnected) return;
                if (!scanned && !$('#pair-wait').hidden) {
                    $('#pair-qr').innerHTML = '';
                    $('#pair-text-code').textContent = '';
                    $('#pair-expired').hidden = false;
                } else if (scanned && !$('#pair-link').hidden) {
                    $('#pair-link-status').textContent = t('linkExpired');
                }
            },
        });
        const link = await current.start();
        if (invite !== current) return;
        if (scanned) return;
        $('#pair-qr').innerHTML = qrSvg(link);
        $('#pair-qr').dataset.link = link;
        $('#pair-text-code').textContent = formatInvite(current.invite);
        $('#btn-pair-copy').onclick = async () => {
            try { await navigator.clipboard.writeText(link); toast(t('copied')); } catch { prompt('', link); }
        };
    };

    const showOwn = () => {
        endScan();
        stage('wait');
        $('#pair-expired').hidden = true;
        $('#pair-problem').hidden = true;
        $('#pair-qr').innerHTML = '';
        delete $('#pair-qr').dataset.link;
        $('#pair-text-code').textContent = '····-····-····';
        $('#pair-host').textContent = location.host;
        return host();
    };

    // The new device's code: connect to it and wait for its request (it repeats it every 2 s).
    const linkTo = code => {
        endScan();
        stage('link');
        $('#pair-link-status').textContent = '';
        linkTimer = setTimeout(() => { if (!$('#pair-link').hidden) $('#pair-link-status').textContent = t('linkSlow'); }, 20_000);
        host(code).catch(e => { console.warn('pairing', e); $('#pair-link-status').textContent = t('connectFailed'); });
    };

    // A code read or typed here: only a new device's code lets anyone in.
    const tryCode = (text, typed) => {
        const code = readCode(text);
        const err = $('#scan-error');
        if (code?.kind === 'add') { err.hidden = true; return linkTo(code.invite); }
        err.textContent = t(code?.kind === 'join' ? 'scanIsFamily' : typed ? 'codeBad' : 'scanNotOurs');
        err.hidden = false;
    };

    $('#btn-pair-scan').onclick = async () => {
        stage('scan');
        $('#scan-error').hidden = true;
        $('#scan-code-input').value = '';
        endScan();
        try {
            const { startScanner } = await import('./scan.js');
            const stop = await startScanner($('#scan-video'), text => tryCode(text, false));
            if ($('#pair-scan').hidden || pairSession !== session) stop();
            else stopScan = stop;
        } catch (e) {
            $('#scan-error').textContent = t(e.message === 'noCamera' ? 'scanNoCamera' : 'connectFailed');
            $('#scan-error').hidden = false;
        }
    };
    $('#form-scan-code').onsubmit = e => { e.preventDefault(); tryCode($('#scan-code-input').value, true); };
    $('#btn-scan-back').onclick = () => { endScan(); stage('wait'); };
    $('#btn-link-back').onclick = () => showOwn();

    session.stop = () => { endScan(); clearTimeout(linkTimer); invite?.stop(); invite = null; };
    if (addInvite) linkTo(addInvite);
    else await showOwn();
    return () => { if (pairSession === session) { session.stop(); pairSession = null; } };
}

/** A pairing connection problem (pair.js problemOf) in words. */
export function problemText(p) {
    const text = p.kind === 'server' ? t('problemServer', p.code) : t({ busy: 'problemBusy', unreachable: 'problemUnreachable', livekit: 'problemLivekit' }[p.kind]);
    return p.detail ? `${text} (${p.detail})` : text;
}

/** addInvite: a new device's code to let in right away (scanned with the system camera). */
export async function showPairSheet(addInvite = null) {
    const sheet = $('#pair-sheet');
    openSheet(sheet);
    const pending = startPairing($('#pair-sheet-slot'), { onDone: () => sheet.close(), addInvite });
    sheet.addEventListener('close', () => pending.then(stop => stop()), { once: true });
    await pending;
}

// ---------- The device list (in both settings sheets) ----------
function ago(ts) {
    if (!ts) return t('devNeverSeen');
    return t('devSeen', t('ago', Math.floor((Date.now() - ts) / 60000)));
}

/** Keeps every [data-devices] list current. family: the Family of the running station. */
export async function wireDevices(family) {
    const { members } = await import('./family.js');
    const { deviceId } = await import('./store.js');
    const render = () => {
        const me = deviceId();
        const online = family.online();
        const entries = Object.entries(members()).sort(([a], [b]) => (a === me ? -1 : b === me ? 1 : 0));
        document.querySelectorAll('[data-devices]').forEach(ul => {
            ul.replaceChildren(...entries.map(([id, m]) => {
                const li = document.createElement('li');
                li.className = 'device';
                li.dataset.id = id;
                const icon = m.role === 'baby' ? 'i-moon' : m.role === 'parent' ? 'i-ear' : 'i-parent';
                li.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#${icon}"/></svg><span class="device-text"><strong></strong><span class="device-state"></span></span>`;
                li.querySelector('strong').textContent = m.name;
                const state = id === me ? t('devThis') : online.has(id) ? t('devOnline') : ago(m.seen);
                li.querySelector('.device-state').textContent = state;
                li.classList.toggle('online', id === me || online.has(id));
                const btn = document.createElement('button');
                btn.className = 'btn btn-small';
                if (id === me) {
                    btn.textContent = t('devRename');
                    btn.onclick = async () => {
                        const { setMyName, myName } = await import('./family.js');
                        const name = prompt(t('devRenamePrompt'), myName());
                        if (name === null) return;
                        setMyName(name);
                        family.announce(true);
                        render();
                    };
                } else {
                    btn.textContent = t('devRemove');
                    btn.classList.add('btn-danger-quiet');
                    btn.onclick = async () => {
                        if (!confirm(t('devRemoveConfirm', m.name))) return;
                        btn.disabled = true;
                        try {
                            await family.remove(id);
                            toast(t('devRemoved', m.name), 5000);
                        } catch (e) {
                            toast(t(e.message === 'offline' ? 'devRemoveOffline' : 'connectFailed'), 5000);
                            btn.disabled = false;
                        }
                    };
                }
                li.append(btn);
                return li;
            }));
        });
    };
    window.addEventListener('family-change', render);
    setInterval(() => { if (document.querySelector('dialog[open] [data-devices]')) render(); }, 15_000);
    render();
    return render;
}

// ---------- This phone is no longer part of the family ----------
export function showGone(kind) {
    $('#gone-title').textContent = t(kind === 'removed' ? 'goneRemovedTitle' : 'goneRetiredTitle');
    $('#gone-text').textContent = t(kind === 'removed' ? 'goneRemovedText' : 'goneRetiredText');
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    showScreen('screen-gone');
}
