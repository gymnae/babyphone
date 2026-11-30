// Parent station: hears the baby when there is sound, shows the picture on demand, talks back,
// alarms when the baby station goes silent on the wire, and wakes the parent from a power nap.
import { Link, keepAwake } from './link.js';
import { unlockAudio, startAlarm, chime } from './sound.js';
import { store } from './store.js';
import { t, fmtTime } from './i18n.js';
import { $, showScreen, openSheet, showPairSheet, raiseAlarm, updateAlarm, clearAlarm, hasAlarm, toast, wireDevices, showGone } from './ui.js';
import { Family, members } from './family.js';
import { Meter, ledCount, bandOf, BANDS } from './meter.js';
import { pushSupported, needsHomeScreen, registerPush, unregisterPush } from './push.js';
import { NightView } from './night-view.js';

const LOST_AFTER_MS = 15_000;     // no heartbeat for this long = alarm
const TIMELINE_MS = 3 * 3600_000; // sound history shown
// One good layer instead of simulcast: there is exactly one viewer, the baby station.
const CALL_CAM = { facingMode: 'user', resolution: { width: 960, height: 540, frameRate: 24 } };
const CALL_PUB = { simulcast: false, videoEncoding: { maxBitrate: 900_000, maxFramerate: 24 } };

let link, family, nightView, meter;
let pushFor = null;               // `${room proof}|all|quiet`: what this phone's push subscription is registered for
let baby = null;                  // last state message from the baby station
let lastBeat = 0;
let everSeen = false;
let linkDownSince = 0;
let talking = false;
let calling = false;
let lowBatteryWarned = false;
let episodes = [];                // [{ s, e, m, c }] sound periods (m: most lights, c: crying), kept 12 h
let crying = false;               // the baby station hears crying right now
let cryStart = 0;
const prefs = { vibrate: true, notify: false, cryAlarm: true, notifyAll: false, ...store.get('parentPrefs', {}) };

export async function startParent(key, asked = null) {
    if (!Link.supported()) throw new Error('noE2EE');
    unlockAudio();
    // Notifications allowed at start: on, unless someone turned them off here before.
    const { notify } = (await asked) || {};
    if (notify === 'granted' && !prefs.notifyChosen) {
        prefs.notify = true;
        store.set('parentPrefs', prefs);
    }
    episodes = store.get('episodes', []).filter(ep => (ep.e || Date.now()) > Date.now() - 12 * 3600_000);

    family = new Family({ onRekey: newKey => switchLink(newKey), onRemoved: kind => leave(kind) });
    link = makeLink(key);
    nightView = new NightView($('#baby-video'), $('#baby-night'));
    meter = new Meter(document.querySelectorAll('[data-meter]'));

    showScreen('screen-parent');
    keepAwake();
    setupMediaSession();
    wireParentUi();
    wireDevices(family);
    if (localStorage.getItem('babyphone.debug') === '1') {
        window.__parent = { get link() { return link; }, get family() { return family; }, get nightView() { return nightView; }, get meter() { return meter; } };
    }
    render();
    setInterval(watchdog, 1000);
    setInterval(renderLevel, 250);
    setInterval(sayHello, 5000);
    setInterval(tickNap, 1000);
    setInterval(renderTimeline, 30_000);
    // Any tap releases audio that the browser held back.
    window.addEventListener('pointerdown', () => {
        unlockAudio();
        if (link.room && !link.room.canPlaybackAudio) link.room.startAudio().catch(() => {});
        document.querySelectorAll('audio.baby-audio').forEach(el => el.paused && el.play().catch(() => {}));
    }, { passive: true });

    await link.start();
}

function makeLink(key) {
    const l = new Link({ key, role: 'parent' });
    // Over a direct connection: our voice while talking, our face in a video call.
    const mine = (source, want) => {
        if (!want) return null;
        if (!l.connected) return undefined;          // the room owns these tracks: keep the copy
        const pub = l.room.localParticipant.getTrackPublication(LivekitClient.Track.Source[source]);
        return pub?.track && !pub.isMuted ? { track: pub.track.mediaStreamTrack, on: true } : null;
    };
    l.setMedia({ audio: () => mine('Microphone', talking || calling), video: () => mine('Camera', calling) });
    l.on('status', onLinkStatus)
        .on('direct', onDirect)
        .on('connected', onConnected)
        .on('data', onData)
        .on('track', onTrack)
        .on('muted', renderMedia)
        .on('participants', () => { sayHello(); renderMedia(); })
        .on('playback', ok => { if (!ok) toast(t('tapToHear'), 5000); })
        .on('encryption-error', () => toast(t('keyMismatch'), 8000))
        .on('clock-skew', () => toast(t('clockSkew'), 8000))
        .on('retired', () => leave('retired'))
        .on('rejected', (p, why) => console.warn('ignored', p.identity, why));
    family.attach(l);
    return l;
}

