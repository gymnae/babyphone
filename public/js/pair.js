// Adding a device, with approval.
//
// The QR code holds a one-time invite, not the family key. The new phone ("guest") and the phone
// showing the code ("host") meet in a pairing room derived from the invite, exchange their device
// keys, and both show a 4-digit code computed from the invite and both keys. Only when someone
// taps "Allow" on the host does it send the family key, encrypted for that one phone. So:
//   - a leaked invite is useless without that tap, and expires when the host closes the sheet;
//   - someone who joins with a leaked invite shows a different code than the phone in your hand,
//     and if they pose as the host, the codes on the two phones differ as well.
//
// The other way round works the same: the new phone makes the invite and shows it (#add=…), a
// family device scans it and hosts that invite. Who made the invite does not matter; the 4 digits
// and the "Allow" tap on the family device do.
import { Link } from './link.js';
import { store, deviceId, newInvite, normalizeInvite, isValidKey, INVITE_RE } from './store.js';
import { deviceKeys, myName, setMyName, wrapFor, unwrapFrom, validMember, deviceOf, memberList, addMember, replaceMembers, ensureSelf, members } from './family.js';

const enc = new TextEncoder();
const INVITE_TTL_MS = 10 * 60_000;

export const inviteLink = invite => `${location.origin}/#join=${invite}`;
/** The code a new device shows, for a family device to scan. */
export const addLink = invite => `${location.origin}/#add=${invite}`;
export const isValidInvite = code => typeof code === 'string' && INVITE_RE.test(code);

/**
 * What a scanned or typed code is: { kind: 'add', invite } (a new device's code, to let it in),
 * { kind: 'join', invite } (a family device's code, to join it), or null. A bare typed code is
 * taken as 'add': it is typed on a family device, into the field for the new device's code.
 */
