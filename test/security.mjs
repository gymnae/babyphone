// Security regression test. Plays an attacker who does NOT have the family key:
//   1. one who only learned the room name (e.g. from a room listing on the shared LiveKit server),
//   2. one who got into the room anyway (a leaked token, or access to the LiveKit API keys),
//      without encryption, and with encryption but the wrong key.
// Neither may talk to the child, control the baby station, fake the "all quiet" status,
// or keep the parent's connection-lost alarm from going off.
//
// Needs the app and a LiveKit dev server (see e2e.mjs). Env: BASE, CHROMIUM,
// LIVEKIT_HTTP_URL (default http://127.0.0.1:7880), LIVEKIT_API_KEY / LIVEKIT_API_SECRET (dev keys).
import { chromium } from 'playwright-core';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const BASE = process.env.BASE || 'http://localhost:3000';
const LK_HTTP = process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880';
const LK_KEY = process.env.LIVEKIT_API_KEY || 'devkey';
const LK_SECRET = process.env.LIVEKIT_API_SECRET || 'secret';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = (...a) => console.log('✓', ...a);
const sha256 = s => createHash('sha256').update(s).digest('hex');
const post = body => fetch(`${BASE}/api/token`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });

const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'],
});
const phone = async () => (await browser.newContext({ permissions: ['microphone', 'camera'], locale: 'en-US' })).newPage();

// An attacker's browser: LiveKit's client without the family key.
async function intruder(token, serverUrl, { wrongKey = false } = {}) {
    const page = await phone();
    await page.goto(`${BASE}/healthz`);
    await page.addScriptTag({ url: `${BASE}/vendor/livekit-client.umd.js` });
    await page.evaluate(async ({ token, serverUrl, wrongKey }) => {
        const opts = {};
        let kp;
        if (wrongKey) {
            kp = new LivekitClient.ExternalE2EEKeyProvider();
            await kp.setKey('babyphone-e2ee:not-the-family-key');
            opts.encryption = { keyProvider: kp, worker: new Worker('/vendor/livekit-client.e2ee.worker.mjs', { type: 'module' }) };
        }
        const room = new LivekitClient.Room(opts);
        if (wrongKey) await room.setE2EEEnabled(true);
        await room.connect(serverUrl, token);
        await room.localParticipant.setMicrophoneEnabled(true);
        window.atk = room;
        window.sendAs = (topic, msg, reliable = true) => room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable, topic });
    }, { token, serverUrl, wrongKey });
    return page;
}

// Everything an attacker would try, in the old message format and in a forged envelope.
async function attack(page, identity) {
    const [role, device] = identity.split('-');
    await page.evaluate(({ role, device }) => {
        const env = m => ({ p: 'bp.cmd', r: 'parent', d: device, s: 'forged', n: Date.now(), t: Date.now(), m });
        const cmd = { c: 'set', s: { camera: true, mode: 'live' } };
        sendAs('bp.cmd', cmd);
        sendAs('bp.cmd', env(cmd));
        sendAs('bp.cmd', { c: 'call', on: true });
    }, { role, device });
}

async function babyHearsIntruder(baby) {
    return baby.evaluate(async () => {
        const els = [...document.querySelectorAll('body > audio')];
        let peak = 0;
        for (const el of els) {
            if (!el.srcObject) continue;
            const ctx = new AudioContext();
            const an = ctx.createAnalyser();
            ctx.createMediaStreamSource(el.srcObject).connect(an);
            const buf = new Float32Array(2048);
            for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 50)); an.getFloatTimeDomainData(buf); for (const v of buf) peak = Math.max(peak, Math.abs(v)); }
        }
        return { elements: els.length, peak, talkWaves: !document.querySelector('#talk-waves').hidden };
    });
}