// A device was removed: the family moved to a new key, and so do we.
async function switchLink(key) {
    const old = link;
    babyP = null;
    link = makeLink(key);
    lastBeat = Date.now();             // a short gap while switching is not "connection lost"
    await old.stop();
    await link.start();
}

async function leave(kind) {
    if (pushFor) await unregisterPush(pushAuth());
    await link.stop();
    clearAlarm('lost');
    showGone(kind);
}

// ---------- Push (this page closed or in the background) ----------
async function syncPush() {
    const want = prefs.notify && pushSupported() && window.Notification?.permission === 'granted';
    // quiet: only crying, the child's call and "offline", not every sound.
    const kind = `${link.auth}|${prefs.notifyAll ? 'all' : 'quiet'}`;
    if (want && link.auth && pushFor !== kind) {
        try {
            await registerPush(link.auth, { quiet: !prefs.notifyAll });
            pushFor = kind;
        } catch (e) {
            console.warn('push', e);
            toast(t('notifyFailed'), 6000);
        }
    } else if (!want && pushFor) {
        await unregisterPush(pushAuth());
        pushFor = null;
    }
}
function pushAuth() { return pushFor?.split('|')[0]; }

// ---------- Connection ----------
function onLinkStatus(status) {
    if (status === 'connected') linkDownSince = 0;
    else if (!linkDownSince) linkDownSince = Date.now();
    render();
}

// Parent stations announce themselves (encrypted), so the baby station knows who is family.
// They also say whether we talk or call: over a direct connection the baby station cannot see it.
let lastHello = 0;
function sayHello(force = false) {
    if (!force && Date.now() - lastHello < 1000) return;
    lastHello = Date.now();
    link.send('bp.hello', { talk: talking || calling, call: calling }, { reliable: true });
}

async function onConnected() {
    sayHello();
    syncPush();
    // After a full reconnect our own tracks are gone: bring back what was on.
    const lp = link.room.localParticipant;
    if (talking || calling) await lp.setMicrophoneEnabled(true).catch(() => {});
    if (calling) {
        await lp.setCameraEnabled(true, CALL_CAM, CALL_PUB).catch(() => {});
        sendCmd({ c: 'call', on: true });
    }
}

function sendCmd(msg) { link.send('bp.cmd', msg); }
function setBaby(patch) { sendCmd({ c: 'set', s: patch }); }

let babyP = null;                 // the baby station that last sent a valid state

function onData(topic, msg, participant, role) {
    if (role !== 'baby') return;
    babyP = participant;
    if (topic === 'bp.state') {
        const wasOpen = baby?.gate;
        const camChanged = !!baby?.cam !== !!msg.cam;
        baby = msg;
        if (camChanged) renderMedia();
        lastBeat = Date.now();
        everSeen = true;
        if (hasAlarm('lost')) clearAlarm('lost');
        meter.feed(msg.lv);
        meter.setThreshold(msg.set?.mode === 'live' ? null : msg.thr);
        // Keep the history right even if an event message was missed.
        if (msg.gate && !wasOpen && !openEpisode()) startEpisode();
        if (!msg.gate && openEpisode()) endEpisode();
        noteLevel(msg);
        if (msg.cry && !crying) onCry();
        else if (!msg.cry && crying) onCalm();
        checkBattery();
        render();
    } else if (topic === 'bp.event') {
        if (msg.e === 'noise') onNoise();
        else if (msg.e === 'quiet') endEpisode();
        else if (msg.e === 'call') onKidCall();
        else if (msg.e === 'cry') onCry();
        else if (msg.e === 'calm') onCalm();
    }
}