export function readCode(text) {
    const s = String(text || '').trim();
    const m = /[#&](add|join)=([0-9A-Za-z-]{12,20})(?![0-9A-Za-z])/.exec(s);
    if (m) {
        const invite = normalizeInvite(m[2]);
        return invite ? { kind: m[1], invite } : null;
    }
    if (/[/#:]/.test(s)) return null;
    const invite = normalizeInvite(s);
    return invite ? { kind: 'add', invite } : null;
}

async function sas(invite, hostPub, guestPub) {
    const d = await crypto.subtle.digest('SHA-256', enc.encode(`babyphone-sas-v1|${invite}|${hostPub}|${guestPub}`));
    return String(new DataView(d).getUint32(0) % 10000).padStart(4, '0');
}
const pairInfo = (invite, guestId) => `babyphone-pair-v1|${invite}|${guestId}`;
const pairLinkFor = invite => new Link({ key: `pair:${invite}`, role: 'pair' });

/**
 * Why a pairing link cannot connect, in words people can act on:
 * busy (too many tries from this network), server (our server refused, with its code),
 * unreachable (our server cannot be reached), livekit (the connection server cannot be reached).
 */
export function problemOf(e) {
    const m = /^token (\d+)/.exec(e?.message || '');
    if (m) return m[1] === '429' ? { kind: 'busy' } : { kind: 'server', code: m[1] };
    if (e instanceof TypeError || !navigator.onLine) return { kind: 'unreachable' };
    // LiveKit's own words tell the first step ("signal connection") from the media path
    // ("pc connection": ports or TURN), for whoever looks after the server.
    return { kind: 'livekit', detail: String(e?.message || '').slice(0, 120) };
}

/** Reports connection problems of a pairing link, and when they are over. */
function watchProblems(link, onProblem) {
    link.on('connect-failed', e => { console.warn('pairing link', e); onProblem?.(problemOf(e)); })
        .on('connected', () => onProblem?.(null));
}

/**
 * Host side: shows the code, asks before letting a phone in. invite: the new phone's own code
 * (scanned from it) instead of a new one.
 */
export class Invite {
    constructor({ invite = null, onRequest, onAdded, onClosed, onProblem } = {}) {
        this.handlers = { onRequest, onAdded, onClosed, onProblem };
        this.invite = invite || newInvite();
        this.pending = null;
        this.done = false;
        this.closed = false;
    }

    async start() {
        await ensureSelf();
        this.me = await deviceKeys();
        this.link = pairLinkFor(this.invite);
        this.link.on('data', (topic, msg, p) => this.onData(topic, msg, p).catch(e => console.warn(e)));
        watchProblems(this.link, this.handlers.onProblem);
        this.timer = setTimeout(() => this.stop(), INVITE_TTL_MS);
        this.link.start().catch(e => console.warn('invite', e));
        return inviteLink(this.invite);
    }

    async onData(topic, msg, participant) {
        if (topic !== 'pair.req' || this.done || this.closed) return;
        if (!validMember(msg) || msg.id !== deviceOf(participant) || msg.id === deviceId()) return;
        // One request at a time; the phone asking repeats its request until it hears from us.
        if (this.pending && this.pending.id !== msg.id) return;
        this.link.send('pair.host', { id: deviceId(), name: myName(), pub: this.me.pub });
        if (this.pending) return;
        this.pending = msg;
        const code = await sas(this.invite, this.me.pub, msg.pub);
        this.handlers.onRequest?.({
            name: msg.name,
            code,
            allow: () => this.allow(msg),
            deny: () => this.deny(msg),
        });
    }

    async allow(req) {
        if (this.done || this.pending?.id !== req.id) return;
        this.done = true;
        // hasBaby: so the new device can suggest the role that is still missing.
        const hasBaby = store.get('role') === 'baby' || Object.values(members()).some(m => m.role === 'baby');
        const family = { k: store.get('key'), e: store.get('epoch', 0), list: memberList(), hasBaby };
        this.link.send('pair.ok', { to: req.id, w: await wrapFor(req.pub, pairInfo(this.invite, req.id), family) });
        addMember(req, { authoritative: true });
        this.handlers.onAdded?.(req);
        setTimeout(() => this.stop(), 3000);     // time for the message to arrive
    }

    deny(req) {
        if (this.pending?.id !== req.id) return;
        this.link.send('pair.no', { to: req.id });
        this.pending = null;                     // the next phone may ask
    }

    stop() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.timer);
        this.link?.stop();
        this.handlers.onClosed?.();
    }
}

/** Guest side: asks to join and waits for the host to allow it. */
export class Join {
    constructor(invite, { onCode, onAccepted, onDenied, onProblem } = {}) {
        this.invite = invite;
        this.handlers = { onCode, onAccepted, onDenied, onProblem };
        this.host = null;
        this.finished = false;
    }

    async start(name) {
        setMyName(name);
        this.me = await deviceKeys();
        const req = { id: deviceId(), name: myName(), pub: this.me.pub };
        this.link = pairLinkFor(this.invite);
        this.link.on('connected', () => this.link.send('pair.req', req))
            .on('data', (topic, msg, p) => this.onData(topic, msg, p).catch(e => console.warn(e)));
        watchProblems(this.link, this.handlers.onProblem);
        this.timer = setInterval(() => { if (!this.host && this.link.connected) this.link.send('pair.req', req); }, 2000);
        await this.link.start();
    }

    async onData(topic, msg, participant) {
        if (this.finished) return;
        const from = deviceOf(participant);
        if (topic === 'pair.host') {
            if (this.host || !validMember(msg) || msg.id !== from) return;
            this.host = msg;
            this.handlers.onCode?.(await sas(this.invite, msg.pub, this.me.pub));
        } else if (topic === 'pair.ok') {
            if (!this.host || from !== this.host.id || msg.to !== deviceId()) return;
            const family = await unwrapFrom(this.host.pub, pairInfo(this.invite, deviceId()), msg.w);
            if (!family || !isValidKey(family.k) || !Number.isSafeInteger(family.e) || !Array.isArray(family.list)) return;
            this.finish();
            store.set('key', family.k);
            store.set('epoch', family.e);
            store.set('role', null);
            replaceMembers(family.list);
            addMember(this.host);
            await ensureSelf();
            this.handlers.onAccepted?.({ hasBaby: family.hasBaby === true });
        } else if (topic === 'pair.no') {
            if (msg.to !== deviceId() || (this.host && from !== this.host.id)) return;
            this.finish();
            this.handlers.onDenied?.();
        }
    }

    finish() {
        this.finished = true;
        clearInterval(this.timer);
        this.link?.stop();
    }
}
