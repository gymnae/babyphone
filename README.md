# Babyphone

[![Test](https://github.com/gymnae/babyphone/actions/workflows/test.yml/badge.svg)](https://github.com/gymnae/babyphone/actions/workflows/test.yml)
[![Docker image](https://github.com/gymnae/babyphone/actions/workflows/docker.yml/badge.svg)](https://github.com/gymnae/babyphone/actions/workflows/docker.yml)

**Two devices, one QR code (or a code to type), one tap to allow, no account.** A self-hosted babyphone on top of LiveKit, built the same way as schnackn: vanilla JS, a small Node server, and the LiveKit client served from your own server.

| Baby station at night | Baby station, OK to get up | Parent station | The child calls |
|---|---|---|---|
| ![Night sky with a sleepy moon](docs/screenshots/baby-night.png) | ![Morning sky with a smiling sun](docs/screenshots/baby-wake.png) | ![Parent station showing sound from the baby](docs/screenshots/parent.png) | ![Alarm: your child is calling](docs/screenshots/parent-kid-call.png) |

| Set-up, step 2: the second device | Crying alarm with the sound meter | Baby station on its side |
|---|---|---|
| ![QR code, numbered steps and a code to type](docs/screenshots/connect.png) | ![Full-screen alarm: your baby is crying, ten lights from green to red](docs/screenshots/parent-cry.png) | ![Landscape sky with the sun and the heart on the right](docs/screenshots/baby-landscape.png) |

## What it does

- **Set-up made for everyone.** The first device asks two questions (first device? baby or parent?) and then shows the code for the second device right there, with numbered steps. The second device scans it with its camera, or, without a camera (a laptop), types a 12-character code like `K7P2-M9QX-HD4A`. Both show the same four numbers, one tap on "Yes, same numbers", and the new device suggests the role still missing and starts with one more tap.
- **A sound meter like a real babyphone.** Ten lights from green to red, in four bands (quiet sounds, sounds, loud, very loud), measured above the room's own background and updated ten times a second. A mark shows where the baby station starts sending sound. When the screen is dimmed, the lights stay on, very dark, like a babyphone on the night stand. The sound history is coloured by how loud it got.
- **Crying alarm.** The baby station listens for crying: well above the background, in a baby's pitch (300–900 Hz), lasting more than a moment with breaths in between, or very loud whatever it is. The parent device then shows it full screen above everything (also the dimmed screen), rings, vibrates, puts it in the tab title (laptops), and sends a push notification when the page is in the background. It stays until someone answers ("Listen", "Talk", "Picture", "I'm on my way"), and says "Quiet again" when the crying stopped.
- **Any way up, any screen.** Charging port at the bottom? Stand the phone upside down or on its side: "Automatic" turns the picture when the phone stands on its head (most phones never do that themselves), and it can be turned by hand in 90° steps, also with rotation lock on. Both stations have layouts for phones on their side, tablets and laptops.
- **Voice-activated, one-way audio.** The baby station listens locally and only sends sound when the room gets loud. Otherwise the microphone track is muted and no audio leaves the room. It learns the room's background noise (fan, humidifier) so that noise does not count.
- **Listen live** at any time, and **picture on demand** (camera off by default). Both are on demand only: they turn off again when the parent phone that asked leaves, and are never on after a restart.
- **Direct on the home network.** When baby and parent phone share a network, they connect straight to each other: sound, picture and messages go phone to phone, not through the server. If the internet drops, they keep going over the home network (no false "connection lost" alarm). Away from home, or when a direct connection is not possible, everything goes through the server as before, without anyone having to choose. With STUN servers set up (`STUN_URLS`), phones also connect directly across networks when the routers allow it.
- **All permissions at start.** The baby station asks for microphone and camera together when it starts, the parent station for notifications, microphone and camera, so a parent turning the picture on from afar never leaves a question on the baby's screen.
- **Talk back** or start a **two-way video call** from the parent phone. The child sees your face full screen.
- **Wake-up clock for the child.** A moon while it is sleep time, a sunrise 15 minutes before, and a smiling sun when it is OK to get up. Set it as a nightly schedule or as a one-off nap ("sun in 1 h").
- **Power nap alarm for parents** (10 min to 1 h, +5 min snooze), so a short rest does not turn into a long one.
- **Alarms that matter:** no heartbeat from the baby station for 15 s, the child pressed the "call me" heart, baby phone battery low.
- **Notifications with the page closed** (opt-in): crying, the child's call, and "baby station offline", which the server notices by itself; every sound only if you want it. On iPhone this needs the app on the Home Screen.
- **Night picture:** fewer frames with longer exposure on the baby station and an optional dim red light from its screen; the parent phone smooths and brightens the picture.
- **Sleep sound:** pink or brown noise from the baby station, started from either phone, with volume and a timer that fades it out. It gets quieter while you talk to your child, and the baby station's sound detection takes it as background.
- **Devices you can see and remove.** Adding a phone needs a tap on a family phone after comparing a 4-digit code. Removing one gives everyone else a new key.
- **Kid-friendly baby screen:** a calm sky, one big heart to call mum or dad, and settings behind a 2-second hold so little hands cannot stop it.
- **Sound history:** a 3-hour strip that shows when there was sound, stored only on the parent's phone.
- English and German, picked from the browser language. Installable as an app (PWA).

## Privacy

- The first device creates a random 128-bit **family key**. It never appears in a QR code or link. To add a phone, a family phone shows a **one-time code** (60 random bits, `/#join=…` in the URL fragment, which browsers never send to a server, or typed by hand). Both phones then show the same 4 digits, and only after someone taps "Allow" does the family phone send the key, encrypted for that one phone. A screenshot of the code is useless without that tap and expires when the sheet is closed. It also works the other way round: the new device shows its own one-time code (`/#add=…`), and a family device scans it in "Add a device" (or types it); the same 4 digits and the same tap decide.
- Every phone has its own key pair. **Removing a phone** creates a new family key, encrypted separately for each remaining phone, so the removed one cannot read it. The old room is then closed and refused by the server; phones that were off at that moment are told to be added again.
- **All audio and video is end-to-end encrypted** with the key (LiveKit E2EE), so neither this server nor the LiveKit server can listen in. Data messages are additionally sealed with AES-GCM under a key derived from the family key.
- **Direct connections** are set up with sealed messages through the family room, so only family phones can set one up and the server cannot read or change the details (including the encryption fingerprints of the connection). Sound and picture are then encrypted between the two phones (DTLS-SRTP). Without `STUN_URLS`, only the phones' own network addresses are used and no outside server is contacted. There is no TURN: relaying is what LiveKit does already, end-to-end encrypted.
- **Being in the room is not enough.** Devices only trust each other after proving the key: unencrypted tracks and messages that are not sealed with the key are ignored, and messages carry a sequence number and timestamp against replays. Someone who gets into the room without the key cannot talk to your child, control the baby station or fake an "all quiet".
- To get a token, a phone proves it knows the key (it sends a hash of it). The server hashes that once more for the room name, so a room name seen on the LiveKit server cannot be used to join.
- The server keeps no content, no accounts and no family keys. Settings live on each phone. In `DATA_DIR` it keeps a small file with hashes of retired rooms, the push subscriptions of parent phones that turned notifications on, and its own push signing keys.
- **Push notifications** carry only the kind ("sound", "crying", "call", "offline") and a time, encrypted to the phone. The push service of the phone's browser (Google, Apple, Mozilla, Microsoft) sees when a notification is sent, not what it says. The server sees the same timing, which it already knows from the token requests. Without notifications turned on, nothing of this happens.

## Run it

You need a LiveKit server (the same one as schnackn works) and Node.js 20+ or Docker.

```bash
LIVEKIT_URL=wss://livekit.example.com LIVEKIT_API_KEY=… LIVEKIT_API_SECRET=… PORT=3000 npm start
```

```bash
docker run -d --name babyphone --restart unless-stopped -p 3000:3000 \
  -e LIVEKIT_URL="wss://livekit.example.com" \
  -e LIVEKIT_API_KEY="…" -e LIVEKIT_API_SECRET="…" \
  -v babyphone-data:/app/data \
  ghcr.io/gymnae/babyphone:latest
```

Or build it yourself with `docker build -t babyphone .`.

| Variable | Default | |
|---|---|---|
| `LIVEKIT_URL` | required | LiveKit WebSocket URL the browsers connect to (`wss://…`) |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | required | LiveKit API credentials. The server refuses to start without them (except with `--dev`) |
| `PORT` | `3000` | HTTP port |
| `TRUST_PROXY` | `loopback` | Address or network of your reverse proxy, e.g. `172.16.0.0/12` for a Docker network. See below |
| `DATA_DIR` | `./data` (`/app/data` in Docker) | Where the server keeps retired rooms, push subscriptions and push keys. Mount a volume here |
| `LIVEKIT_HTTP_URL` | from `LIVEKIT_URL` | LiveKit API URL, to close retired rooms and see whether a baby station is online |
| `STUN_URLS` | none | Comma-separated STUN servers for direct connections across networks, e.g. `stun:turn.example.com:3478` (your own coturn). Without them, phones connect directly only on the same network |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | generated | Push signing keys. Generated on first start and kept in `DATA_DIR`; changing them breaks existing subscriptions |

Serve it over HTTPS: browsers only allow the microphone, camera and encryption on secure pages (or `localhost`).

## Deploying safely

- **Give it its own origin**, e.g. `baby.example.com`, not a path on another app's domain. The family key lives in the browser's storage for that origin, so any script bug in another app on the same origin could read it.
- **Set `TRUST_PROXY`** to your reverse proxy's address or network. Otherwise all clients share one rate-limit bucket and anyone can block reconnects. The server logs a warning when it sees a proxy it does not trust. Never use `true` on a port the internet can reach directly.
- **Keep tokens out of logs.** Browsers send the LiveKit token in the WebSocket URL (`?access_token=…`). Tokens live 10 minutes, but if your proxy writes access logs, strip it (Caddy 2.8+):
  ```caddy
  log {
      format filter {
          request>uri query {
              delete access_token
          }
      }
  }
  ```
- **Keep `DATA_DIR` on a volume.** Without it, a container update forgets retired rooms (a removed phone's old key would get a token for its empty old room again; it still cannot reach the family) and push subscriptions (parents have to reopen the app once).
- **Sharing LiveKit with other apps** works, but those apps must not hand out tokens for rooms starting with `bp-` and must not publish room names. Encryption still protects content if they do, but strangers could fill the room (8 participants at most) or keep the baby station busy.
- Use HTTPS with HSTS at the proxy. The app sets a strict Content-Security-Policy, `frame-ancestors 'none'` and related headers itself.

## Develop and test

```bash
docker run --rm --network host livekit/livekit-server --dev --bind 127.0.0.1   # LiveKit dev server
npm install && npm run dev                                                      # app on :3000 with the dev keys
npm test                                                                        # end-to-end, security and push tests
```

The LiveKit dev server uses publicly known keys, so keep it on `127.0.0.1`.

`npm test` runs three suites in headless Chromium:
- **End to end** (`test/e2e.mjs`): a baby station and a parent station with a cry-like fake microphone. Pairing with approval, encryption, voice activation, live listening, picture, night picture, sleep sound (pink and brown measured, not mistaken for the child, ducking, timer), video call, talk-back, the wake-up clock, the child's call, the power-nap alarm, settings sync, adding a second parent phone and removing it again, adding a device the other way round (its code read back from the QR image), the connection-lost alarm, and no Content-Security-Policy violations.
- **Security** (`test/security.mjs`): intruders without the family key: one with a leaked pairing code (needs approval, gets nothing when denied, code works once), one who only knows the room name, one in the room without encryption, one with the wrong key, a removed phone that kept the old key, and a phone that was off during the removal. They must not get into the room, be heard by the child, change settings, get the new key or suppress the connection-lost alarm with fake heartbeats. Also checks headers, token claims and the room size limit.
- **Push** (`test/push.mjs`): plays the push service with a local receiver and decrypts what arrives. Sound, the child's call, "offline" when the baby station disappears (not when it is stopped), "back online", one push per minute during a long cry, only known push services as targets, retired rooms, and the service worker's notifications.

The push test needs the server started with `PUSH_EXTRA_ORIGINS=http://127.0.0.1:3999 PUSH_WATCH_MS=1000 PUSH_LOST_MS=4000`. Turning notifications on in a real browser needs the browser's push service, which headless Chromium does not have, so that one step is tested by hand.

Install a browser with `npx playwright-core install chromium` or point `CHROMIUM` at one (a full Chromium: Playwright's headless shell has no notifications, which the push test needs); `SCREENSHOTS=dir` saves screenshots. The security test talks to the LiveKit API (`LIVEKIT_HTTP_URL`, default `http://127.0.0.1:7880`, dev keys). All three run on every push in GitHub Actions.

## Project layout

```
server.js            tokens, retiring rooms, push endpoints, static files
datastore.js         the one small file the server keeps (DATA_DIR)
push.js              push notifications and the "baby station offline" watchdog
public/index.html    all screens
public/css/app.css   styles
public/js/app.js     pairing, role choice, start
public/js/link.js    LiveKit connection, E2EE, reconnects, data messages, direct connections
public/js/direct.js  direct phone-to-phone connection (WebRTC) on the home network
public/js/permissions.js  asking for all permissions at start
public/js/family.js  device keys, the device list, removing a device (new key)
public/js/pair.js    adding a device: one-time code, 4-digit check, approval
public/js/scan.js    reading a QR code with the camera (built-in reader or jsQR)
public/js/push.js    push subscription (parents), push requests (baby station)
public/js/night-view.js  brightened, smoothed night picture on the parent phone
public/sw.js         service worker: push notifications
public/js/baby.js    baby station: noise gate, camera, sky, the heart
public/js/parent.js  parent station: status, controls, alarms, power nap
public/js/sound.js   noise gate and alarm tones (Web Audio)
public/js/noise.js   sleep sound: pink and brown noise
public/js/sky.js     wake-up clock phases
public/js/i18n.js    English and German
test/e2e.mjs         end-to-end test
test/security.mjs    security regression test
test/push.mjs        push notification test
test/helpers.mjs     shared: pairing with approval, the cry signal
```

## License

[AGPL-3.0-or-later](LICENSE). The QR code generator in `public/js/vendor/qrcode.mjs` is MIT (Kazuhiko Arase). The QR code reader [jsQR](https://github.com/cozmo/jsQR) (served from `node_modules` at `/vendor/jsQR.js`, only loaded where the browser has no reader of its own) is Apache-2.0.

## Known limits of this draft

See [design.md](design.md). The most important one: **phone browsers pause pages in the background**. With notifications on, you still get sound, call and "offline" alerts with the page closed, but listening live needs the page open (it keeps the screen awake and has a dim mode). Continuous listening with a locked screen needs a thin native shell.
