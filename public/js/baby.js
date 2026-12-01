// Baby station: listens, sends sound only when it is loud (or when a parent asks), shows the
// wake-up sky, plays the parents' voice and face, and lets the child "call" with the heart.
import { Link, keepAwake } from './link.js';
import { NoiseGate, unlockAudio, chime } from './sound.js';
import { skyPhase } from './sky.js';
import { store } from './store.js';
import { t } from './i18n.js';
import { $, showScreen, openSheet, showPairSheet, toast, wireDevices, showGone } from './ui.js';
import { Family } from './family.js';
import { askPush, pausePush } from './push.js';
import { NoisePlayer, NOISE_COLORS } from './noise.js';
import { permissionState } from './permissions.js';

const DEFAULTS = {
    mode: 'auto',          // auto: voice activated | live: always sending
    sens: 0.5,
    camera: false,
    facing: 'user',        // the screen faces the bed, so the front camera does too
    clock: { on: false, sleep: '19:00', wake: '06:30' },
    nap: 0,                // timestamp: sun at this time (a nap), 0 = none
    light: 'glow',         // glow | dark
    callBtn: true,
    night: false,          // night picture: slower frames, longer exposure
    redLight: true,        // dim red screen light while the night picture is on
    noise: 'off',          // sleep sound: off | pink | brown
    noiseVol: 0.4,
    noiseMin: 60,          // fades out after this many minutes, 0 = keeps playing
    noiseUntil: 0,         // timestamp, set here when the sound starts (0 = no end)
};
const NOISE_TIMERS = [0, 30, 60, 120];

let link, family, gate, rawMic, micPub, settings, battery = null;
let callFrom = null;       // identity of the parent in a video call with us
const parentFlags = new Map();   // parent identity → { talk, call }, from its hellos (direct connections)
const directAudio = new Map();   // parent identity → <audio> playing it over the direct connection
let ringingUntil = 0;
const audioEls = new Map();
// Our own sleep sound reaches our own microphone: the gate takes it as background.
const noise = new NoisePlayer({ onLouder: ms => gate?.relearn(ms) });

// Live listening and the picture are on demand: never saved, so a restart starts quiet and dark.
function saveSettings() { store.set('babySettings', { ...settings, mode: 'auto', camera: false }); }

// Who asked for live listening and the picture. When all of them have been gone for a minute
// (or said goodbye), they go off again: nobody is listening or watching any more.
const ON_DEMAND = { mode: { on: 'live', off: 'auto' }, camera: { on: true, off: false } };
const RELEASE_AFTER_MS = 60_000;
const askedBy = { mode: new Set(), camera: new Set() };
const goneSince = { mode: 0, camera: 0 };

function noteAskers(patch, who) {
    for (const k of Object.keys(ON_DEMAND)) {
        if (settings[k] !== ON_DEMAND[k].on) askedBy[k].clear();
        else if (who && patch[k] === ON_DEMAND[k].on) { askedBy[k].add(who); goneSince[k] = 0; }
    }
}

function releaseOnDemand(left = null) {
    const here = new Set(link?.peers('parent').map(p => p.identity));
    const patch = {};
    for (const k of Object.keys(ON_DEMAND)) {
        if (left) askedBy[k].delete(left);
        if (settings[k] !== ON_DEMAND[k].on) continue;
        if ([...askedBy[k]].some(who => here.has(who))) { goneSince[k] = 0; continue; }
        goneSince[k] ||= Date.now();
        if (!askedBy[k].size || Date.now() - goneSince[k] >= RELEASE_AFTER_MS) patch[k] = ON_DEMAND[k].off;
    }
    if (Object.keys(patch).length) changeSettings(patch);
}

