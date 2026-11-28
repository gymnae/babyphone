// The wake-up clock: which sky the baby station shows right now.
//   night: moon and stars, sleep time
//   dawn:  15 minutes before wake-up, the sun peeks over the hill ("almost")
//   wake:  the sun is up, OK to get out of bed (for an hour, or 30 minutes after a nap)
//   day:   awake time
const DAWN_MIN = 15;
const MORNING_MIN = 60;
const NAP_SUN_MIN = 30;

function minutes(hhmm) {
    const [h, m] = String(hhmm || '0:0').split(':').map(Number);
    return ((h || 0) * 60 + (m || 0)) % 1440;
}

function inRange(m, a, b) {
    return a <= b ? m >= a && m < b : m >= a || m < b;
}

export function skyPhase(settings, now = new Date()) {
    const t = now.getTime();
    const nap = settings.nap || 0;
    if (nap && t < nap + NAP_SUN_MIN * 60_000) {
        if (t < nap - DAWN_MIN * 60_000) return 'night';
        if (t < nap) return 'dawn';
        return 'wake';
    }
    const clock = settings.clock || {};
    // Without a schedule the babyphone is a calm night light.
    if (!clock.on) return 'night';

    const m = now.getHours() * 60 + now.getMinutes();
    const sleep = minutes(clock.sleep);
    const wake = minutes(clock.wake);
    const dawn = (wake - DAWN_MIN + 1440) % 1440;
    const morningEnd = (wake + MORNING_MIN) % 1440;
    if (inRange(m, sleep, dawn)) return 'night';
    if (inRange(m, dawn, wake)) return 'dawn';
    if (inRange(m, wake, morningEnd)) return 'wake';
    return 'day';
}
