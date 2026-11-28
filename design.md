# Babyphone — design notes (draft 1)

## Goal

A babyphone as easy and private as schnackn: two phones you already own, one QR code, no account, nothing stored. The parent side should be calm and friendly at night, and the baby side should be made for a small child.

## Roles

| | Baby station | Parent station |
|---|---|---|
| Where | Next to the bed, plugged in, screen facing the child | With the parent |
| Sends | Microphone, only while loud; camera on request; state twice a second | Voice (talk), face (video call), commands |
| Shows | The sky (moon, dawn, sun), a heart to call, the parent's face in a call | Sound status, picture, controls, alarms |

Any number of parent stations can join. One baby station per family in this draft.

## How it works

```
 parent phone(s)  ⇄  LiveKit (SFU, sees only encrypted frames)  ⇄  baby phone
        ↑                                                          ↑
        └──── token server: room = sha256(sha256(key)), stores nothing ┘
```

- **Joining:** the phone sends `auth = SHA-256("babyphone-room:" + key)`; the server derives the room `bp-` + `SHA-256("babyphone-room-name:" + auth)`. Identity is `<role>-<deviceId>`, so a device that reconnects replaces its own stale session. Tokens live 10 minutes, allow only microphone and camera, and the room holds at most 8 participants.
- **Encryption:** LiveKit E2EE with `ExternalE2EEKeyProvider` (PBKDF2 from the key) for audio, video and data. A browser without E2EE support is refused instead of falling back to unencrypted media.
- **Trust:** being in the room proves nothing (other apps on the LiveKit server, a leaked token or the server operator can put someone in it). A participant becomes *verified* only by sending a message sealed with the family key. Only verified participants count as family, and only their **encrypted** tracks are played. Unencrypted tracks are unsubscribed.
- **Sealed messages:** LiveKit 2.25 reports decrypted and plain data packets the same way (the sender leaves `EncryptedPacket.encryptionType` unset), so the app seals every message itself: AES-GCM-256, key from HKDF over the family key, topic as associated data. Inside: `{ p: topic, r: role, d: device, s: sender session, n: sequence, t: time, m: message }`. Receivers check that role and device match the identity the server assigned, that `n` grows per sender session and topic (no replays) and that `t` is within 60 s (phones should use automatic time).
- **Messages:**
  - `bp.state` (baby → all, lossy, every 500 ms): level, threshold, mic open, gate open, camera, call, sky phase, settings, battery. **This doubles as the heartbeat.**
  - `bp.event` (baby → all, reliable): `noise`, `quiet`, `call` (the heart).
  - `bp.cmd` (parent → baby, reliable): `set` (partial settings), `call` on/off.
  - `bp.hello` (parent → all, every 5 s): lets the baby station verify parent phones.
- **Settings belong to the baby station** and are stored there. Parents send changes and read the result from `bp.state`, so several parent phones stay in sync.

## Noise gate (baby station)

- Analyses the raw microphone. A *clone* of that track is published, so muting the published track never deafens the gate.
- Threshold: from −25 dBFS (sensitivity 0, only crying) to −60 dBFS (sensitivity 1, rustling), and always at least 10 dB above the learned background noise.
- Opens when 2 of the last 4 frames (100 ms each) are loud, so single clicks and knocks are ignored. Stays open for 8 s after the last loud frame.
- Capture runs with echo cancellation on (so the parent's voice from the baby phone's speaker is not sent back), and noise suppression and auto gain off (they would remove or pump soft baby sounds).

## Alarms (parent station)

| Alarm | Trigger | Sound |
|---|---|---|
| No connection | No `bp.state` for 15 s, or own connection down for 15 s | Urgent two-tone, repeating, vibration |
| Child is calling | The heart was pressed (30 s cooldown) | Friendly ring, repeating |
| Power nap over | Timer reached (stored as an end time, so it survives reloads) | Rising tones, getting louder |
| Battery low | Baby phone ≤ 15 % and not charging (Chrome/Android only) | One chime |

Sound itself is not an alarm: the parent hears the baby, the phone vibrates, and a notification is shown if the page is in the background and notifications are on.

## Wake-up clock

`night` → `dawn` (15 min before) → `wake` (60 min, or 30 min after a nap) → `day`. Without a schedule, the screen stays a calm night sky. A one-off nap ("sun in 1 h") overrides the schedule. The soft night light can be turned off for a near-black screen.

## Security tests

`test/security.mjs` plays intruders without the family key: one who only knows the room name (gets no token for it), one in the room without encryption and one with the wrong key (not heard by the child, commands ignored, not counted as family), and fake "all quiet" heartbeats after the real baby station left (the connection-lost alarm still goes off). It fails against the earlier, trusting version of `link.js`.

## Tested

Automated end-to-end test (`npm test`, also in CI) with two headless Chromium phones against a LiveKit dev server, using a cry-like audio file: pairing by link, E2EE on, mic muted while quiet and sending while loud, live listening, picture on demand (960×540), two-way video call, talk-back, wake-up sky, the child's call alarm, power nap alarm, settings sync, and the connection-lost alarm after 15 s.

Not tested yet: real phones (iOS Safari and Android Chrome), background behaviour, battery drain over a night, cellular networks with TURN.

## Known limits and next steps

1. **Background on phones (most important).** Mobile browsers throttle or freeze hidden pages. iOS stops background web pages almost immediately, and Android Chrome throttles them. The parent page therefore keeps the screen awake and offers a dim mode. **Next:** wrap the same web app in Capacitor, with an Android foreground service and iOS background audio, plus a native "connection lost" alarm. The baby station is fine as a web app (screen on, plugged in).
2. **No local fallback.** Everything goes through LiveKit, so an internet outage stops the babyphone even when both phones share the Wi-Fi. Running LiveKit on a home server avoids this. A native shell could add a direct LAN WebRTC fallback.
3. **The pairing link is the only secret.** There is no way to revoke one device. Re-pairing creates a new key, and all devices must scan again. A later version could rotate keys from the baby station.
4. **One baby station per family.** Supporting several rooms or children would need a station name in the state messages and a picker on the parent side.
5. **Camera at night** shows little without IR. Leaving the camera off by default saves battery, and audio is the primary signal.
6. **Integration with schnackn:** this is a separate app on purpose, because schnackn's rooms disappear and this one is permanent. It can share schnackn's LiveKit server, but it should run on its own origin (e.g. `baby.example.com`), not under schnackn's domain: the family key is in the browser storage of that origin. Other apps on the same LiveKit must not issue tokens for `bp-` rooms or publish room names.
7. Ideas: white noise or lullabies on the baby station (needs the gate to ignore its own playback), a "nightlight" brightness schedule, a temperature reading where the phone has a sensor, and a short daily report.
