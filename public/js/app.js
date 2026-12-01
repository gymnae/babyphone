// Boot and routing.
//
// First device:  welcome → "This is our first device" → role → connect the second device → runs.
// Second device: scans the code (or types it) → name → same numbers on both? → role → runs.
//                Or the other way round: it shows its own code, a family device scans it.
// Later starts:  one tap ("Start …"), because browsers only allow sound and microphone after one.
import { applyI18n, t } from './i18n.js';
import { store, newFamilyKey, normalizeInvite } from './store.js';
import { $, showScreen, showPairSheet, startPairing, problemText, qrSvgFor, toast } from './ui.js';
import { ensureSelf, myName, members } from './family.js';
import { askTiltPermission, initOrientation } from './orient.js';
import { askParentPermissions } from './permissions.js';

applyI18n();
initOrientation();

// A join link carries a one-time code in the URL fragment, which browsers never send to a
// server. It is not the family key: the device showing the code has to allow this one (pair.js).
function inviteFromUrl(url = location.href) {
    const m = /[#&]join=([0-9A-Za-z-]{12,20})(?![0-9A-Za-z])/.exec(url);
    return m ? normalizeInvite(m[1]) : null;
}

let pendingInvite = inviteFromUrl();
// A new device's code, read with the system camera: let that device in (on a family device).
function addFromUrl(url = location.href) {
    const m = /[#&]add=([0-9A-Za-z-]{12,20})(?![0-9A-Za-z])/.exec(url);
    return m ? normalizeInvite(m[1]) : null;
}
const addInvite = addFromUrl();
if (pendingInvite || /[#&](pair|join|add)=/.test(location.hash)) history.replaceState(null, '', location.pathname);

let joined = null;              // { hasBaby } right after this device was let in
let stopConnect = null;         // the invite shown in set-up step 2

function forgetFamily() {
    for (const k of ['key', 'role', 'epoch', 'members', 'pendingRetire']) store.set(k, null);
}

const roleWord = role => t(role === 'baby' ? 'roleBaby' : 'roleParent');
const startLabel = role => t(role === 'baby' ? 'startBabyBtn' : 'startParentBtn');
const familySize = () => Object.keys(members()).length;

// ---------- Joining ----------
let join = null;
function showJoin() {
    $('#form-join').hidden = false;
    $('#join-wait').hidden = true;
    $('#join-error').hidden = true;
    $('#join-replace').hidden = !store.get('key');
    $('#join-name').value = myName();
    $('#btn-join').disabled = false;
    showScreen('screen-join');
}

// Waiting for the family device to allow this one: the same numbers on both screens.
function showJoinWait() {
    $('#form-join').hidden = true;
    $('#join-error').hidden = true;
    $('#join-replace').hidden = true;
    $('#join-wait').hidden = false;
    showScreen('screen-join');
}

$('#form-join').addEventListener('submit', async e => {
    e.preventDefault();
    const { Join } = await import('./pair.js');
    $('#btn-join').disabled = true;
    $('#form-join').hidden = true;
    $('#join-wait').hidden = false;
    $('#join-code').textContent = '····';
    $('#join-status').textContent = t('joinConnecting');
    const invite = pendingInvite;
    // Connected, but nobody showing this code there: most likely the sheet was closed.
    let problem = null;
    const failTimer = setTimeout(() => { if (join && !join.host && !problem) $('#join-status').textContent = t('joinFailed'); }, 20_000);
    join?.finish();
    join = new Join(invite, {
        onProblem: p => {
            problem = p;
            if (join && !join.host) $('#join-status').textContent = p ? problemText(p) : t('joinConnecting');
        },
        onCode: code => { $('#join-code').textContent = code; $('#join-status').textContent = t('joinWaiting'); navigator.vibrate?.(100); },
        onAccepted: info => { clearTimeout(failTimer); pendingInvite = null; join = null; joined = info || {}; route(); },
        onDenied: () => {
            clearTimeout(failTimer);
            $('#join-wait').hidden = true;
            $('#join-error').textContent = t('joinDenied');
            $('#join-error').hidden = false;
        },
    });
    try { await join.start($('#join-name').value); } catch { $('#join-status').textContent = t('joinFailed'); }
});
$('#btn-join-cancel').addEventListener('click', () => { join?.finish(); join = null; pendingInvite = null; route(); });
$('#btn-gone-ok').addEventListener('click', () => { forgetFamily(); location.reload(); });

// "Another device already has it": this device shows its own code for a family device to scan,
// or scans (types) the family device's code.
const OWN_CODE_TTL_MS = 10 * 60_000;
let own = null;                 // { join, timer }: our own code, while it is shown

function stopOwnCode() {
    if (!own) return;
    clearTimeout(own.timer);
    own.join.finish();
    own = null;
}

async function showOwnCode() {
    stopOwnCode();
    const { Join, addLink } = await import('./pair.js');
    const { newInvite, formatInvite } = await import('./store.js');
    if ($('#screen-code').hidden) return;
    stopOwnCode();                       // called twice quickly: only the last one stays
    const code = newInvite();
    const mine = own = {
        join: new Join(code, {
            onProblem: p => {
                $('#own-problem').textContent = p ? problemText(p) : '';
                $('#own-problem').hidden = !p;
            },
            onCode: digits => {
                if (own !== mine) return;
                clearTimeout(mine.timer);
                showJoinWait();
                $('#join-code').textContent = digits;
                $('#join-status').textContent = t('joinWaiting');
                navigator.vibrate?.(100);
            },
            onAccepted: info => { own = null; joined = info || {}; route(); },
            onDenied: () => {
                own = null;
                $('#join-wait').hidden = true;
                $('#join-error').textContent = t('joinDenied');
                $('#join-error').hidden = false;
            },
        }),
        // Codes are for now, not for later: a fresh one every few minutes.
        timer: setTimeout(() => { if (!$('#screen-code').hidden) showOwnCode(); }, OWN_CODE_TTL_MS),
    };
    const link = addLink(code);
    $('#own-qr').innerHTML = await qrSvgFor(link);
    $('#own-qr').dataset.link = link;
    $('#own-code-text').textContent = formatInvite(code);
    $('#own-problem').hidden = true;
    try { await mine.join.start(myName()); } catch (e) { console.warn('own code', e); }
}

$('#btn-have').addEventListener('click', () => {
    $('#code-error').hidden = true;
    $('#code-input').value = '';
    $('#own-qr').innerHTML = '';
    delete $('#own-qr').dataset.link;
    $('#own-code-text').textContent = '····-····-····';
    showScreen('screen-code');
    showOwnCode();
});
$('#btn-code-back').addEventListener('click', () => route());
$('#code-input').addEventListener('input', e => {
    $('#code-error').hidden = true;
    // Group as people type: K7P2-M9QX-HD4A. A pasted link is left alone.
    const v = e.target.value;
    if (/[/#:]/.test(v)) return;
    const raw = v.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
    const grouped = raw.replace(/(.{4})(?=.)/g, '$1-');
    if (grouped !== v) e.target.value = grouped;
});
$('#form-code').addEventListener('submit', e => {
    e.preventDefault();
    const v = $('#code-input').value.trim();
    const invite = inviteFromUrl(v) || normalizeInvite(v);
    if (!invite) { $('#code-error').hidden = false; return; }
    pendingInvite = invite;
    route();
});

// ---------- Routing ----------
function route() {
    stopConnect?.();
    stopConnect = null;
    stopOwnCode();
    if (pendingInvite) return showJoin();
    const key = store.get('key');
    const role = store.get('role');
    if (!key) return showScreen('screen-setup');
    if (!role) return showRole();
    const baby = role === 'baby';
    $('#start-title').textContent = baby ? t('startBabyTitle') : t('startParentTitle');
    $('#start-lead').textContent = baby ? t('startBabyLead') : t('startParentLead');
    $('#btn-start').textContent = startLabel(role);
    $('#start-error').hidden = true;
    showScreen('screen-start');
}

function showRole() {
    const alone = familySize() <= 1;
    $('#role-joined').hidden = !joined;
    $('#role-step').hidden = !alone;
    $('#role-error').hidden = true;
    // Just let in: suggest the role the family is still missing.
    const suggest = joined ? (joined.hasBaby ? 'parent' : 'baby') : null;
    $('#btn-role-baby .badge').hidden = suggest !== 'baby';
    $('#btn-role-parent .badge').hidden = suggest !== 'parent';
    $('#btn-role-baby').classList.toggle('suggested', suggest === 'baby');
    $('#btn-role-parent').classList.toggle('suggested', suggest === 'parent');
    showScreen('screen-role');
}

// First set-up, step 2: the second device, right here instead of in a menu.
async function showConnect(role) {
    const other = role === 'baby' ? 'parent' : 'baby';
    $('#connect-title').textContent = t('connectTitle', roleWord(other));
    $('#connect-lead').textContent = t(role === 'baby' ? 'connectLeadBaby' : 'connectLeadParent');
    $('#connect-error').hidden = true;
    $('#btn-connect-skip').hidden = false;
    showScreen('screen-connect');
    try {
        stopConnect = await startPairing($('#connect-slot'), {
            doneLabel: startLabel(role),
            onAdded: () => { $('#btn-connect-skip').hidden = true; },
            onDone: () => start(),
        });
    } catch (e) {
        console.error(e);
        $('#connect-error').textContent = t('connectFailed');
        $('#connect-error').hidden = false;
    }
}

function pickRole(role) {
    store.set('role', role);
    ensureSelf();
    if (familySize() <= 1) return showConnect(role);
    // A tap: starting right away may ask for the microphone and play sound.
    start();
}

$('#btn-create').addEventListener('click', async () => {
    forgetFamily();
    joined = null;
    store.set('key', newFamilyKey());
    store.set('epoch', 0);
    await ensureSelf();
    route();
});

$('#btn-role-baby').addEventListener('click', () => pickRole('baby'));
$('#btn-role-parent').addEventListener('click', () => pickRole('parent'));
$('#btn-role-unpair').addEventListener('click', () => {
    if (!confirm(t('unpairConfirm'))) return;
    forgetFamily();
    joined = null;
    route();
});
$('#btn-start-switch').addEventListener('click', () => { store.set('role', null); joined = null; route(); });
$('#btn-start-add').addEventListener('click', () => showPairSheet());
$('#btn-connect-skip').addEventListener('click', () => start());

// ---------- Starting a station (always from a tap) ----------
let starting = false;
async function start() {
    if (starting) return;
    starting = true;
    const role = store.get('role');
    // iPhones ask before the tilt sensor may turn the picture, and some browsers before
    // notifications; both need this very tap. (The baby station asks for microphone and camera
    // together when it starts.)
    if (role === 'baby') askTiltPermission();
    const asked = role === 'parent' ? askParentPermissions() : null;
    stopConnect?.();
    stopConnect = null;
    $('#btn-start').disabled = true;
    try {
        if (!window.LivekitClient) throw new Error('connectFailed');
        if (role === 'baby') {
            const { startBaby } = await import('./baby.js');
            await startBaby(store.get('key'));
        } else {
            const { startParent } = await import('./parent.js');
            await startParent(store.get('key'), asked);
        }
    } catch (e) {
        console.error(e);
        joined = null;
        route();
        const err = $('#start-error');
        err.textContent = t(['needMic', 'noE2EE', 'connectFailed'].includes(e.message) ? e.message : 'connectFailed');
        err.hidden = false;
        $('#btn-start').disabled = false;
        starting = false;
    }
}
$('#btn-start').addEventListener('click', () => start());

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

route();

function letIn(invite) {
    if (store.get('key')) showPairSheet(invite);
    else toast(t('addNeedsFamily'), 10_000);
}
if (addInvite) letIn(addInvite);
// The link opened in a tab that shows the app already.
window.addEventListener('hashchange', () => {
    const invite = addFromUrl();
    if (!invite) return;
    history.replaceState(null, '', location.pathname);
    letIn(invite);
});
