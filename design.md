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
        └─────────── token server: room = sha256(key), stores nothing ┘
```

- **Room and identity:** room `bp-<sha256(key)>`, identity `<role>-<deviceId>`. A device that reconnects replaces its own stale session.
- **Encryption:** LiveKit E2EE with `ExternalE2EEKeyProvider` (PBKDF2 from the key). A browser without E2EE support is refused instead of falling back to unencrypted media.
- **Messages** (data channel, JSON):
  - `bp.state` (baby → all, lossy, every 500 ms): level, threshold, mic open, gate open, camera, call, sky phase, settings, battery. **This doubles as the heartbeat.**
  - `bp.event` (baby → all, reliable): `noise`, `quiet`, `call` (the heart).
  - `bp.cmd` (parent → baby, reliable): `set` (partial settings), `call` on/off.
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

## Tested

Automated end-to-end test (`npm test`, also in CI) with two headless Chromium phones against a LiveKit dev server, using a cry-like audio file: pairing by link, E2EE on, mic muted while quiet and sending while loud, live listening, picture on demand (960×540), two-way video call, talk-back, wake-up sky, the child's call alarm, power nap alarm, settings sync, and the connection-lost alarm after 15 s.

Not tested yet: real phones (iOS Safari and Android Chrome), background behaviour, battery drain over a night, cellular networks with TURN.

## Known limits and next steps

1. **Background on phones (most important).** Mobile browsers throttle or freeze hidden pages. iOS stops background web pages almost immediately, and Android Chrome throttles them. The parent page therefore keeps the screen awake and offers a dim mode. **Next:** wrap the same web app in Capacitor, with an Android foreground service and iOS background audio, plus a native "connection lost" alarm. The baby station is fine as a web app (screen on, plugged in).
2. **No local fallback.** Everything goes through LiveKit, so an internet outage stops the babyphone even when both phones share the Wi-Fi. Running LiveKit on a home server avoids this. A native shell could add a direct LAN WebRTC fallback.
3. **The pairing link is the only secret.** There is no way to revoke one device. Re-pairing creates a new key, and all devices must scan again. A later version could rotate keys from the baby station.
4. **One baby station per family.** Supporting several rooms or children would need a station name in the state messages and a picker on the parent side.
5. **Camera at night** shows little without IR. Leaving the camera off by default saves battery, and audio is the primary signal.
6. **Integration with schnackn:** this is a separate app on purpose, because schnackn's rooms disappear and this one is permanent. It could still run under the same Node server at `/baby` (same LiveKit, same token code) if you want one deployment.
7. Ideas: white noise or lullabies on the baby station (needs the gate to ignore its own playback), a "nightlight" brightness schedule, a temperature reading where the phone has a sensor, and a short daily report.
