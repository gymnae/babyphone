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
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { pair, storeOf, cryWav, askToJoin, request } from './helpers.mjs';

const BASE = process.env.BASE || 'http://localhost:3000';
const SHOTS = process.env.SCREENSHOTS;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = (...a) => console.log('✓', ...a);
const shot = (page, name) => SHOTS ? page.screenshot({ path: join(SHOTS, `${name}.png`) }) : null;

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
    pages.push([name, page]);
    page.on('pageerror', e => console.error(`[${name}]`, e.message));
    // Any Content-Security-Policy violation fails the test: the policy must fit the app exactly.
    page.on('console', m => { if (/Content Security Policy|Refused to/i.test(m.text())) cspViolations.push(`[${name}] ${m.text()}`); });
    return page;
};
const cspViolations = [];
const pages = [];          // [name, page]: for the screenshots when something fails
const alarmKind = page => page.evaluate(() => { const a = document.querySelector('#alarm'); return a.hidden ? null : a.dataset.kind; });

try {
    // First set-up: the baby phone creates the family and shows the code for the second device
    // right away (step 2 of 2); the parent phone scans it, both show the same numbers, allowed.
    const baby = await phone('baby');
    await baby.goto(BASE);
    await baby.evaluate(() => localStorage.setItem('babyphone.debug', '1'));
    await shot(baby, 'setup');
    await baby.click('#btn-create');
    await shot(baby, 'role');
    await baby.click('#btn-role-baby');
    await baby.waitForSelector('#screen-connect:not([hidden]) #pair-qr[data-link]');
    assert.match(await baby.textContent('#pair-text-code'), /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/, 'a code to type, for devices without a camera');
    await shot(baby, 'connect');

    const parent = await phone('parent');
    const link = await baby.$eval('#pair-qr', el => el.dataset.link);
    const code = await askToJoin(parent, link, 'Parent phone');
    await shot(parent, 'join-code');
    assert.equal((await request(baby)).code, code, 'both phones show the same numbers');
    await baby.click('#btn-pair-allow');
    await parent.waitForSelector('#screen-role:not([hidden]) #role-joined:not([hidden])', { timeout: 15000 });
    assert.equal(await parent.isVisible('#btn-role-parent .badge'), true, 'the parent role is suggested, the family has a baby station');
    assert.equal(await parent.isVisible('#btn-role-baby .badge'), false);
    await shot(parent, 'role-joined');
    // The "Done" button starts the baby station: no extra screen.
    assert.equal(await baby.textContent('#btn-pair-done'), 'Start baby station');
    await baby.click('#btn-pair-done');
    await baby.waitForSelector('#screen-baby:not([hidden])');
    const [bs, ps] = [await storeOf(baby), await storeOf(parent)];
    assert.equal(ps.key, bs.key, 'the parent phone got the family key');
    assert.ok(ps.members[bs.device] && bs.members[ps.device], 'each knows the other device');
    await parent.evaluate(() => localStorage.setItem('babyphone.debug', '1'));
    await parent.click('#btn-role-parent');       // starts right away
    await parent.waitForSelector('#screen-parent:not([hidden])');
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state !== 'waiting', null, { timeout: 20000 });
    step('first set-up: create, role, second device in the same flow (same numbers, allowed), each starts with one tap');

    const e2ee = await baby.evaluate(() => window.__babyphone.link.room.isE2EEEnabled);
    assert.equal(e2ee, true, 'end-to-end encryption is on');
    step('end-to-end encryption on');

    // Voice activation: quiet first (mic muted), then the cry opens the gate.
    const micMuted = () => baby.evaluate(() => window.__babyphone.link.room.localParticipant
        .getTrackPublication(LivekitClient.Track.Source.Microphone)?.isMuted);
    await parent.waitForFunction(() => document.querySelector('#hero').dataset.state === 'quiet', null, { timeout: 10000 });
    assert.equal(await micMuted(), true, 'mic muted while quiet');
    // 'cry' follows 'sound' about a second later: the test file sounds like crying.
    await parent.waitForFunction(() => ['sound', 'cry'].includes(document.querySelector('#hero').dataset.state), null, { timeout: 15000 });
    assert.equal(await micMuted(), false, 'mic sending while loud');
    assert.ok(await parent.$$eval('#tl-track i', l => l.length) >= 1, 'sound shows in the history');
    step('voice activation: muted while quiet, sending on sound');

    // Same network: the parent station connects straight to the baby station, and the family
    // room stops sending it the baby's sound (it comes directly now).
    await parent.waitForFunction(() => {
        const l = window.__parent.link;
        return l.anyDirect() && document.querySelector('#link-chip').dataset.direct === 'true';
    }, null, { timeout: 15000 });
    const viaRoom = await parent.evaluate(() => [...window.__parent.link.room.remoteParticipants.values()]
        .flatMap(p => [...p.trackPublications.values()]).filter(pub => pub.isSubscribed).length);
    assert.equal(viaRoom, 0, 'nothing comes through the server while connected directly');
    assert.equal(await baby.evaluate(() => window.__babyphone.link.anyDirect()), true);
    step('direct connection on the same network; the server sends no media then');

    // The meter: ten lights, how loud it is above the room's background, and the gate's mark.
    await parent.waitForFunction(() => document.querySelectorAll('#meter .led.on').length >= 7
        && ['loud', 'veryloud'].includes(document.querySelector('#hero').dataset.band), null, { timeout: 10000 });
    const meterNow = await parent.evaluate(() => ({ band: document.querySelector('#hero').dataset.band, mark: !document.querySelector('#meter .meter-mark').hidden }));
    assert.ok(['loud', 'veryloud'].includes(meterNow.band), `the cry shows as loud (${meterNow.band})`);
    assert.ok(meterNow.mark, 'the meter marks where the baby station starts sending');
    step(`sound meter: ${meterNow.band}, with the sensitivity mark`);

    // Crying: full-screen alarm on the parent, which stays until answered.
    await parent.waitForFunction(() => !document.querySelector('#alarm').hidden && document.querySelector('#alarm').dataset.kind === 'cry', null, { timeout: 15000 });
    assert.equal(await parent.evaluate(() => document.querySelector('#hero').dataset.state), 'cry');
    assert.match(await parent.title(), /crying/);
    await sleep(700);
    await shot(parent, 'parent-cry');
    await parent.click('#alarm-actions button:last-child');     // "I'm on my way"
    assert.equal(await alarmKind(parent), null);
    assert.equal(await parent.title(), 'Babyphone');
    // For the rest of this test the cry would keep coming back: turn the alarm off (a setting).
    await parent.click('#btn-parent-menu');
    await parent.click('#opt-cry');
    await parent.keyboard.press('Escape');
    step('crying detected on the baby station → full-screen alarm on the parent, answered');

    // The detector itself, on the baby station: a baby's pitch counts, rumble and a deep voice do not.
    const detector = await baby.evaluate(async () => {
        const { NoiseGate, audioCtx } = await import('/js/sound.js');
        const c = audioCtx();
        const gateFor = node => { const d = c.createMediaStreamDestination(); node.connect(d); const g = new NoiseGate(d.stream.getAudioTracks()[0]); g.cried = 0; g.onCry = () => g.cried++; return g; };
        const loud = 0.12;        // loud (about -21 dBFS), but below "screaming", which counts without the pitch check
        // Brown noise: as loud as crying, but no pitch.
        const buf = c.createBuffer(1, c.sampleRate * 2, c.sampleRate), d = buf.getChannelData(0);
        let last = 0; for (let i = 0; i < d.length; i++) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; d[i] = last * 1.75; }
        const brown = c.createBufferSource(); brown.buffer = buf; brown.loop = true;
        // An adult's voice, roughly: 120 Hz with its harmonics.
        const voice = c.createOscillator(); voice.type = 'sawtooth'; voice.frequency.value = 120;
        // A baby's cry: 450 Hz, warbling, in bursts with breaths in between.
        const cry = c.createOscillator(); cry.frequency.value = 450;
        const wobble = c.createOscillator(), wobbleGain = c.createGain(); wobble.frequency.value = 5; wobbleGain.gain.value = 60;
        wobble.connect(wobbleGain).connect(cry.frequency);
        const bursts = c.createGain();
        const t0 = c.currentTime + 2;      // 2 s of silence first: the gates learn a quiet room
        bursts.gain.setValueAtTime(0, 0);
        for (let k = 0; k < 4; k++) { bursts.gain.setValueAtTime(loud, t0 + k * 1.3); bursts.gain.setValueAtTime(0, t0 + k * 1.3 + 1); }
        const at = (node, gain) => { const g = c.createGain(); g.gain.setValueAtTime(0, 0); g.gain.setValueAtTime(gain, t0); node.connect(g); return g; };
        const gates = { brown: gateFor(at(brown, 1)), voice: gateFor(at(voice, loud)), cry: gateFor(cry.connect(bursts)) };
        const most = {};
        const watch = setInterval(() => { for (const [k, g] of Object.entries(gates)) most[k] = Math.max(most[k] || 0, ...g.levels); }, 100);
        brown.start(); voice.start(); cry.start(); wobble.start();
        await new Promise(r => setTimeout(r, 6500));
        clearInterval(watch);
        const { ledCount } = await import('/js/meter.js');
        const out = Object.fromEntries(Object.entries(gates).map(([k, g]) => [k, { cried: g.cried, db: Math.round(g.db), leds: ledCount(most[k]) }]));
        Object.values(gates).forEach(g => g.stop());
        [brown, voice, cry, wobble].forEach(n => n.stop());
        return out;
    });
    assert.equal(detector.cry.cried, 1, `a baby's cry counts (${JSON.stringify(detector)})`);
    assert.equal(detector.brown.cried, 0, `rumble does not (${JSON.stringify(detector)})`);
    assert.equal(detector.voice.cried, 0, `a deep voice does not (${JSON.stringify(detector)})`);
    // The meter: as loud as the cry, a voice or rumble stays below "loud"; the cry reaches it.
    assert.ok(detector.cry.leds >= 7, `the cry lights "loud" (${JSON.stringify(detector)})`);
    assert.ok(detector.voice.leds <= 6 && detector.brown.leds <= 6, `talking and rumble stay below "loud" (${JSON.stringify(detector)})`);
    step(`cry detector and meter: cry yes, brown noise (${detector.brown.db} dB) and a deep voice (${detector.voice.db} dB) no`);

    await shot(baby, 'baby-night');
    await sleep(500);
    await shot(parent, 'parent');

    // Listen live
    // (The panel keeps saying "crying" while the baby cries; the button shows live listening.)
    await parent.click('#act-live');
    await parent.waitForFunction(() => document.querySelector('#act-live').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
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

    // Night picture: slower frames on the baby station, red light, brightened view on the parent
    await parent.click('#night-on');
    await baby.waitForFunction(() => {
        const t = window.__babyphone.link.room.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera)?.track;
        return window.__babyphone.settings.night && t && t.mediaStreamTrack.getSettings().frameRate <= 10;
    }, null, { timeout: 10000 });
    await baby.waitForSelector('#red-light-layer:not([hidden])', { state: 'attached', timeout: 5000 });
    await parent.waitForFunction(() => {
        const c = document.querySelector('#baby-night');
        return !c.hidden && c.width > 0 && Number(c.dataset.gain) >= 1;
    }, null, { timeout: 10000 });
    await shot(parent, 'parent-night-picture');
    await parent.click('#red-light');
    await baby.waitForSelector('#red-light-layer[hidden]', { state: 'attached', timeout: 5000 });
    await parent.click('#night-on');
    await parent.waitForSelector('#baby-night[hidden]', { state: 'attached', timeout: 10000 });
    await parent.click('#red-light');
    step('night picture: 8 fps on the baby station, red light, brightened and smoothed on the parent');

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

    // Sleep sound. The baby station's microphone hears its own speaker, so listen to exactly what
    // the speaker gets with two gates like the real one: one relearns as the real one does, one does not.
    await baby.evaluate(async () => {
        const { NoiseGate, audioCtx } = await import('/js/sound.js');
        const n = window.__babyphone.noise, c = audioCtx();
        const mic = c.createMediaStreamDestination();
        n.output().connect(mic);
        const gate = () => { const g = new NoiseGate(mic.stream.getAudioTracks()[0]); g.sensitivity = 0.9; g.opened = 0; g.onOpen = () => g.opened++; return g; };
        const relearning = gate(), naive = gate();
        const onLouder = n.onLouder;
        n.onLouder = ms => { onLouder(ms); relearning.relearn(ms); };
        window.__noiseTest = { relearning, naive, mic };
    });
    await sleep(1500);
    await parent.click('#noise-chips [data-noise=brown]');
    await baby.waitForFunction(() => window.__babyphone.noise.playing && window.__babyphone.noise.color === 'brown', null, { timeout: 5000 });
    await parent.waitForFunction(() => document.querySelector('#noise-chips [data-noise=brown]').getAttribute('aria-pressed') === 'true'
        && /until/.test(document.querySelector('#noise-state').textContent), null, { timeout: 5000 });
    await sleep(9000);   // fade-in and relearning
    const gates = await baby.evaluate(() => { const { relearning, naive } = window.__noiseTest; return { relearning: relearning.opened, naive: naive.opened, floor: relearning.floor, db: relearning.db }; });
    assert.ok(gates.naive > 0, 'the sound is loud enough to open a gate that does not relearn');
    assert.equal(gates.relearning, 0, `the sleep sound does not count as the child (${JSON.stringify(gates)})`);
    // A cry-like tone over the noise still opens it.
    await baby.evaluate(async () => {
        const { audioCtx } = await import('/js/sound.js');
        const c = audioCtx(), o = c.createOscillator(), g = c.createGain();
        o.frequency.value = 450; g.gain.value = 0.3;
        o.connect(g).connect(window.__noiseTest.mic);
        o.start(); o.stop(c.currentTime + 1.5);
    });
    await sleep(2000);
    assert.equal(await baby.evaluate(() => window.__noiseTest.relearning.opened), 1, 'crying over the sleep sound still counts');

    // Octave bands 100-200 Hz vs 1.6-3.2 kHz: equal for pink, 12 dB apart for brown (-3 dB per octave band).
    const tilt = () => baby.evaluate(async () => {
        const a = window.__babyphone.noise.analyser, f = new Float32Array(a.frequencyBinCount), hz = a.context.sampleRate / a.fftSize;
        const band = (lo, hi) => { let e = 0; for (let i = Math.ceil(lo / hz); i < hi / hz; i++) e += 10 ** (f[i] / 10); return 10 * Math.log10(e); };
        let d = 0;
        for (let k = 0; k < 10; k++) { a.getFloatFrequencyData(f); d += band(100, 200) - band(1600, 3200); await new Promise(r => setTimeout(r, 150)); }
        return d / 10;
    });
    const brownTilt = await tilt();
    await parent.click('#noise-chips [data-noise=pink]');
    await baby.waitForFunction(() => window.__babyphone.noise.color === 'pink', null, { timeout: 5000 });
    await sleep(4500);
    const pinkTilt = await tilt();
    assert.ok(brownTilt > 9 && brownTilt < 15, `brown noise: ${brownTilt.toFixed(1)} dB`);
    assert.ok(Math.abs(pinkTilt) < 4.5, `pink noise: ${pinkTilt.toFixed(1)} dB`);
    assert.ok(brownTilt - pinkTilt > 7, 'brown is clearly deeper than pink');

    // Quieter while a parent talks, so the child hears them.
    await parent.click('#act-talk');
    await baby.waitForFunction(() => window.__babyphone.noise.ducked, null, { timeout: 8000 });
    await parent.click('#act-talk');
    await baby.waitForFunction(() => !window.__babyphone.noise.ducked, null, { timeout: 8000 });

    // The timer: "keep playing", then a timer that runs out fades it and tells the parents.
    await parent.click('#noise-timer [data-noise-min="0"]');
    await parent.waitForFunction(() => /turn it off/.test(document.querySelector('#noise-state').textContent), null, { timeout: 5000 });
    assert.equal(await baby.evaluate(() => window.__babyphone.settings.noiseUntil), 0);
    await baby.evaluate(() => { window.__babyphone.settings.noiseUntil = Date.now() - 1; });
    await baby.waitForFunction(() => !window.__babyphone.noise.playing, null, { timeout: 8000 });
    await parent.waitForFunction(() => document.querySelector('#noise-chips [data-noise=off]').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
    await baby.evaluate(() => { const { relearning, naive, mic } = window.__noiseTest; relearning.stop(); naive.stop(); window.__babyphone.noise.output().disconnect(mic); });
    step(`sleep sound: brown (${brownTilt.toFixed(1)} dB tilt) and pink (${pinkTilt.toFixed(1)} dB), not mistaken for the child, quieter while a parent talks, timer`);

    // Devices: a second parent device is added from the first one by typing the code (a laptop
    // without a camera), then removed from the baby station
    const parent2 = await phone('parent2');
    await parent.click('#btn-parent-menu');
    await pair(parent, parent2, 'Grandma', { typed: true, base: BASE });
    await parent.keyboard.press('Escape');
    await parent2.evaluate(() => { localStorage.setItem('babyphone.debug', '1'); localStorage.setItem('babyphone.direct', 'off'); });
    await parent2.click('#btn-role-parent');
    await parent2.waitForFunction(() => ['quiet', 'sound', 'live', 'cry'].includes(document.querySelector('#hero').dataset.state), null, { timeout: 20000 });

    // Live listening and the picture are on demand: never saved on the baby station, and off
    // again when the parent device that asked says goodbye (or has been gone for a minute).
    // (Direct clicks: the fake microphone may be in a crying phase, and the cry alarm on top.)
    const press = (page, sel) => page.$eval(sel, b => b.click());
    await press(parent2, '#act-live');
    await baby.waitForFunction(() => window.__babyphone.settings.mode === 'live', null, { timeout: 10000 });
    await parent2.waitForFunction(() => document.querySelector('#act-live').getAttribute('aria-pressed') === 'true', null, { timeout: 10000 });
    await press(parent2, '#act-cam');
    await baby.waitForFunction(() => window.__babyphone.settings.camera, null, { timeout: 10000 });
    const saved = (await storeOf(baby)).babySettings;
    assert.equal(saved.mode, 'auto', 'live listening is not saved');
    assert.equal(saved.camera, false, 'the picture is not saved');
    // Grandma's laptop has direct connections turned off: everything comes through the server.
    await parent2.waitForFunction(() => { const el = document.querySelector('audio.baby-audio'); return el && !el.paused && el.srcObject?.getAudioTracks().length === 1; }, null, { timeout: 10000 });
    await parent2.waitForFunction(() => document.querySelector('#baby-video').videoWidth > 0, null, { timeout: 10000 });
    assert.equal(await parent2.evaluate(() => window.__parent.link.anyDirect()), false);
    step('without a direct connection: sound and picture through the server');
    await parent2.evaluate(() => window.__parent.link.send('bp.cmd', { c: 'bye' }));
    await baby.waitForFunction(() => window.__babyphone.settings.mode === 'auto' && !window.__babyphone.settings.camera, null, { timeout: 5000 });
    step('live listening and picture: not saved, off when the parent device that asked leaves');
    await baby.evaluate(() => window.dispatchEvent(new Event('family-change')));
    await baby.waitForFunction(() => window.__babyphone.family.online().size === 2, null, { timeout: 15000 });
    await baby.evaluate(() => document.querySelector('#baby-sheet').showModal());
    await baby.evaluate(() => window.dispatchEvent(new Event('family-change')));
    const listed = await baby.$$eval('#baby-sheet [data-devices] .device', els => els.map(e => e.textContent));
    assert.equal(listed.length, 3, `three devices listed: ${listed}`);
    assert.ok(listed.some(t => t.includes('Grandma') && t.includes('Online now')));
    await shot(baby, 'baby-devices');
    step('device list: three devices, a second parent device added by the first with a typed code');

    const p2 = await storeOf(parent2);
    baby.once('dialog', d => d.accept());
    await baby.click(`#baby-sheet .device[data-id="${p2.device}"] button`);
    await parent2.waitForSelector('#screen-gone:not([hidden])', { timeout: 15000 });
    assert.match(await parent2.textContent('#gone-title'), /removed/);
    await baby.waitForFunction(epoch => JSON.parse(localStorage.getItem('babyphone.v1')).epoch === epoch, 1, { timeout: 10000 });
    await parent.waitForFunction(epoch => JSON.parse(localStorage.getItem('babyphone.v1')).epoch === epoch, 1, { timeout: 10000 });
    const [bs2, ps2] = [await storeOf(baby), await storeOf(parent)];
    assert.equal(ps2.key, bs2.key, 'the remaining parent has the new key');
    assert.notEqual(bs2.key, bs.key, 'the key changed');
    assert.ok(!bs2.members[p2.device] && !ps2.members[p2.device], 'Grandma is gone from the lists');
    await baby.waitForFunction(id => !document.querySelector(`#baby-sheet .device[data-id="${id}"]`)
        && document.querySelectorAll('#baby-sheet [data-devices] .device').length === 2, p2.device, { timeout: 5000 });
    await parent.waitForFunction(() => ['quiet', 'sound', 'live', 'cry'].includes(document.querySelector('#hero').dataset.state), null, { timeout: 20000 });
    await baby.waitForFunction(() => window.__babyphone.link.peers('parent').length === 1, null, { timeout: 15000 });
    assert.equal(await alarmKind(parent), null, 'no alarm while the family moved to the new key');
    const oldAuth = await parent2.evaluate(key => import('/js/store.js').then(m => m.roomAuthFor(key)), p2.key);
    const oldToken = await fetch(`${BASE}/api/token`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ auth: oldAuth, role: 'parent', device: p2.device }) });
    assert.equal(oldToken.status, 410, 'the old key gets no token any more');
    await shot(parent2, 'removed');
    step('removing a device: new key for the others without interruption, the removed phone is told, the old key is refused');
    await baby.keyboard.press('Escape');

    // Turning the picture: by hand, and automatically when the phone stands on its head.
    const rot = page => page.evaluate(() => document.documentElement.dataset.rot);
    await baby.evaluate(() => document.querySelector('#hold-lock').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })));
    await baby.click('#baby-sheet [data-rotate="180"]');
    assert.equal(await rot(baby), '180');
    await baby.keyboard.press('Escape');
    await sleep(600);
    await shot(baby, 'baby-upside-down');
    await baby.evaluate(() => document.querySelector('#hold-lock').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })));
    await baby.click('#baby-sheet [data-rotate="auto"]');
    await baby.keyboard.press('Escape');
    assert.equal(await rot(baby), '0');
    const lean = beta => baby.evaluate(b => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: 0, beta: b, gamma: 0 })), beta);
    await lean(-80); await sleep(1400); await lean(-82);
    assert.equal(await rot(baby), '180', 'standing on its head: turned');
    await lean(5); await sleep(1400); await lean(4);
    assert.equal(await rot(baby), '180', 'lying flat: stays as it was');
    await lean(85); await sleep(1400); await lean(84);
    assert.equal(await rot(baby), '0', 'upright again');
    step('screen direction: upside down by hand, and automatically from the tilt sensor');

    // On its side and on a laptop: the layout follows the shape of the screen.
    await baby.setViewportSize({ width: 844, height: 390 });
    await sleep(4500);
    assert.match(await baby.$eval('#sky-art', el => el.getAttribute('viewBox')), /^-280/, 'the sky widens');
    await shot(baby, 'baby-landscape');
    await parent.setViewportSize({ width: 844, height: 390 });
    await sleep(300);
    const sideBySide = async () => parent.evaluate(() => {
        const a = document.querySelector('.p-status').getBoundingClientRect(), b = document.querySelector('.p-cards').getBoundingClientRect();
        return b.left >= a.right - 1 && Math.abs(a.top - b.top) < 40;
    });
    assert.ok(await sideBySide(), 'status and controls side by side on a phone on its side');
    await shot(parent, 'parent-landscape');
    await parent.setViewportSize({ width: 1440, height: 900 });
    await sleep(300);
    assert.ok(await sideBySide(), 'and on a laptop');
    await shot(parent, 'parent-laptop');
    await parent.setViewportSize({ width: 390, height: 844 });
    step('landscape and laptop layouts');

    // The internet goes, the home network stays: the direct connection carries on alone.
    // (Simulated: both leave the family room and may not come back until the end of this step.)
    const cut = page => page.evaluate(() => {
        const l = (window.__parent || window.__babyphone).link;
        l.connect = async () => {};
        return l.room.disconnect(false);
    });
    // After the new key (device removed above) the direct connection is back by now.
    await parent.waitForFunction(() => window.__parent.link.anyDirect(), null, { timeout: 15000 });
    await cut(parent);
    await cut(baby);
    await parent.waitForFunction(() => window.__parent.link.status !== 'connected', null, { timeout: 10000 });
    await sleep(20000);
    assert.equal(await alarmKind(parent), null, 'no connection-lost alarm while connected directly');
    assert.notEqual(await parent.evaluate(() => document.querySelector('#hero').dataset.state), 'lost');
    assert.equal(await parent.evaluate(() => window.__parent.link.anyDirect()), true, 'still connected directly');
    await parent.click('#act-live');
    await baby.waitForFunction(() => window.__babyphone.settings.mode === 'live', null, { timeout: 5000 });
    await parent.click('#act-live');
    await baby.waitForFunction(() => window.__babyphone.settings.mode === 'auto', null, { timeout: 5000 });
    for (const page of [parent, baby]) {
        await page.evaluate(() => { const l = (window.__parent || window.__babyphone).link; delete l.connect; l.connect(); });
    }
    await parent.waitForFunction(() => window.__parent.link.status === 'connected', null, { timeout: 30000 });
    step('internet gone for 20 s: no alarm, controls still work over the direct connection');

    // A new device that cannot connect says why, instead of waiting forever.
    const guest = await phone('guest');
    await guest.route('**/api/token', r => r.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"RATE_LIMITED"}' }));
    await guest.goto(`${BASE}/#join=ABCD-EFGH-JKMN`);
    await guest.waitForSelector('#screen-join:not([hidden])');
    await guest.click('#btn-join');
    await guest.waitForFunction(() => /Too many tries/.test(document.querySelector('#join-status').textContent), null, { timeout: 10000 });
    // LiveKit unreachable (a network that blocks it): said so, with LiveKit's own words for the admin.
    await guest.unroute('**/api/token');
    await guest.route('**/api/token', async r => {
        const real = await (await r.fetch()).json();
        await r.fulfill({ json: { ...real, token: 'not.a.token' } });     // LiveKit refuses it
    });
    await guest.waitForFunction(() => /connection server cannot be reached.*\(.+\)/.test(document.querySelector('#join-status').textContent), null, { timeout: 30000 });
    console.log('  ', await guest.textContent('#join-status'));
    await guest.close();
    step('joining: a refused connection is explained on the screen');

    // The other way round: the new device shows its code, a family device reads it and lets it in.
    const tablet = await phone('tablet');
    await tablet.goto(BASE);
    await tablet.click('#btn-have');
    await tablet.waitForSelector('#own-qr[data-link]');
    const ownLink = await tablet.$eval('#own-qr', el => el.dataset.link);
    assert.match(ownLink, /#add=[0-9A-Z]{12}$/);
    // The QR code on the screen reads back as that link (jsQR here: no built-in reader on Linux).
    const svg = await tablet.$eval('#own-qr', el => el.innerHTML);
    const read = await parent.evaluate(async svg => {
        const img = new Image();
        img.src = `data:image/svg+xml,${encodeURIComponent(svg.replace('<svg ', '<svg width="400" height="400" xmlns="http://www.w3.org/2000/svg" '))}`;
        await img.decode();
        return (await import('/js/scan.js')).decodeQr(img, null);
    }, svg);
    assert.equal(read, ownLink, 'the code reads back');
    await parent.evaluate(() => import('/js/ui.js').then(m => m.showPairSheet()));
    await parent.waitForSelector('#pair-qr[data-link]', { state: 'attached' });
    await parent.click('#btn-pair-scan');
    await parent.waitForSelector('#pair-scan:not([hidden])');
    // A family device's code is not a new device's: refused with a hint.
    await parent.fill('#scan-code-input', await parent.$eval('#pair-qr', el => el.dataset.link));
    await parent.click('#form-scan-code [type=submit]');
    await parent.waitForFunction(() => /set up already/.test(document.querySelector('#scan-error').textContent));
    await parent.fill('#scan-code-input', read);
    await parent.click('#form-scan-code [type=submit]');
    const asked = await request(parent);
    await tablet.waitForFunction(() => /^\d{4}$/.test(document.querySelector('#join-code').textContent), null, { timeout: 20000 });
    assert.equal(asked.code, await tablet.textContent('#join-code'), 'both show the same numbers');
    await parent.click('#btn-pair-allow');
    await tablet.waitForSelector('#screen-role:not([hidden]) #role-joined:not([hidden])', { timeout: 15000 });
    assert.equal((await storeOf(tablet)).key, (await storeOf(parent)).key, 'the new device got the family key');
    await parent.click('#btn-pair-done');
    await tablet.close();
    step('the other way round: the new device shows its code, the family device reads it and allows it');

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
    console.error(e.stack.split('\n').find(l => l.includes('e2e.mjs')) || '');
    process.exitCode = 1;
    // What every device showed at that moment, and what the baby station had.
    for (const [name, page] of pages) {
        if (page.isClosed()) continue;
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `fail-${name}.png`) }).catch(() => {});
        const state = await page.evaluate(() => ({
            screen: document.querySelector('.screen:not([hidden])')?.id,
            alarm: document.querySelector('#alarm')?.hidden ? null : document.querySelector('#alarm')?.dataset.kind,
            hero: document.querySelector('#hero')?.dataset.state,
            settings: window.__babyphone && { mode: window.__babyphone.settings.mode, camera: window.__babyphone.settings.camera },
            link: (window.__babyphone || window.__parent)?.link?.status,
        })).catch(err => ({ error: err.message }));
        console.error(`  [${name}]`, JSON.stringify(state));
    }
} finally {
    await browser.close();
}
