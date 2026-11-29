// Push test: the server pushes to parent phones whose page is closed. This test plays the push
// service with a local receiver and decrypts what arrives, as a browser would.
//
// Needs the app started with
//   PUSH_EXTRA_ORIGINS=http://127.0.0.1:3999 PUSH_WATCH_MS=1000 PUSH_LOST_MS=4000
// (real subscriptions must point at a known push service; the short times keep the test fast).
// Env: BASE, CHROMIUM, PUSH_RECEIVER_PORT (default 3999).
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import ece from 'http_ece';
import { cryWav, storeOf, createFamily } from './helpers.mjs';

const BASE = process.env.BASE || 'http://localhost:3000';
const PORT = Number(process.env.PUSH_RECEIVER_PORT || 3999);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = (...a) => console.log('✓', ...a);
const sha256 = s => createHash('sha256').update(s).digest('hex');
const api = (path, body) => fetch(`${BASE}${path}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });

// ---- A browser's push subscription, and the push service that delivers to it ----
const ecdh = createECDH('prime256v1');
ecdh.generateKeys();
const authSecret = randomBytes(16).toString('base64url');
const sub = (path = 'a') => ({
    endpoint: `http://127.0.0.1:${PORT}/push/${path}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: authSecret },
});
const received = [];
const receiver = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        let msg = null;
        try { msg = JSON.parse(ece.decrypt(Buffer.concat(chunks), { version: 'aes128gcm', privateKey: ecdh, authSecret }).toString()); } catch { /* bad */ }
        received.push({ path: req.url, headers: req.headers, msg, at: Date.now() });
        res.writeHead(201).end();
    });
}).listen(PORT, '127.0.0.1');
const kinds = () => received.map(r => r.msg?.k);
async function waitFor(kind, timeout, after = 0) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
        const hit = received.find(r => r.msg?.k === kind && r.at >= after);
        if (hit) return hit;
        await sleep(200);
    }
    throw new Error(`no "${kind}" push within ${timeout} ms (got: ${kinds().join(', ') || 'nothing'})`);
}