function mergeSettings(patch) {
    const s = { ...settings };
    if (patch.mode === 'auto' || patch.mode === 'live') s.mode = patch.mode;
    if (typeof patch.sens === 'number') s.sens = Math.min(1, Math.max(0, patch.sens));
    if (typeof patch.camera === 'boolean') s.camera = patch.camera;
    if (patch.facing === 'user' || patch.facing === 'environment') s.facing = patch.facing;
    if (patch.clock && typeof patch.clock === 'object') {
        const hhmm = v => (/^\d{2}:\d{2}$/.test(v) ? v : undefined);
        s.clock = {
            on: typeof patch.clock.on === 'boolean' ? patch.clock.on : s.clock.on,
            sleep: hhmm(patch.clock.sleep) ?? s.clock.sleep,
            wake: hhmm(patch.clock.wake) ?? s.clock.wake,
        };
    }
    if (typeof patch.nap === 'number' && patch.nap >= 0) s.nap = patch.nap;
    if (patch.light === 'glow' || patch.light === 'dark') s.light = patch.light;
    if (typeof patch.callBtn === 'boolean') s.callBtn = patch.callBtn;
    if (typeof patch.night === 'boolean') s.night = patch.night;
    if (typeof patch.redLight === 'boolean') s.redLight = patch.redLight;
    if (patch.noise === 'off' || NOISE_COLORS.includes(patch.noise)) s.noise = patch.noise;
    if (Number.isFinite(patch.noiseVol)) s.noiseVol = Math.min(1, Math.max(0.05, patch.noiseVol));
    if (NOISE_TIMERS.includes(patch.noiseMin)) s.noiseMin = patch.noiseMin;
    // The timer runs from when the sound starts, or from when it is changed.
    if (s.noise === 'off') s.noiseUntil = 0;
    else if (settings.noise === 'off' || NOISE_TIMERS.includes(patch.noiseMin)) {
        s.noiseUntil = s.noiseMin ? Date.now() + s.noiseMin * 60_000 : 0;
    }
    return s;
}

export async function startBaby(key) {
    settings = { ...DEFAULTS, ...store.get('babySettings', {}), mode: 'auto', camera: false };
    settings.clock = { ...DEFAULTS.clock, ...settings.clock };

    if (!Link.supported()) throw new Error('noE2EE');
    unlockAudio();
    await acquireMic({ askCamera: true });

    family = new Family({ onRekey: newKey => switchLink(newKey), onRemoved: kind => leave(kind) });
    link = makeLink(key);

    showScreen('screen-baby');
    keepAwake();
    fitSky();
    navigator.getBattery?.().then(b => { battery = b; }).catch(() => {});
    wireBabyUi();
    wireDevices(family);
    renderSky();
    setInterval(renderSky, 15_000);
    applyNoise();
    setInterval(noiseTimer, 5_000);
    setInterval(sendState, 500);
    setInterval(releaseOnDemand, 5_000);

    // For tests and debugging only: localStorage['babyphone.debug'] = '1'.
    if (localStorage.getItem('babyphone.debug') === '1') {
        window.__babyphone = { get gate() { return gate; }, get link() { return link; }, get settings() { return settings; }, get family() { return family; }, noise };
    }
    await link.start();
}

function makeLink(key) {
    const l = new Link({ key, role: 'baby' });
    // Direct connections send a copy of what the family room gets (see link.js).
    l.setMedia({
        audio: () => rawMic ? { track: rawMic, on: shouldSend() } : null,
        video: () => {
            if (!(settings.camera || callFrom)) return null;
            if (!l.connected) return undefined;          // the camera belongs to the room: keep the copy
            const pub = l.room.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
            return pub?.track && !pub.isMuted ? { track: pub.track.mediaStreamTrack, on: true } : null;
        },
    });
    l.on('connected', onConnected)
        .on('status', renderStatus)
        .on('direct', onDirect)
        .on('data', onData)
        .on('track', onTrack)
        .on('muted', updateParentMedia)
        .on('participants', onParticipants)
        .on('encryption-error', () => toast(t('keyMismatch'), 8000))
        .on('clock-skew', () => toast(t('clockSkew'), 8000))
        .on('retired', () => leave('retired'))
        .on('rejected', (p, why) => console.warn('ignored', p.identity, why));
    family.attach(l);
    return l;
}

