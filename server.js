// Babyphone server: hands out LiveKit tokens and serves the app. It stores nothing.
//
// Privacy model: a family shares one random key, created on the first device and passed to the
// others by QR code in the URL fragment (never sent to a server). Clients send only a SHA-256
// hash of that key, which names the LiveKit room. The key itself encrypts all audio and video
// end to end, so neither this server nor the LiveKit server can listen in.
import express from 'express';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { AccessToken } from 'livekit-server-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const PORT = process.env.PORT || 3000;
const LIVEKIT_URL = process.env.LIVEKIT_URL || 'ws://127.0.0.1:7880';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY || 'devkey';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET || 'secret';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
app.use(compression());
app.use(express.json({ limit: '2kb', type: ['application/json', 'text/plain'] }));

app.use((req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), screen-wake-lock=(self)');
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

// Small in-memory rate limit for the token endpoint: babyphones reconnect, they do not hammer.
const hits = new Map();
function rateLimited(ip) {
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now - entry.start > 60_000) {
        hits.set(ip, { start: now, count: 1 });
        return false;
    }
    entry.count += 1;
    return entry.count > 30;
}
setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [ip, entry] of hits) if (entry.start < cutoff) hits.delete(ip);
}, 60_000).unref();

const ROLES = new Set(['baby', 'parent']);

app.post('/api/token', async (req, res) => {
    if (rateLimited(req.ip)) return res.status(429).json({ error: 'RATE_LIMITED' });

    const { room, role, device } = req.body || {};
    if (!/^[0-9a-f]{64}$/.test(String(room))) return res.status(400).json({ error: 'BAD_ROOM' });
    if (!ROLES.has(role)) return res.status(400).json({ error: 'BAD_ROLE' });
    if (!/^[a-z0-9]{8,32}$/.test(String(device))) return res.status(400).json({ error: 'BAD_DEVICE' });

    // One identity per device and role: a device that reconnects replaces its own stale session.
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity: `${role}-${device}`,
        name: role,
        ttl: '12h',
    });
    at.addGrant({
        roomJoin: true,
        room: `bp-${room}`,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
    });
    res.json({ token: await at.toJwt(), serverUrl: LIVEKIT_URL });
});

app.get('/healthz', (req, res) => res.send('ok'));

app.listen(PORT, () => console.log(`babyphone on :${PORT}, LiveKit at ${LIVEKIT_URL}`));