function watchdog() {
    const now = Date.now();
    const babyGone = everSeen && now - lastBeat > LOST_AFTER_MS;
    // The internet may be gone while the baby station is still right here, connected directly.
    const linkGone = linkDownSince && now - linkDownSince > LOST_AFTER_MS && !link.anyDirect();
    if ((babyGone || linkGone) && !hasAlarm('lost')) {
        meter.clear();
        crying = false;                // unknown now; the next state message tells again
        raiseAlarm('lost', {
            title: t('alarmLostTitle'), text: t('alarmLostText'),
            vibrate: true,
            actions: [{ label: t('stop'), primary: true, run: () => { lastBeat = Date.now(); linkDownSince = linkDownSince && Date.now(); } }],
        });
    }
    render();
}

// ---------- Sounds ----------
function openEpisode() { const last = episodes[episodes.length - 1]; return last && !last.e ? last : null; }
function startEpisode() { episodes.push({ s: Date.now(), e: 0, m: 0, c: 0 }); saveEpisodes(); }

/** The loudest the current sound got, and whether it was crying, for the history strip. */
function noteLevel(msg) {
    const ep = openEpisode();
    if (!ep) return;
    const m = Math.max(ep.m || 0, ...(msg.lv || []).map(ledCount));
    const c = ep.c || (msg.cry ? 1 : 0);
    if (m !== ep.m || c !== ep.c) { ep.m = m; ep.c = c; saveEpisodes(); }
}
function endEpisode() { const ep = openEpisode(); if (ep) { ep.e = Date.now(); saveEpisodes(); } }
function saveEpisodes() {
    const cutoff = Date.now() - 12 * 3600_000;
    episodes = episodes.filter(ep => (ep.e || Date.now()) > cutoff).slice(-500);
    store.set('episodes', episodes);
    renderTimeline();
}

function onNoise() {
    if (!openEpisode()) startEpisode();
    if (prefs.vibrate) navigator.vibrate?.([200, 100, 200]);
    // With push, the service worker shows this one (once, not twice).
    if (prefs.notify && prefs.notifyAll && !pushFor && document.visibilityState !== 'visible') notify(t('notifySound'));
}

// Crying: the one thing that must reach the parent. Full screen above everything (also the dim
// screen), a repeating tone and vibration, a notification when the page is in the background,
// and the tab title for laptops. It stays until someone answers, also after the crying stopped.
function onCry() {
    if (crying) return;
    crying = true;
    cryStart = Date.now();
    if (!openEpisode()) startEpisode();
    render();
    if (!prefs.cryAlarm) return;
    if (prefs.notify && !pushFor && document.visibilityState !== 'visible') notify(t('alarmCryTitle'));
    clearAlarm('cry');
    raiseAlarm('cry', {
        title: t('alarmCryTitle'), text: t('alarmCrySince', fmtTime(new Date(cryStart))),
        vibrate: prefs.vibrate,
        actions: [
            { label: t('cryListen'), primary: true, run: () => { if (baby?.set?.mode !== 'live') setBaby({ mode: 'live' }); } },
            { label: t('answerTalk'), run: () => setTalk(true) },
            { label: t('actCam'), run: () => { if (!baby?.set?.camera) setBaby({ camera: true }); } },
            { label: t('cryOnIt') },
        ],
    });
}

function onCalm() {
    if (!crying) return;
    crying = false;
    // The alarm stays until it is answered, but goes quiet and says so.
    if (hasAlarm('cry')) updateAlarm('cry', { title: t('alarmCalmTitle'), text: t('alarmCalmText', fmtTime(new Date(cryStart)), fmtTime(new Date())), sound: false });
    render();
}

async function notify(text) {
    try {
        const reg = await navigator.serviceWorker?.getRegistration();
        if (reg) reg.showNotification(t('appName'), { body: text, tag: 'babyphone', renotify: true, silent: false });
        else new Notification(t('appName'), { body: text });
    } catch { /* not allowed */ }
}

function onKidCall() {
    if (prefs.notify && !pushFor && document.visibilityState !== 'visible') notify(t('alarmCallTitle'));
    raiseAlarm('call', {
        title: t('alarmCallTitle'), text: t('alarmCallText'),
        actions: [
            { label: t('answerCall'), primary: true, run: () => setCall(true) },
            { label: t('answerTalk'), run: () => setTalk(true) },
            { label: t('dismiss') },
        ],
    });
}

