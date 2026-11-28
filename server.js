// Babyphone server: hands out LiveKit tokens and serves the app. It stores nothing.
//
// Privacy model: a family shares one random key, created on the first device and passed to the
// others by QR code in the URL fragment (never sent to a server). The key itself encrypts all
// audio, video and data end to end, so neither this server nor LiveKit can listen in.
//
// Joining needs proof of the key: clients send auth = SHA-256("babyphone-room:" + key), and the
// server hashes it once more to get the room name. Room names can be listed by anyone with access
// to the LiveKit server (other apps on it, logs, dashboards); a listed name cannot be turned back
// into an auth value, so it does not let anyone in.
import express from 'express';
import compression from 'compression';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { AccessToken, RoomConfiguration, TrackSource } from 'livekit-server-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Local development uses the LiveKit dev server's well-known keys. Anywhere else, refuse to start
// without real credentials instead of silently signing tokens with a public secret.
const DEV = process.argv.includes('--dev') || process.env.BABYPHONE_DEV === '1';
const env = name => process.env[name] || (DEV ? { LIVEKIT_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'secret' }[name] : undefined);
const LIVEKIT_URL = env('LIVEKIT_URL');
const LIVEKIT_API_KEY = env('LIVEKIT_API_KEY');
const LIVEKIT_API_SECRET = env('LIVEKIT_API_SECRET');
if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
    console.error('Set LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET (or start with --dev for local development).');
    process.exit(1);
}
const PORT = process.env.PORT || 3000;

const TOKEN_TTL = '10m';          // only used to connect; LiveKit renews it for live sessions
const MAX_PARTICIPANTS = 8;       // one baby station and a few parent phones

const app = express();
app.disable('x-powered-by');
// Behind a reverse proxy, set TRUST_PROXY to the proxy's address or network (e.g. 172.16.0.0/12),
// otherwise every client shares one rate-limit bucket. Never set it to "true" on a public port:
// clients could then fake their address with X-Forwarded-For.
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
app.use(compression());
app.use(express.json({ limit: '2kb', type: ['application/json', 'text/plain'] }));

// ---------- Security headers ----------
function livekitOrigins(url) {
    try {
        const u = new URL(url);
        const http = u.protocol === 'wss:' ? 'https:' : 'http:';
        return `${u.protocol}//${u.host} ${http}//${u.host}`;
    } catch {
        return '';
    }
}
const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "worker-src 'self'",
    `connect-src 'self' ${livekitOrigins(LIVEKIT_URL)}`,
    "img-src 'self' data:",
    "media-src 'self' blob:",
    "style-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), screen-wake-lock=(self), geolocation=(), payment=(), usb=()');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
});

app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders(res) { res.setHeader('Cache-Control', 'no-cache'); }
}));

// LiveKit's browser client and its encryption worker, served from this origin (no CDN).
const lkDist = path.dirname(require.resolve('livekit-client'));
const vendor = {
    '/vendor/livekit-client.umd.js': path.join(lkDist, 'livekit-client.umd.js'),
    '/vendor/livekit-client.e2ee.worker.mjs': path.join(lkDist, 'livekit-client.e2ee.worker.mjs'),
};
for (const [route, file] of Object.entries(vendor)) {
    app.get(route, (req, res) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.type('application/javascript').sendFile(file);
    });
}

// ---------- Rate limit ----------
// Per IPv4 address, per IPv6 /64 (one household or phone gets a whole /64, so single addresses are
// free to rotate). The table is capped so an attacker cannot grow it without bound.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const MAX_BUCKETS = 50_000;
const hits = new Map();

function clientKey(ip = '') {
    ip = ip.replace(/^::ffff:/, '').replace(/%.*$/, '');
    if (!ip.includes(':')) return ip;
    const [head, tail = ''] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
    return `${full.slice(0, 4).map(x => x.padStart(4, '0')).join(':')}::/64`;
}

function sweep(now) {
    for (const [k, e] of hits) if (now - e.start > WINDOW_MS) hits.delete(k);
}

function rateLimited(key) {
    const now = Date.now();
    const entry = hits.get(key);
    if (entry && now - entry.start <= WINDOW_MS) {
        entry.count += 1;
        return entry.count > MAX_PER_WINDOW;
    }
    if (!entry && hits.size >= MAX_BUCKETS) {
        sweep(now);
        if (hits.size >= MAX_BUCKETS) return true;
    }
    hits.set(key, { start: now, count: 1 });
    return false;
}
setInterval(() => sweep(Date.now()), WINDOW_MS).unref();

let warnedProxy = false;
function warnUntrustedProxy(req) {
    if (warnedProxy || !req.headers['x-forwarded-for'] || req.ip !== req.socket.remoteAddress) return;
    warnedProxy = true;
    console.warn(`Requests arrive through a proxy at ${req.ip} that is not trusted, so all clients share one rate limit. Set TRUST_PROXY to its address or network.`);
}

// ---------- Tokens ----------
const ROLES = new Set(['baby', 'parent']);

function roomNameFor(auth) {
    return `bp-${crypto.createHash('sha256').update(`babyphone-room-name:${auth}`).digest('hex')}`;
}

app.post('/api/token', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    warnUntrustedProxy(req);
    if (rateLimited(clientKey(req.ip))) return res.status(429).json({ error: 'RATE_LIMITED' });

    const { auth, role, device } = req.body || {};
    if (typeof auth !== 'string' || !/^[0-9a-f]{64}$/.test(auth)) return res.status(400).json({ error: 'BAD_AUTH' });
    if (!ROLES.has(role)) return res.status(400).json({ error: 'BAD_ROLE' });
    if (typeof device !== 'string' || !/^[a-z0-9]{8,32}$/.test(device)) return res.status(400).json({ error: 'BAD_DEVICE' });

    // One identity per device and role: a device that reconnects replaces its own stale session.
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: `${role}-${device}`,
        name: role,
        ttl: TOKEN_TTL,
    });
    at.addGrant({
        roomJoin: true,
        room: roomNameFor(auth),
        canPublish: true,
        canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA],
        canSubscribe: true,
        canPublishData: true,
        canUpdateOwnMetadata: false,
    });
    // Applied when the first device creates the room.
    at.roomConfig = new RoomConfiguration({ maxParticipants: MAX_PARTICIPANTS, emptyTimeout: 60 });
    res.json({ token: await at.toJwt(), serverUrl: LIVEKIT_URL });
});

app.get('/healthz', (req, res) => res.send('ok'));

app.listen(PORT, () => console.log(`babyphone on :${PORT}, LiveKit at ${LIVEKIT_URL}${DEV ? ' (dev mode)' : ''}`));