// A device was removed: the family moved to a new key, and so do we, without stopping.
async function switchLink(key) {
    const old = link;
    micPub = null;
    callFrom = null;
    link = makeLink(key);
    await old.stop();
    await link.start();
}

async function leave(kind) {
    noise.stop(0);
    await link.stop();
    rawMic?.stop();
    showGone(kind);
}

// ---------- Microphone and the noise gate ----------
const MIC = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };

/**
 * askCamera: at start, ask for the camera in the same question as the microphone, so a parent
 * turning the picture on later does not leave a question on the baby's screen that nobody
 * answers. The camera itself is stopped right away. No camera, or "no" for it: sound only.
 */
async function acquireMic({ askCamera = false } = {}) {
    let stream = null;
    if (askCamera && await permissionState('camera') !== 'granted') {
        stream = await navigator.mediaDevices.getUserMedia({ audio: MIC, video: true }).catch(() => null);
        stream?.getVideoTracks().forEach(tr => tr.stop());
    }
    try {
        stream ||= await navigator.mediaDevices.getUserMedia({ audio: MIC });
        rawMic = stream.getAudioTracks()[0];
    } catch (e) {
        throw new Error('needMic');
    }
    gate?.stop();
    gate = new NoiseGate(rawMic, {
        onOpen: () => {
            applyGate();
            if (settings.mode !== 'auto') return;
            link?.send('bp.event', { e: 'noise' });
            if (link?.auth) askPush(link.auth, 'noise');    // for parent phones in the background
        },
        onClose: () => { applyGate(); if (settings.mode === 'auto') link?.send('bp.event', { e: 'quiet' }); },
        // Crying is reported in every mode: it is the one sound parents must not miss.
        onCry: () => {
            link?.send('bp.event', { e: 'cry' });
            if (link?.auth) askPush(link.auth, 'cry');
            sendState();
        },
        onCalm: () => { link?.send('bp.event', { e: 'calm' }); sendState(); },
    });
    gate.sensitivity = settings.sens;
    // The system can take the microphone away (a phone call): get it back.
    rawMic.addEventListener('ended', async () => {
        try {
            await acquireMic();
            if (micPub?.track) await link.room.localParticipant.unpublishTrack(micPub.track, true);
            micPub = null;
            if (link.connected) await publishMic();
        } catch (e) { console.warn('mic lost', e); }
    });
}

async function publishMic() {
    const lp = link.room.localParticipant;
    if (micPub && lp.trackPublications.has(micPub.trackSid)) return;
    // Publish a copy: muting it must not silence what the noise gate listens to.
    micPub = await lp.publishTrack(rawMic.clone(), {
        source: LivekitClient.Track.Source.Microphone, name: 'baby-mic', dtx: true, red: true,
    });
    await applyGate();
}

function parentTalking() {
    return link.peers('parent').some(p => {
        if (link.direct(p.identity)) return !!parentFlags.get(p.identity)?.talk;
        const pub = p.getTrackPublication(LivekitClient.Track.Source.Microphone);
        return link.trusted(pub, p) && !pub.isMuted;
    });
}

/** Sends sound only when needed. When muted, no audio leaves the device. */
function shouldSend() {
    return settings.mode === 'live' || gate?.open || !!callFrom || parentTalking();
}

async function applyGate() {
    const track = micPub?.track;
    if (!track) return;
    const want = shouldSend();
    link.syncMedia();
    try {
        if (want && track.isMuted) await track.unmute();
        else if (!want && !track.isMuted) await track.mute();
    } catch (e) { console.warn(e); }
}