function checkBattery() {
    const b = baby?.bat;
    if (!b) return;
    if (b.c || b.l > 0.2) { lowBatteryWarned = false; return; }
    if (b.l <= 0.15 && !lowBatteryWarned) {
        lowBatteryWarned = true;
        raiseAlarm('battery', {
            title: t('alarmBatteryTitle'), text: t('alarmBatteryText', Math.round(b.l * 100)),
            sound: false, actions: [{ label: t('ok'), primary: true }],
        });
        chime();
        if (prefs.vibrate) navigator.vibrate?.([300, 100, 300]);
    }
}

// ---------- Media ----------
function onTrack(track, participant, subscribed) {
    if (subscribed && link.roleOf(participant) !== 'baby') return;
    if (track.kind === 'audio') {
        // Our own list: LiveKit may have detached the element already when it tells us.
        roomAudio.get(track)?.remove();
        roomAudio.delete(track);
        if (subscribed) {
            const el = track.attach();
            el.classList.add('baby-audio');
            document.body.appendChild(el);
            roomAudio.set(track, el);
        } else {
            track.detach();
        }
    }
    renderMedia();
}
const roomAudio = new Map();      // LiveKit audio track → its <audio>

function babyParticipant() {
    const verified = link?.peers('baby') || [];
    return verified.includes(babyP) ? babyP : verified[0];
}

// The baby station connected directly: its sound through our own element (the room sends none then).
let directAudio = null;
function onDirect() {
    const p = babyParticipant();
    const d = p && link.direct(p.identity);
    if (d && directAudio?.srcObject !== d.remote.audio) {
        directAudio?.remove();
        directAudio = document.createElement('audio');
        directAudio.className = 'baby-audio';
        directAudio.autoplay = true;
        directAudio.srcObject = d.remote.audio;
        document.body.appendChild(directAudio);
        directAudio.play().catch(() => toast(t('tapToHear'), 5000));
    } else if (!d && directAudio) {
        directAudio.remove();
        directAudio = null;
    }
    renderMedia();
    render();
}

function renderMedia() {
    const p = babyParticipant();
    const cam = p?.getTrackPublication(LivekitClient.Track.Source.Camera);
    const wrap = $('#baby-video-wrap');
    const d = p && link.direct(p.identity);
    if (d) {
        const v = $('#baby-video');
        const on = !!baby?.cam && d.remote.video.getVideoTracks().length > 0;
        if (on && v.srcObject !== d.remote.video) { v.srcObject = d.remote.video; v.play().catch(() => {}); }
        wrap.hidden = !on;
    } else if (link.trusted(cam, p) && cam.track && !cam.isMuted) {
        cam.track.attach($('#baby-video'));
        wrap.hidden = false;
    } else {
        wrap.hidden = true;
    }
    // The night view only while the night picture is on (and not in a call, which is daylight).
    if (!wrap.hidden && baby?.set?.night && !calling) nightView.start();
    else nightView.stop();
    const self = link?.room?.localParticipant.getTrackPublication(LivekitClient.Track.Source.Camera);
    const selfEl = $('#self-video');
    if (calling && self?.track) { self.track.attach(selfEl); selfEl.hidden = false; }
    else selfEl.hidden = true;
}

async function setTalk(on) {
    talking = on;
    if (!link.connected) return render();
    await link.room.localParticipant.setMicrophoneEnabled(on || calling).catch(e => toast(e.message));
    link.syncMedia();
    sayHello(true);
    render();
}

async function setCall(on) {
    calling = on;
    const lp = link.room?.localParticipant;
    if (lp && link.connected) {
        await lp.setMicrophoneEnabled(on || talking).catch(() => {});
        await lp.setCameraEnabled(on, CALL_CAM, CALL_PUB).catch(e => toast(e.message));
    }
    link.syncMedia();
    sayHello(true);
    sendCmd({ c: 'call', on });
    renderMedia();
    render();
}

// ---------- Rendering ----------
function heroState() {
    const lost = hasAlarm('lost') || (everSeen && Date.now() - lastBeat > LOST_AFTER_MS);
    if (lost) return 'lost';
    if (!baby || !everSeen) return 'waiting';
    if (crying) return 'cry';
    if (baby.set?.mode === 'live' || baby.call) return 'live';
    if (baby.gate) return 'sound';
    return 'quiet';
}

const BAND_TITLE = ['stateQuiet', 'bandSoft', 'bandSound', 'bandLoud', 'bandVeryLoud'];