const browser = await chromium.launch({
    // The full browser, not Playwright's default headless shell, which has no notifications.
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : { channel: 'chromium' }),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${cryWav()}`,
        '--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});
const phone = async () => (await browser.newContext({ permissions: ['microphone', 'camera'], locale: 'en-US' })).newPage();

try {
    // ---- Who may subscribe, and where to ----
    const { publicKey } = await (await fetch(`${BASE}/api/push/key`)).json();
    assert.match(publicKey, /^[A-Za-z0-9_-]{87}$/);

    const baby = await phone();
    await baby.goto(BASE);
    await createFamily(baby, 'baby');
    const family = await storeOf(baby);
    const auth = sha256(`babyphone-room:${family.key}`);

    for (const endpoint of ['https://evil.example/x', 'http://169.254.169.254/latest', 'https://fcm.googleapis.com.evil.example/x', 'https://fcm.googleapis.com:8443/x', 'file:///etc/passwd']) {
        const r = await api('/api/push/subscribe', { auth, device: 'parentphone1', sub: { ...sub(), endpoint } });
        assert.equal(r.status, 400, endpoint);
    }
    assert.equal((await api('/api/push/subscribe', { auth: 'x', device: 'parentphone1', sub: sub() })).status, 400);
    assert.equal((await api('/api/push/subscribe', { auth, device: 'parentphone1', sub: sub() })).status, 204);
    // A second phone that wants no push for every sound, only crying, calls and "offline".
    assert.equal((await api('/api/push/subscribe', { auth, device: 'parentphone9', sub: sub('quiet'), quiet: true })).status, 204);
    step('subscriptions only to known push services (no requests to arbitrary addresses)');

    // ---- Sound and the child's call ----
    const noise = await waitFor('noise', 40000);
    assert.match(noise.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    assert.equal(noise.headers.urgency, 'high');
    assert.equal(noise.headers.topic, 'noise');
    assert.equal(noise.headers['content-encoding'], 'aes128gcm');
    step('sound → encrypted push (aes128gcm, VAPID-signed, urgent)');

    const cry = await waitFor('cry', 15000);
    assert.equal(cry.headers.topic, 'cry');
    step('crying → its own "crying" push');

    await sleep(16000);  // the cry repeats every ~15 s
    assert.equal(received.filter(r => r.msg?.k === 'noise' && r.path === '/push/a').length, 1, 'one push per minute at most during a long cry');
    assert.equal(received.filter(r => r.msg?.k === 'cry' && r.path === '/push/a').length, 1, 'and one "crying" push');
    const quiet = received.filter(r => r.path === '/push/quiet').map(r => r.msg?.k);
    assert.ok(quiet.includes('cry') && !quiet.includes('noise'), `a "quiet" phone gets crying but not every sound (${quiet})`);
    step('a long cry gives one push, not one per sob; "quiet" phones only hear about crying');

    await baby.click('#kid-call');
    await waitFor('call', 5000);
    step("the child's heart → push");

    // ---- The baby station goes away, then comes back ----
    let t = Date.now();
    await baby.close();
    await waitFor('lost', 15000, t);
    step(`baby station gone → "offline" push after ${((Date.now() - t) / 1000).toFixed(1)} s`);

    const baby2 = await phone();
    await baby2.goto(BASE);
    await baby2.evaluate(s => localStorage.setItem('babyphone.v1', JSON.stringify(s)), family);   // the same phone, reopened
    await baby2.reload();
    t = Date.now();
    await baby2.click('#btn-start');
    await waitFor('back', 15000, t);
    step('baby station back → "back online" push');

    // ---- Stopped on purpose: no alarm ----
    await baby2.evaluate(() => document.querySelector('#baby-sheet').showModal());
    t = Date.now();
    await baby2.click('#btn-baby-stop');
    await sleep(8000);
    assert.equal(received.filter(r => r.msg?.k === 'lost' && r.at >= t).length, 0, 'no "offline" push after stopping on purpose');
    step('baby station stopped on purpose → no "offline" push');

    // ---- Unsubscribing, and a retired room ----
    assert.equal((await api('/api/push/unsubscribe', { auth, endpoint: sub().endpoint })).status, 204);
    assert.equal((await api('/api/push/subscribe', { auth, device: 'parentphone2', sub: sub('b') })).status, 204);
    assert.equal((await api('/api/retire', { auth })).status, 204);
    assert.equal((await api('/api/push/notify', { auth, kind: 'call' })).status, 410, 'a retired room takes no pushes');
    assert.equal((await api('/api/push/subscribe', { auth, device: 'parentphone2', sub: sub('b') })).status, 410);
    await sleep(1500);
    assert.equal(received.filter(r => r.path === '/push/b').length, 0, 'nothing for a retired room');
    step('unsubscribe works; a retired room drops its subscriptions and takes no new ones');

    // ---- The service worker turns a push into a notification ----
    const swCtx = await browser.newContext({ permissions: ['notifications'], locale: 'en-US' });
    const page = await swCtx.newPage();
    await page.goto(BASE);
    await page.evaluate(() => navigator.serviceWorker.ready);
    const cdp = await swCtx.newCDPSession(page);
    const registered = new Promise(resolve => cdp.on('ServiceWorker.workerRegistrationUpdated', e => {
        const r = e.registrations.find(x => !x.isDeleted && x.scopeURL.startsWith(BASE));
        if (r) resolve(r);
    }));
    await cdp.send('ServiceWorker.enable');
    const { registrationId } = await registered;
    const deliver = msg => cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(BASE).origin, registrationId, data: JSON.stringify(msg) });
    const shown = () => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => ({ title: n.title, tag: n.tag, urgent: n.requireInteraction })));
    // No babyphone page open: the notification stays, and an "offline" one insists.
    await page.goto('about:blank');
    await deliver({ k: 'lost', t: Date.now() });
    await sleep(1000);
    await page.goto(BASE);
    let offline = [];
    for (let i = 0; i < 25 && !offline.length; i++) { offline = await shown(); if (!offline.length) await sleep(200); }
    assert.deepEqual(offline, [{ title: 'Baby station offline', tag: 'bp-lost', urgent: true }], JSON.stringify(offline));
    // With the page open, the page alarms itself: "back" clears "offline" and leaves nothing behind.
    await deliver({ k: 'back', t: Date.now() });
    await sleep(1000);
    assert.deepEqual(await shown(), [], 'nothing left while the app is open');
    step('service worker: an "offline" notification that stays until seen; silent while the app is open');

    console.log('\nAll push checks passed.');
} catch (e) {
    console.error('\n✗', e.message);
    process.exitCode = 1;
} finally {
    await browser.close();
    receiver.close();
}
