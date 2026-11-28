// Boot and routing: pair → pick a role → one tap to start.
import { applyI18n, t } from './i18n.js';
import { store, newFamilyKey, isValidKey } from './store.js';
import { $, showScreen, showPairSheet } from './ui.js';

applyI18n();

// A pairing link carries the key in the URL fragment, which browsers never send to a server.
function takeKeyFromUrl(url = location.href) {
    const m = /[#&]pair=([A-Za-z0-9_-]{22})\b/.exec(url);
    return m && isValidKey(m[1]) ? m[1] : null;
}

const fromUrl = takeKeyFromUrl();
if (fromUrl) {
    if (fromUrl !== store.get('key')) {
        store.set('key', fromUrl);
        store.set('role', null);
    }
    history.replaceState(null, '', location.pathname);
}

function route() {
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

$('#btn-create').addEventListener('click', () => {
    store.set('key', newFamilyKey());
    store.set('role', null);
    route();
});
$('#form-paste').addEventListener('submit', e => {
    e.preventDefault();
    const key = takeKeyFromUrl($('#paste-link').value.trim());
    if (!key) { $('#paste-link').setCustomValidity('?'); $('#paste-link').reportValidity(); return; }
    store.set('key', key);
    store.set('role', null);
    route();
});
$('#paste-link').addEventListener('input', e => e.target.setCustomValidity(''));

$('#btn-role-baby').addEventListener('click', () => { store.set('role', 'baby'); route(); });
$('#btn-role-parent').addEventListener('click', () => { store.set('role', 'parent'); route(); });
$('#btn-role-unpair').addEventListener('click', () => {
    if (!confirm(t('unpairConfirm'))) return;
    store.set('key', null);
    store.set('role', null);
    route();
});
$('#btn-start-switch').addEventListener('click', () => { store.set('role', null); route(); });
$('#btn-start-add').addEventListener('click', () => showPairSheet(store.get('key')));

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