/** Title and colour follow the meter (four times a second, between state messages). */
function renderLevel() {
    if (!meter) return;
    const state = $('#hero').dataset.state;
    const band = ['sound', 'live', 'cry'].includes(state) ? meter.recentBand() : 0;
    $('#hero').dataset.band = BANDS[band];
    $('#dim').dataset.band = state === 'cry' ? 'cry' : BANDS[band];
    if (calling || talking) return;
    let title = null;
    if (state === 'sound') title = t(BAND_TITLE[Math.max(1, band)]);
    else if (state === 'live') title = band ? `${t('stateLive')} · ${t(BAND_TITLE[band])}` : t('stateLive');
    if (title && $('#hero-title').textContent !== title) $('#hero-title').textContent = title;
}

function render() {
    const state = heroState();
    const hero = $('#hero');
    hero.dataset.state = state;
    hero.style.setProperty('--lvl', baby && state !== 'lost' ? baby.l : 0);
    const title = { waiting: t('stateWaiting'), quiet: t('stateQuiet'), sound: t('stateSound'), live: t('stateLive'), lost: t('stateLost'), cry: t('stateCry') }[state];
    $('#hero-title').textContent = calling ? t('callOn') : talking ? t('talkOn') : title;
    renderLevel();
    $('#meter-box').hidden = state === 'waiting' || state === 'lost';
    // Alone in the family: offer to add the baby station right here.
    $('#hero-add').hidden = !(state === 'waiting' && Object.keys(members()).length <= 1);

    let sub;
    if (state === 'waiting') sub = t('stateWaitingSub');
    else if (state === 'cry') sub = t('alarmCrySince', fmtTime(new Date(cryStart)));
    else if (state === 'lost') sub = t('stateLostSub');
    else {
        const last = episodes[episodes.length - 1];
        sub = last ? `${t('lastSound', fmtTime(new Date(last.e || last.s)))} · ${t('ago', Math.floor((Date.now() - (last.e || last.s)) / 60000))}` : t('noSoundYet');
    }
    $('#hero-sub').textContent = sub;

    const chip = $('#link-chip');
    const direct = !!link?.anyDirect();
    const reach = link?.status === 'connected' || direct;
    const linkState = reach ? (everSeen && state !== 'lost' ? 'ok' : state === 'lost' ? 'lost' : 'connecting') : (linkDownSince ? 'lost' : 'connecting');
    chip.dataset.state = linkState;
    chip.dataset.direct = String(direct);
    // Direct: a little house in the chip; the words in the tooltip and for screen readers.
    chip.title = linkState === 'ok' && direct ? t('linkDirect') : '';
    $('#link-direct').textContent = chip.title ? `, ${chip.title}` : '';
    $('#link-text').textContent = linkState === 'ok' ? t('linkOk') : linkState === 'lost' ? t('linkLost') : reach ? t('linkWaiting') : t('linkConnecting');

    const bat = baby?.bat;
    const batEl = $('#baby-battery');
    batEl.hidden = !bat || state === 'waiting';
    if (bat) {
        batEl.querySelector('span').textContent = `${Math.round(bat.l * 100)} %${bat.c ? ' ⚡' : ''}`;
        batEl.classList.toggle('low', bat.l <= 0.2 && !bat.c);
    }

    const s = baby?.set;
    const ready = !!s && state !== 'lost';
    $('#act-live').setAttribute('aria-pressed', String(s?.mode === 'live'));
    $('#act-cam').setAttribute('aria-pressed', String(!!s?.camera));
    $('#act-talk').setAttribute('aria-pressed', String(talking));
    $('#act-call').setAttribute('aria-pressed', String(calling));
    ['#act-live', '#act-cam', '#act-talk', '#act-call'].forEach(id => { $(id).disabled = !ready && !(id === '#act-talk' && talking) && !(id === '#act-call' && calling); });

    if (s) syncControls(s);

    // Dim overlay: the lights stay, very dark, like a babyphone on the night stand.
    $('#dim').dataset.state = state;
    const napUntil = store.get('napUntil', 0);
    $('#dim-text').textContent = napUntil ? fmtCountdown(napUntil - Date.now()) : t('dimHint');
}

