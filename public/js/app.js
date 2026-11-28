// Boot and routing: join (or set up) → pick a role → one tap to start.
import { applyI18n, t } from './i18n.js';
import { store, newFamilyKey, isValidKey } from './store.js';
import { $, showScreen, showPairSheet } from './ui.js';
import { ensureSelf, myName } from './family.js';

applyI18n();

// A join link carries a one-time invite in the URL fragment, which browsers never send to a
// server. It is not the family key: the phone showing the code has to allow this one (pair.js).
function inviteFromUrl(url = location.href) {
    const m = /[#&]join=([A-Za-z0-9_-]{22})\b/.exec(url);
    return m && isValidKey(m[1]) ? m[1] : null;
}

let pendingInvite = inviteFromUrl();
if (pendingInvite || /[#&]pair=/.test(location.hash)) history.replaceState(null, '', location.pathname);

function forgetFamily() {
    for (const k of ['key', 'role', 'epoch', 'members', 'pendingRetire']) store.set(k, null);
}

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

$('#form-join').addEventListener('submit', async e => {
    e.preventDefault();
    const { Join } = await import('./pair.js');
    $('#btn-join').disabled = true;
    $('#form-join').hidden = true;
    $('#join-wait').hidden = false;
    $('#join-code').textContent = '····';
    $('#join-status').textContent = t('joinConnecting');
    const invite = pendingInvite;
    const failTimer = setTimeout(() => { if (join && !join.host) $('#join-status').textContent = t('joinFailed'); }, 20_000);
    join?.finish();
    join = new Join(invite, {
        onCode: code => { $('#join-code').textContent = code; $('#join-status').textContent = t('joinWaiting'); },
        onAccepted: () => { clearTimeout(failTimer); pendingInvite = null; join = null; route(); },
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

function route() {
    if (pendingInvite) return showJoin();
    const key = store.get('key');
    const role = store.get('role');
    if (!key) return showScreen('screen-setup');
    if (!role) return showScreen('screen-role');
    const baby = role === 'baby';
    $('#start-title').textContent = baby ? t('startBabyTitle') : t('startParentTitle');
    $('#start-lead').textContent = baby ? t('startBabyLead') : t('startParentLead');
    $('#btn-start').textContent = baby ? t('startBabyBtn') : t('startParentBtn');
    $('#start-error').hidden = true;
    showScreen('screen-start');
}

$('#btn-create').addEventListener('click', async () => {
    forgetFamily();
    store.set('key', newFamilyKey());
    store.set('epoch', 0);
    await ensureSelf();
    route();
});
$('#form-paste').addEventListener('submit', e => {
    e.preventDefault();
    const invite = inviteFromUrl($('#paste-link').value.trim());
    if (!invite) { $('#paste-link').setCustomValidity('?'); $('#paste-link').reportValidity(); return; }
    pendingInvite = invite;
    route();
});
$('#paste-link').addEventListener('input', e => e.target.setCustomValidity(''));

$('#btn-role-baby').addEventListener('click', () => { store.set('role', 'baby'); route(); });
$('#btn-role-parent').addEventListener('click', () => { store.set('role', 'parent'); route(); });
$('#btn-role-unpair').addEventListener('click', () => {
    if (!confirm(t('unpairConfirm'))) return;
    forgetFamily();
    route();
});
$('#btn-start-switch').addEventListener('click', () => { store.set('role', null); route(); });
$('#btn-start-add').addEventListener('click', () => showPairSheet());

$('#btn-start').addEventListener('click', async () => {
    const btn = $('#btn-start');
    btn.disabled = true;
    try {
        if (!window.LivekitClient) throw new Error('connectFailed');
        if (store.get('role') === 'baby') {
            const { startBaby } = await import('./baby.js');
            await startBaby(store.get('key'));
        } else {
            const { startParent } = await import('./parent.js');
            await startParent(store.get('key'));
        }
    } catch (e) {
        console.error(e);
        showScreen('screen-start');
        const err = $('#start-error');
        err.textContent = t(['needMic', 'noE2EE', 'connectFailed'].includes(e.message) ? e.message : 'connectFailed');
        err.hidden = false;
        btn.disabled = false;
    }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

route();