// ---------- Camera ----------
async function applyCamera() {
    if (!link?.connected) return;
    const lp = link.room.localParticipant;
    const want = settings.camera || !!callFrom;
    // At night (and not in a call): fewer frames, so each one can be exposed longer.
    const night = settings.night && !callFrom;
    const fps = night ? 8 : 15;
    const capture = { facingMode: settings.facing, resolution: { ...LivekitClient.VideoPresets.h540.resolution, frameRate: fps } };
    try {
        await lp.setCameraEnabled(want, capture,
            { simulcast: false, videoEncoding: { maxBitrate: night ? 400_000 : 700_000, maxFramerate: fps } });
    } catch (e) { console.warn('camera', e); }
    let camPub = lp.getTrackPublication(LivekitClient.Track.Source.Camera);
    // A running camera keeps its first capture settings; switching night on or off restarts it.
    if (want && camPub?.track && camNight !== null && camNight !== night) {
        await camPub.track.restartTrack(capture).catch(e => console.warn('camera restart', e));
        camPub = lp.getTrackPublication(LivekitClient.Track.Source.Camera);
    }
    if (want && camPub?.track) await tuneExposure(camPub.track.mediaStreamTrack, night);
    camNight = want ? night : null;
    link.syncMedia();
    renderSky();
    const preview = $('#baby-preview');
    if (want && camPub?.track) { camPub.track.attach(preview); preview.hidden = false; }
    else preview.hidden = true;
}

let camNight = null;

// Where the browser allows it (Android Chrome), lean the automatic exposure towards brighter.
async function tuneExposure(mst, night) {
    const caps = mst?.getCapabilities?.() || {};
    const want = {};
    if (caps.exposureMode?.includes('continuous')) want.exposureMode = 'continuous';
    if (caps.exposureCompensation) want.exposureCompensation = night ? caps.exposureCompensation.max : 0;
    if (Object.keys(want).length) await mst.applyConstraints({ advanced: [want] }).catch(() => {});
}

async function flipCamera() {
    settings.facing = settings.facing === 'user' ? 'environment' : 'user';
    saveSettings();
    const pub = link?.room?.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
    if (pub?.track) await pub.track.restartTrack({ facingMode: settings.facing }).catch(() => {});
}

// ---------- Connection events ----------
async function onConnected() {
    try { await publishMic(); } catch (e) { console.warn('publish mic', e); }
    await applyCamera();
    sendState();
}

function onParticipants() {
    releaseOnDemand();
    if (callFrom && !link.peers('parent').some(p => p.identity === callFrom)) endCall();
    updateParentMedia();
}

function onData(topic, msg, participant, role) {
    if (role !== 'parent') return;
    if (topic === 'bp.hello') {
        parentFlags.set(participant.identity, { talk: !!msg.talk, call: !!msg.call });
        updateParentMedia();
        return;
    }
    if (topic !== 'bp.cmd') return;
    if (msg.c === 'set' && msg.s) {
        changeSettings(msg.s, participant.identity);
    } else if (msg.c === 'bye') {
        releaseOnDemand(participant.identity);
        if (participant.identity === callFrom) endCall();
    } else if (msg.c === 'call') {
        if (msg.on) { callFrom = participant.identity; stopRinging(); }
        else if (participant.identity === callFrom) { callFrom = null; gate?.settle(); }
        applyGate();
        applyCamera();
        updateParentMedia();
    }
}

function changeSettings(patch, who = null) {
    const before = settings;
    settings = mergeSettings(patch);
    noteAskers(patch, who);
    saveSettings();
    if (gate) gate.sensitivity = settings.sens;
    if (before.mode === 'live' && settings.mode !== 'live') gate?.settle();
    applyGate();
    if (before.camera !== settings.camera || before.night !== settings.night) applyCamera();
    if (before.facing !== settings.facing) flipCamera();
    if (before.noise !== settings.noise || before.noiseVol !== settings.noiseVol) applyNoise();
    renderSky();
    sendState();
}