// Fill the controls from what the baby station reports, without fighting the person editing them.
function syncControls(s) {
    const set = (sel, prop, value) => { const el = $(sel); if (document.activeElement !== el && el[prop] !== value) el[prop] = value; };
    set('#clock-on', 'checked', !!s.clock?.on);
    set('#clock-sleep', 'value', s.clock?.sleep || '19:00');
    set('#clock-wake', 'value', s.clock?.wake || '06:30');
    set('#light-glow', 'checked', s.light !== 'dark');
    set('#call-btn', 'checked', s.callBtn !== false);
    set('#night-on', 'checked', !!s.night);
    set('#red-light', 'checked', s.redLight !== false);
    const noise = s.noise || 'off';
    document.querySelectorAll('#noise-chips [data-noise]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.noise === noise)));
    document.querySelectorAll('#noise-timer [data-noise-min]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.noiseMin) === (s.noiseMin ?? 60))));
    if (!noiseDragging) set('#noise-vol', 'value', String(s.noiseVol ?? 0.4));
    $('#noise-state').textContent = noise === 'off' ? '' : s.noiseUntil ? t('noiseUntil', fmtTime(new Date(s.noiseUntil))) : t('noiseOn');
    if (nightView && (!!s.night) !== nightView.active) renderMedia();
    if (!sensDragging) set('#sens', 'value', String(s.sens ?? 0.5));
    const nap = s.nap && s.nap > Date.now() ? s.nap : 0;
    $('#kid-nap-state').textContent = nap ? t('kidNapUntil', fmtTime(new Date(nap))) : '';
}

function renderTimeline() {
    const now = Date.now();
    const start = now - TIMELINE_MS;
    $('#tl-start').textContent = fmtTime(new Date(start));
    const track = $('#tl-track');
    track.replaceChildren(...episodes.filter(ep => (ep.e || now) > start).map(ep => {
        // Anchored on the right, so a sound that is still going shows at "now".
        const i = document.createElement('i');
        i.className = ep.c ? 'cry' : `b-${BANDS[bandOf(ep.m || 1)]}`;
        const s = Math.max(ep.s, start);
        const e = ep.e || now;
        i.style.right = `${((now - e) / TIMELINE_MS) * 100}%`;
        i.style.width = `${((e - s) / TIMELINE_MS) * 100}%`;
        return i;
    }));
}

// ---------- Power nap for the parent ----------
function fmtCountdown(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m).padStart(2, '0')) + `:${String(sec).padStart(2, '0')}`;
}

function setNap(until) {
    store.set('napUntil', until);
    tickNap();
}

function tickNap() {
    const until = store.get('napUntil', 0);
    $('#nap-idle').hidden = !!until;
    $('#nap-running').hidden = !until;
    if (!until) return;
    const left = until - Date.now();
    $('#nap-countdown').textContent = fmtCountdown(left);
    $('#nap-until').textContent = t('napUntil', fmtTime(new Date(until)));
    if (left <= 0 && !hasAlarm('nap')) {
        store.set('napUntil', 0);
        if (prefs.notify && document.visibilityState !== 'visible') notify(t('alarmNapTitle'));
        raiseAlarm('nap', {
            title: t('alarmNapTitle'), text: t('alarmNapText'),
            actions: [
                { label: t('stop'), primary: true, run: () => setNap(0) },
                { label: t('snooze'), run: () => setNap(Date.now() + 5 * 60_000) },
            ],
        });
        tickNap();
    }
}

// ---------- Lock screen controls (helps some phones keep audio going) ----------
function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
        navigator.mediaSession.metadata = new MediaMetadata({ title: t('roleParent'), artist: t('appName') });
        navigator.mediaSession.playbackState = 'playing';
    } catch { /* ignore */ }
}

// ---------- Wiring ----------
let sensDragging = false;
let noiseDragging = false;