try {
    // ---- Server: headers and token endpoint ----
    const page = await fetch(`${BASE}/`);
    const csp = page.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    step('security headers (CSP without unsafe-*, no framing)');

    for (const bad of [{}, { auth: 'x'.repeat(64), role: 'baby', device: 'abcdefgh' }, { auth: 'a'.repeat(64), role: 'admin', device: 'abcdefgh' },
        { auth: 'a'.repeat(64), role: 'baby', device: 'AB' }, { auth: ['a'.repeat(64)], role: 'baby', device: 'abcdefgh' }]) {
        assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    }
    const ok = await post({ auth: 'a'.repeat(64), role: 'baby', device: 'abcdefgh' });
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const claims = JSON.parse(Buffer.from((await ok.json()).token.split('.')[1], 'base64url'));
    assert.equal(claims.video.room, `bp-${sha256(`babyphone-room-name:${'a'.repeat(64)}`)}`);
    assert.deepEqual(claims.video.canPublishSources, ['microphone', 'camera']);
    assert.ok(claims.exp - Date.now() / 1000 <= 605, 'token lives at most 10 minutes');
    step('token endpoint: input validation, room = hash of the proof, mic/camera only, 10 min');

    // ---- The family ----
    const baby = await phone();
    await baby.goto(BASE);
    await baby.evaluate(() => localStorage.setItem('babyphone.debug', '1'));
    await baby.click('#btn-create'); await baby.click('#btn-role-baby'); await baby.click('#btn-start');
    const key = await baby.evaluate(() => JSON.parse(localStorage.getItem('babyphone.v1')).key);
    const parent = await phone();
    await parent.goto(`${BASE}/#pair=${key}`); await parent.click('#btn-role-parent'); await parent.click('#btn-start');
    await parent.waitForFunction(() => ['quiet', 'sound'].includes(document.querySelector('#hero').dataset.state), null, { timeout: 20000 });
    await baby.waitForFunction(() => window.__babyphone.link.peers('parent').length === 1, null, { timeout: 15000 });
    step('family paired; the baby station sees exactly one verified parent');

    const roomName = `bp-${sha256(`babyphone-room-name:${sha256(`babyphone-room:${key}`)}`)}`;
    const rooms = await new RoomServiceClient(LK_HTTP, LK_KEY, LK_SECRET).listRooms([roomName]);
    assert.equal(rooms[0]?.maxParticipants, 8, 'room is limited to 8 participants');
    step('room limited to 8 participants');

    // ---- 1. Attacker knows only the room name ----
    const viaName = await post({ auth: roomName.slice(3), role: 'parent', device: 'attacker01' });
    const nameClaims = JSON.parse(Buffer.from((await viaName.json()).token.split('.')[1], 'base64url'));
    assert.notEqual(nameClaims.video.room, roomName, 'a leaked room name must not lead into that room');
    step('a leaked room name does not get a token for that room');

    // ---- 2. Attacker inside the room: no encryption ----
    const mint = async identity => {
        const at = new AccessToken(LK_KEY, LK_SECRET, { identity, ttl: '10m' });
        at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true, canPublishData: true });
        return at.toJwt();
    };
    const serverUrl = await (await post({ auth: 'b'.repeat(64), role: 'baby', device: 'abcdefgh' })).json().then(r => r.serverUrl);
    const plain = await intruder(await mint('parent-intruder1'), serverUrl);
    await sleep(3000);
    await attack(plain, 'parent-intruder1');
    await sleep(2500);
    const heard1 = await babyHearsIntruder(baby);
    assert.equal(heard1.talkWaves, false, 'baby station does not think a parent talks');
    assert.ok(heard1.peak < 0.01, `baby station plays no intruder audio (peak ${heard1.peak})`);
    const s1 = await baby.evaluate(() => window.__babyphone.settings);
    assert.equal(s1.camera, false); assert.equal(s1.mode, 'auto');
    assert.equal(await baby.evaluate(() => window.__babyphone.link.peers('parent').length), 1, 'intruder is not counted as a parent');
    step('unencrypted intruder: no audio to the child, commands ignored, not counted as family');

    // ---- 3. Attacker inside the room: encrypted with the wrong key ----
    const wrong = await intruder(await mint('parent-intruder2'), serverUrl, { wrongKey: true });
    await sleep(3000);
    await attack(wrong, 'parent-intruder2');
    await sleep(2500);
    const heard2 = await babyHearsIntruder(baby);
    assert.equal(heard2.talkWaves, false);
    assert.ok(heard2.peak < 0.01, `no audio with the wrong key (peak ${heard2.peak})`);
    const s2 = await baby.evaluate(() => window.__babyphone.settings);
    assert.equal(s2.camera, false); assert.equal(s2.mode, 'auto');
    step('wrong-key intruder: no audio to the child, commands ignored');

    // ---- 4. Fake "all quiet" while the real baby station is gone ----
    const fakeBaby = await intruder(await mint('baby-intruder3'), serverUrl);
    await fakeBaby.evaluate(() => {
        const state = { l: 0.1, th: 0.5, open: false, gate: false, cam: false, call: null, sky: 'night', set: { mode: 'auto', sens: 0.5, camera: false, clock: { on: false }, light: 'glow', callBtn: true }, bat: null };
        let n = 1e9;
        setInterval(() => {
            sendAs('bp.state', state, false);
            sendAs('bp.state', { p: 'bp.state', r: 'baby', d: 'intruder3', s: 'forged', n: n++, t: Date.now(), m: state }, false);
        }, 500);
    });
    await baby.close();
    const t0 = Date.now();
    await parent.waitForFunction(() => !document.querySelector('#alarm').hidden && document.querySelector('#alarm').dataset.kind === 'lost', null, { timeout: 30000 });
    step(`fake heartbeats ignored: connection-lost alarm after ${((Date.now() - t0) / 1000).toFixed(1)} s`);

    console.log('\nAll security checks passed.');
} catch (e) {
    console.error('\n✗', e.message);
    process.exitCode = 1;
} finally {
    await browser.close();
}
