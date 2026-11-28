# Babyphone

[![Test](https://github.com/gymnae/babyphone/actions/workflows/test.yml/badge.svg)](https://github.com/gymnae/babyphone/actions/workflows/test.yml)
[![Docker image](https://github.com/gymnae/babyphone/actions/workflows/docker.yml/badge.svg)](https://github.com/gymnae/babyphone/actions/workflows/docker.yml)

**Two phones, one QR code, no account.** A self-hosted babyphone on top of LiveKit, built the same way as schnackn: vanilla JS, a small Node server, and the LiveKit client served from your own server.

| Baby station at night | Baby station, OK to get up | Parent station | The child calls |
|---|---|---|---|
| ![Night sky with a sleepy moon](docs/screenshots/baby-night.png) | ![Morning sky with a smiling sun](docs/screenshots/baby-wake.png) | ![Parent station showing sound from the baby](docs/screenshots/parent.png) | ![Alarm: your child is calling](docs/screenshots/parent-kid-call.png) |

## What it does

- **Voice-activated, one-way audio.** The baby station listens locally and only sends sound when the room gets loud. Otherwise the microphone track is muted and no audio leaves the room. It learns the room's background noise (fan, humidifier) so that noise does not count.
- **Listen live** at any time, and **picture on demand** (camera off by default).
- **Talk back** or start a **two-way video call** from the parent phone. The child sees your face full screen.
- **Wake-up clock for the child.** A moon while it is sleep time, a sunrise 15 minutes before, and a smiling sun when it is OK to get up. Set it as a nightly schedule or as a one-off nap ("sun in 1 h").
- **Power nap alarm for parents** (10 min to 1 h, +5 min snooze), so a short rest does not turn into a long one.
- **Alarms that matter:** no heartbeat from the baby station for 15 s, the child pressed the "call me" heart, baby phone battery low.
- **Kid-friendly baby screen:** a calm sky, one big heart to call mum or dad, and settings behind a 2-second hold so little hands cannot stop it.
- **Sound history:** a 3-hour strip that shows when there was sound, stored only on the parent's phone.
- English and German, picked from the browser language. Installable as an app (PWA).

## Privacy

- The first device creates a random 128-bit **family key**. Other devices get it by QR code, in the URL fragment (`/#pair=…`), which browsers never send to a server.
- The server only sees a SHA-256 hash of the key, which names the LiveKit room. **All audio and video is end-to-end encrypted** with the key (LiveKit E2EE), so neither this server nor the LiveKit server can listen in.
- The server stores nothing: no database, no accounts, no logs of content. Settings live in each phone's localStorage.

## Run it

You need a LiveKit server (the same one as schnackn works) and Node.js 20+ or Docker.

```bash
LIVEKIT_URL=wss://livekit.example.com LIVEKIT_API_KEY=… LIVEKIT_API_SECRET=… PORT=3000 npm start
```

```bash
docker run -d --name babyphone --restart unless-stopped -p 3000:3000 \
  -e LIVEKIT_URL="wss://livekit.example.com" \
  -e LIVEKIT_API_KEY="…" -e LIVEKIT_API_SECRET="…" \
  ghcr.io/gymnae/babyphone:latest
```

Or build it yourself with `docker build -t babyphone .`.

| Variable | Default | |
|---|---|---|
| `LIVEKIT_URL` | `ws://127.0.0.1:7880` | LiveKit WebSocket URL the browsers connect to |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | `devkey` / `secret` | LiveKit API credentials (dev defaults) |
| `PORT` | `3000` | HTTP port |
| `TRUST_PROXY` | `loopback` | Express `trust proxy` setting, for the rate limit behind a reverse proxy |

Serve it over HTTPS: browsers only allow the microphone, camera and encryption on secure pages (or `localhost`).

## Develop and test

```bash
docker run --rm --network host livekit/livekit-server --dev --bind 0.0.0.0   # LiveKit dev server
npm install && npm run dev                                                    # app on :3000, dev keys
npm test                                                                      # end-to-end test
```

`npm test` runs a baby station and a parent station in two headless Chromium windows, with a cry-like fake microphone. It checks pairing, encryption, voice activation, live listening, picture, video call, talk-back, the wake-up clock, the child's call, the power-nap alarm, settings sync and the connection-lost alarm. Install a browser with `npx playwright-core install chromium` or point `CHROMIUM` at one; `SCREENSHOTS=dir` saves screenshots. The same test runs on every push in GitHub Actions.

## Project layout

```
server.js            token endpoint + static files (stores nothing)
public/index.html    all screens
public/css/app.css   styles
public/js/app.js     pairing, role choice, start
public/js/link.js    LiveKit connection, E2EE, reconnects, data messages
public/js/baby.js    baby station: noise gate, camera, sky, the heart
public/js/parent.js  parent station: status, controls, alarms, power nap
public/js/sound.js   noise gate and alarm tones (Web Audio)
public/js/sky.js     wake-up clock phases
public/js/i18n.js    English and German
test/e2e.mjs         end-to-end test
```

## License

[AGPL-3.0-or-later](LICENSE). The QR code generator in `public/js/vendor/qrcode.mjs` is MIT (Kazuhiko Arase).

## Known limits of this draft

See [design.md](design.md). The most important one: **phone browsers pause pages in the background**, so the parent page has to stay open (it keeps the screen awake and has a dim mode). Reliable alerts with a locked screen need a thin native shell, which is the next step.