function wireParentUi() {
    $('#act-live').addEventListener('click', () => setBaby({ mode: baby?.set?.mode === 'live' ? 'auto' : 'live' }));
    $('#act-cam').addEventListener('click', () => setBaby({ camera: !baby?.set?.camera }));
    $('#act-talk').addEventListener('click', () => setTalk(!talking));
    $('#act-call').addEventListener('click', () => setCall(!calling));

    $('#nap-chips').addEventListener('click', e => {
        const min = Number(e.target.closest('[data-min]')?.dataset.min);
        if (min) setNap(Date.now() + min * 60_000);
    });
    $('#nap-plus').addEventListener('click', () => setNap(store.get('napUntil', Date.now()) + 5 * 60_000));
    $('#nap-cancel').addEventListener('click', () => setNap(0));

    const sendClock = () => setBaby({ clock: { on: $('#clock-on').checked, sleep: $('#clock-sleep').value, wake: $('#clock-wake').value } });
    ['#clock-on', '#clock-sleep', '#clock-wake'].forEach(id => $(id).addEventListener('change', sendClock));
    $('#kid-nap-chips').addEventListener('click', e => {
        const btn = e.target.closest('[data-min]');
        if (!btn) return;
        setBaby({ nap: Date.now() + Number(btn.dataset.min) * 60_000 });
    });
    $('#light-glow').addEventListener('change', e => setBaby({ light: e.target.checked ? 'glow' : 'dark' }));
    $('#call-btn').addEventListener('change', e => setBaby({ callBtn: e.target.checked }));
    $('#night-on').addEventListener('change', e => setBaby({ night: e.target.checked }));
    $('#red-light').addEventListener('change', e => setBaby({ redLight: e.target.checked }));
    $('#noise-chips').addEventListener('click', e => {
        const btn = e.target.closest('[data-noise]');
        if (btn) setBaby({ noise: btn.dataset.noise });
    });
    $('#noise-timer').addEventListener('click', e => {
        const btn = e.target.closest('[data-noise-min]');
        if (btn) setBaby({ noiseMin: Number(btn.dataset.noiseMin) });
    });
    const noiseVol = $('#noise-vol');
    noiseVol.addEventListener('pointerdown', () => { noiseDragging = true; });
    noiseVol.addEventListener('change', () => { noiseDragging = false; setBaby({ noiseVol: Number(noiseVol.value) }); });

    const sens = $('#sens');
    sens.addEventListener('pointerdown', () => { sensDragging = true; });
    sens.addEventListener('change', () => { sensDragging = false; setBaby({ sens: Number(sens.value) }); });

    $('#btn-dim').addEventListener('click', () => { $('#dim').hidden = false; });
    $('#dim').addEventListener('click', () => { $('#dim').hidden = true; });

    $('#btn-parent-menu').addEventListener('click', () => { window.dispatchEvent(new Event('family-change')); openSheet($('#parent-sheet')); });
    $('#notify-ios').hidden = !needsHomeScreen();
    $('#hero-add').addEventListener('click', () => showPairSheet());
    window.addEventListener('family-change', render);
    $('#opt-cry').checked = prefs.cryAlarm;
    $('#opt-cry').addEventListener('change', e => {
        prefs.cryAlarm = e.target.checked;
        store.set('parentPrefs', prefs);
        if (!prefs.cryAlarm) clearAlarm('cry');
    });
    $('#opt-notify-all').checked = prefs.notifyAll;
    $('#opt-notify-all').addEventListener('change', e => { prefs.notifyAll = e.target.checked; store.set('parentPrefs', prefs); syncPush(); });
    $('#notify-all-row').hidden = !prefs.notify;
    $('#opt-vibrate').checked = prefs.vibrate;
    $('#opt-notify').checked = prefs.notify && window.Notification?.permission === 'granted';
    $('#opt-vibrate').addEventListener('change', e => { prefs.vibrate = e.target.checked; store.set('parentPrefs', prefs); });
    $('#opt-notify').addEventListener('change', async e => {
        if (e.target.checked && window.Notification && Notification.permission !== 'granted') {
            const p = await Notification.requestPermission();
            if (p !== 'granted') e.target.checked = false;
        }
        prefs.notify = e.target.checked;
        prefs.notifyChosen = true;
        store.set('parentPrefs', prefs);
        $('#notify-all-row').hidden = !prefs.notify;
        syncPush();
    });
    $('#btn-parent-add').addEventListener('click', () => showPairSheet());
    $('#btn-parent-test').addEventListener('click', () => { const stop = startAlarm('lost'); setTimeout(stop, 2500); });
    $('#btn-parent-stop').addEventListener('click', async () => {
        // Stopped listening: no more pushes to this phone, and what it turned on goes off.
        sendCmd({ c: 'bye' });
        await link.sendQueue;
        if (pushFor) await unregisterPush(pushAuth());
        await link.stop();
        location.reload();
    });

    renderTimeline();
    tickNap();
}
