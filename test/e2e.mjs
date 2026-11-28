// End-to-end test: one baby station and one parent station in two headless Chromium contexts.
//
// Needs a running app and LiveKit server:
//   docker run --rm --network host livekit/livekit-server --dev --bind 0.0.0.0
//   npm start
//   npm test
//
// Env: BASE (default http://localhost:3000), CHROMIUM (path to a Chromium binary; default:
// Playwright's own), SCREENSHOTS (a folder to save screenshots to, optional).
import { chromium } from 'playwright-core';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const BASE = process.env.BASE || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOTS;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = (...a) => console.log('✓', ...a);
const shot = (page, name) => SHOTS ? page.screenshot({ path: join(SHOTS, `${name}.png`) }) : null;

// A cry-like test signal: 12 s of quiet room hiss, then warbling tones of 1.5 s and 1.2 s, repeated.
function cryWav() {
    const sr = 48000, samples = [];
    const seg = (sec, f = 0, amp = 0) => {
        for (let i = 0; i < sr * sec; i++) {
            const t = i / sr;
            let v = (Math.random() * 2 - 1) * 0.002;
            if (f) v += amp * Math.sin(2 * Math.PI * (f + 60 * Math.sin(2 * Math.PI * 5 * t)) * t) * Math.min(1, t * 10, (sec - t) * 10);
            samples.push(v);
        }
    };
    for (let i = 0; i < 8; i++) { seg(12); seg(1.5, 450, 0.3); seg(0.3); seg(1.2, 500, 0.3); }
    const buf = Buffer.alloc(44 + samples.length * 2);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
    samples.forEach((v, i) => buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
    const file = join(mkdtempSync(join(tmpdir(), 'babyphone-')), 'cry.wav');
    writeFileSync(file, buf);
    return file;
}

const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || undefined,
    args: [
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${cryWav()}`,
        '--autoplay-policy=no-user-gesture-required', '--no-sandbox',
    ],
});
const phone = async name => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, permissions: ['microphone', 'camera'], locale: 'en-US' });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.error(`[${name}]`, e.message));
    // Any Content-Security-Policy violation fails the test: the policy must fit the app exactly.
    page.on('console', m => { if (/Content Security Policy|Refused to/i.test(m.text())) cspViolations.push(`[${name}] ${m.text()}`); });
    return page;
};
const cspViolations = [];
const alarmKind = page => page.evaluate(() => { const a = document.querySelector('#alarm'); return a.hidden ? null : a.dataset.kind; });

try {
    // Pair: the baby phone creates the key, the parent phone opens the pairing link.
    const baby = await phone('baby');
    await baby.goto(BASE);
    await baby.evaluate(() => localStorage.setItem('babyphone.debug', '1'));
    await shot(baby, 'setup');
    await baby.click('#btn-create');
    await shot(baby, 'role');
    await baby.click('#btn-role-baby');
    const key = await baby.evaluate(() => JSON.parse(localStorage.getItem('babyphone.v1')).key);
    await baby.click('#btn-start');
    await baby.waitForSelector('#screen-baby:not([hidden])');

    const parent = await phone('parent');
    await parent.goto(`${BASE}/#pair=${key}`);
    await parent.click('#btn-role-parent');
    await parent.click('#btn-start');
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state !== 'waiting', null, { timeout: 20000 });
    step('paired and connected');

    const e2ee = await baby.evaluate(() => window.__babyphone.link.room.isE2EEEnabled);
    assert.equal(e2ee, true, 'end-to-end encryption is on');
    step('end-to-end encryption on');

    // Voice activation: quiet first (mic muted), then the cry opens the gate.
    const micMuted = () => baby.evaluate(() => window.__babyphone.link.room.localParticipant
        .getTrackPublication(LivekitClient.Track.Source.Microphone)?.isMuted);
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state === 'quiet', null, { timeout: 10000 });
    assert.equal(await micMuted(), true, 'mic muted while quiet');
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state === 'sound', null, { timeout: 15000 });
    assert.equal(await micMuted(), false, 'mic sending while loud');
    assert.ok(await parent.$$eval('#tl-track i', l => l.length) >= 1, 'sound shows in the history');
    step('voice activation: muted while quiet, sending on sound');
    await shot(baby, 'baby-night');
    await sleep(500);
    await shot(parent, 'parent');

    // Listen live
    await parent.click('#act-live');
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state === 'live', null, { timeout: 5000 });
    const audio = await parent.$eval('audio.baby-audio', el => !el.paused && el.srcObject?.getAudioTracks().length === 1);
    assert.ok(audio, 'baby audio plays on the parent');
    await parent.click('#act-live');
    step('listen live');

    // Picture on demand
    await parent.click('#act-cam');
    await parent.waitForFunction(() => document.querySelector('#baby-video').videoWidth > 0, null, { timeout: 10000 });
    step('picture on demand');
    await sleep(1000);
    await shot(parent, 'parent-picture');

    // Two-way video call
    await parent.click('#act-call');
    await baby.waitForFunction(() => document.querySelector('#baby-call-video').videoWidth > 0, null, { timeout: 10000 });
    await parent.click('#act-call');
    await baby.waitForSelector('#baby-call[hidden]', { state: 'attached', timeout: 10000 });
    await parent.click('#act-cam');
    step('video call both ways');

    // Talk back
    await parent.click('#act-talk');
    await baby.waitForSelector('#talk-waves:not([hidden])', { state: 'attached', timeout: 10000 });
    await parent.click('#act-talk');
    step('talk back');

    // Wake-up clock: "sun now"
    await parent.click('#kid-nap-clear');
    await baby.waitForFunction(() => document.querySelector('#sky').dataset.phase === 'wake', null, { timeout: 5000 });
    step('wake-up clock');
    await sleep(4500);
    await shot(baby, 'baby-wake');

    // The child presses the heart
    await baby.click('#kid-call');
    await parent.waitForFunction(() => !document.querySelector('#alarm').hidden && document.querySelector('#alarm').dataset.kind === 'call', null, { timeout: 5000 });
    await shot(parent, 'parent-kid-call');
    await parent.click('#alarm-actions button:last-child');
    step('child calls the parent');

    // Power nap alarm (shortened)
    await parent.click('#nap-chips [data-min="20"]');
    await parent.evaluate(async () => { (await import('/js/store.js')).store.set('napUntil', Date.now() + 1500); });
    await parent.waitForFunction(() => !document.querySelector('#alarm').hidden && document.querySelector('#alarm').dataset.kind === 'nap', null, { timeout: 5000 });
    await shot(parent, 'parent-nap-alarm');
    await parent.click('#alarm-actions .btn-primary');
    step('power nap alarm');

    // Settings reach the baby station
    await parent.$eval('#sens', el => { el.value = '0.9'; el.dispatchEvent(new Event('change')); });
    await sleep(1500);
    assert.equal(await baby.evaluate(() => window.__babyphone.settings.sens), 0.9);
    step('settings sync');

    // The baby station disappears: alarm within ~15 s
    await baby.close();
    const t0 = Date.now();
    await parent.waitForFunction(() => !document.querySelector('#alarm').hidden && document.querySelector('#alarm').dataset.kind === 'lost', null, { timeout: 30000 });
    assert.equal(await alarmKind(parent), 'lost');
    step(`connection-lost alarm after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await shot(parent, 'parent-lost');

    assert.deepEqual(cspViolations, [], 'no Content-Security-Policy violations');
    step('no Content-Security-Policy violations');

    console.log('\nAll checks passed.');
} catch (e) {
    console.error('\n✗', e.message);
    process.exitCode = 1;
} finally {
    await browser.close();
}