// ---------- Sleep sound ----------
function applyNoise() {
    if (settings.noise !== 'off' && settings.noiseUntil && Date.now() >= settings.noiseUntil) {
        settings = { ...settings, noise: 'off', noiseUntil: 0 };
        saveSettings();
    }
    if (settings.noise === 'off') noise.stop(3);
    else noise.set(settings.noise, settings.noiseVol);
    $('#baby-noise').querySelectorAll('[data-noise]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.noise === settings.noise)));
}

function noiseTimer() {
    if (settings.noise === 'off' || !settings.noiseUntil || Date.now() < settings.noiseUntil) return;
    settings = { ...settings, noise: 'off', noiseUntil: 0 };
    saveSettings();
    noise.stop(30);      // a slow fade, so the end does not wake anyone
    applyNoise();
    sendState();
}

function endCall() {
    callFrom = null;
    gate?.settle();
    applyGate();
    applyCamera();
    updateParentMedia();
}

// Parents' voice through a plain media element; their face only during a video call.
function onTrack(track, participant, subscribed) {
    if (subscribed && link.roleOf(participant) !== 'parent') return;
    if (track.kind === 'audio') {
        // Our own list: LiveKit may have detached the element already when it tells us.
        audioEls.get(track.sid)?.remove();
        audioEls.delete(track.sid);
        if (subscribed) {
            const el = track.attach();
            el.volume = 1;
            document.body.appendChild(el);
            audioEls.set(track.sid, el);
        } else {
            track.detach();
        }
    }
    updateParentMedia();
}

// A parent connected directly: its voice through its own element (the room sends none then).
function onDirect(identity, up) {
    const d = up && link.direct(identity);
    if (d && !directAudio.has(identity)) {
        const el = document.createElement('audio');
        el.autoplay = true;
        el.srcObject = d.remote.audio;
        document.body.appendChild(el);
        el.play().catch(() => {});
        directAudio.set(identity, el);
    } else if (!d && directAudio.has(identity)) {
        directAudio.get(identity).remove();
        directAudio.delete(identity);
    }
    updateParentMedia();
    renderStatus();
}

function updateParentMedia() {
    if (!link?.room) return;
    applyGate();
    const talking = parentTalking();
    if (talking) stopRinging();
    noise.duck(talking || !!callFrom);   // so the child hears the parent
    const caller = callFrom && link.peers('parent').find(p => p.identity === callFrom);
    const camPub = caller?.getTrackPublication(LivekitClient.Track.Source.Camera);
    const video = $('#baby-call-video');
    const d = caller && link.direct(caller.identity);
    if (d) {
        const on = parentFlags.get(caller.identity)?.call && d.remote.video.getVideoTracks().length;
        if (on && video.srcObject !== d.remote.video) { video.srcObject = d.remote.video; video.play().catch(() => {}); }
        $('#baby-call').hidden = !on;
    } else if (caller && link.trusted(camPub, caller) && camPub.track && !camPub.isMuted) {
        camPub.track.attach(video);
        $('#baby-call').hidden = false;
    } else {
        $('#baby-call').hidden = true;
    }
    $('#talk-waves').hidden = !talking || !$('#baby-call').hidden;
}

// ---------- State to the parents, twice a second ----------
function sendState() {
    if (!link?.canSend) return;
    const camPub = link.room?.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
    link.send('bp.state', {
        l: +(gate?.takePeak() ?? 0).toFixed(3),
        th: +(gate?.thresholdLevel ?? 0).toFixed(3),
        lv: gate?.takeLevels() ?? [],          // dB above the background, every 100 ms
        thr: gate?.thresholdAbove ?? 0,        // where the gate opens, on the same scale
        cry: !!gate?.crying,
        open: !!micPub?.track && !micPub.track.isMuted,
        gate: !!gate?.open,
        cam: !!camPub?.track && !camPub.isMuted,
        call: callFrom,
        sky: skyPhase(settings),
        set: settings,
        bat: battery ? { l: battery.level, c: battery.charging } : null,
    }, { reliable: false });
}

// ---------- The child's screen ----------
// The art is drawn for portrait (400 × 800) and extends past it on all sides. Lying on its side
// (or on a laptop) the frame widens, so moon, sun and hills stay in view at any shape.
function fitSky() {
    const art = $('#sky-art');
    const fit = () => {
        // Layout size, not the on-screen box: that one swaps sides while the picture is turned.
        const { clientWidth: width, clientHeight: height } = $('#sky');
        if (!width || !height) return;
        art.setAttribute('viewBox', width > height * 1.05 ? '-280 110 960 620' : '0 0 400 800');
    };
    new ResizeObserver(fit).observe($('#sky'));
    fit();
}

function renderSky() {
    const sky = $('#sky');
    const phase = skyPhase(settings);
    if (settings.nap && Date.now() > settings.nap + 60 * 60_000) { settings.nap = 0; saveSettings(); }
    sky.dataset.phase = phase;
    sky.dataset.light = settings.light;
    // The screen faces the bed: in the night picture, a dim red glow lights the child a little
    // (red disturbs sleep the least).
    const camPub = link?.room?.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
    $('#red-light-layer').hidden = !(settings.night && settings.redLight && camPub?.track && !camPub.isMuted && !callFrom);
    $('#sky-greeting').textContent = phase === 'wake' ? t('greetWake') : '';
    $('#kid-call').hidden = !settings.callBtn;
}

function renderStatus() {
    $('#baby-offline').hidden = !!link && (link.connected || link.anyDirect());
}

function stopRinging() {
    ringingUntil = 0;
    $('#kid-call').classList.remove('ringing');
}

function wireBabyUi() {
    $('#baby-noise').addEventListener('click', e => {
        const btn = e.target.closest('[data-noise]');
        if (btn) changeSettings({ noise: btn.dataset.noise });
    });
    const kid = $('#kid-call');
    kid.addEventListener('click', () => {
        if (Date.now() < ringingUntil) return;
        ringingUntil = Date.now() + 30_000;
        kid.classList.add('ringing');
        chime();
        link.send('bp.event', { e: 'call' });
        if (link.auth) askPush(link.auth, 'call');
        setTimeout(() => { if (Date.now() >= ringingUntil) stopRinging(); }, 30_000);
    });

    // Hold the lock for 2 seconds to open the settings: little hands tap, they rarely hold.
    const lock = $('#hold-lock');
    let holdTimer = null;
    const cancel = () => { clearTimeout(holdTimer); lock.classList.remove('holding'); };
    lock.addEventListener('pointerdown', e => {
        e.preventDefault();
        lock.classList.add('holding');
        holdTimer = setTimeout(() => { cancel(); openBabySheet(); }, 2000);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => lock.addEventListener(ev, cancel));
    lock.addEventListener('contextmenu', e => e.preventDefault());
    // Keyboard users: Enter opens directly.
    lock.addEventListener('keydown', e => { if (e.key === 'Enter') openBabySheet(); });

    $('#btn-baby-add').addEventListener('click', () => showPairSheet());
    $('#btn-baby-flip').addEventListener('click', flipCamera);
    $('#btn-baby-stop').addEventListener('click', async () => {
        // Stopped on purpose: parent phones should not get a "baby station offline" push.
        await pausePush(link.auth);
        noise.stop(0);
        await link.stop();
        location.reload();
    });
}

let factsTimer = null;
function openBabySheet() {
    const sheet = $('#baby-sheet');
    const render = () => {
        const parents = link.peers('parent').length;
        const items = [
            [link.connected ? 'ok' : 'warn', link.connected ? t('factConnected') : t('factConnecting')],
            [parents ? 'ok' : 'warn', parents ? t('factParents', parents) : t('factNoParents')],
            ...(link.anyDirect() ? [['ok', t('factDirect', link.peers('parent').filter(p => link.direct(p.identity)).length)]] : []),
            ['', t('factMic', !!micPub?.track && !micPub.track.isMuted)],
            ['', t('factCam', settings.camera || !!callFrom)],
        ];
        $('#baby-facts').replaceChildren(...items.map(([cls, text]) => {
            const li = document.createElement('li');
            li.className = cls;
            li.innerHTML = '<span class="dot"></span>';
            li.append(text);
            return li;
        }));
    };
    render();
    clearInterval(factsTimer);
    factsTimer = setInterval(render, 1000);
    sheet.addEventListener('close', () => clearInterval(factsTimer), { once: true });
    window.dispatchEvent(new Event('family-change'));
    openSheet(sheet);
}
