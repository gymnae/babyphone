# Babyphone — design notes

## Goal

A babyphone as easy and private as schnackn: two phones you already own, one QR code, no account, no content stored. The parent side should be calm and friendly at night, and the baby side should be made for a small child.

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
        └─ server: room = sha256(sha256(key)), retired rooms, opt-in push ┘
```

- **Joining:** the phone sends `auth = SHA-256("babyphone-room:" + key)`; the server derives the room `bp-` + `SHA-256("babyphone-room-name:" + auth)`. Identity is `<role>-<deviceId>`, so a device that reconnects replaces its own stale session. Tokens live 10 minutes, allow only microphone and camera, and the room holds at most 8 participants.
- **Encryption:** LiveKit E2EE with `ExternalE2EEKeyProvider` (PBKDF2 from the key) for audio, video and data. A browser without E2EE support is refused instead of falling back to unencrypted media.
- **Trust:** being in the room proves nothing (other apps on the LiveKit server, a leaked token or the server operator can put someone in it). A participant becomes *verified* only by sending a message sealed with the family key. Only verified participants count as family, and only their **encrypted** tracks are played. Unencrypted tracks are unsubscribed.
- **Sealed messages:** LiveKit 2.25 reports decrypted and plain data packets the same way (the sender leaves `EncryptedPacket.encryptionType` unset), so the app seals every message itself: AES-GCM-256, key from HKDF over the family key, topic as associated data. Inside: `{ p: topic, r: role, d: device, s: sender session, n: sequence, t: time, m: message }`. Receivers check that role and device match the identity the server assigned, that `n` grows per sender session and topic (no replays) and that `t` is within 60 s (phones should use automatic time).
- **Messages:**
  - `bp.state` (baby → all, lossy, every 500 ms): level, threshold, `lv` (dB above the background for each 100 ms since the last state), `thr` (the gate's threshold on that scale), `cry`, mic open, gate open, camera, call, sky phase, settings, battery. **This doubles as the heartbeat.**
  - `bp.event` (baby → all, reliable): `noise`, `quiet`, `cry`, `calm`, `call` (the heart).
  - `bp.cmd` (parent → baby, reliable): `set` (partial settings), `call` on/off.
  - `bp.hello` (parent → all, every 5 s): lets the baby station verify parent phones.
  - `bp.member` / `bp.members` (all, on connect, on new participants, every 60 s): a device's own name and public key, and every device it knows of.
  - `bp.rekey` / `bp.rekey-ack`: the new key after a removal (below).
- **Settings belong to the baby station** and are stored there. Parents send changes and read the result from `bp.state`, so several parent phones stay in sync.

## Devices: adding, listing, removing (`family.js`, `pair.js`)

**Device keys.** Every phone has its own ECDH P-256 key pair (stored next to the family key in localStorage, which holds the more valuable secret anyway). It announces `{ id, name, pub }` in the family room, sealed with the family key, so only family members can announce themselves and the server-assigned identity proves the id. Every phone keeps the list. Families paired before this existed fill their list the same way.

**Adding a phone (pairing with approval).**
1. A family phone ("host") creates a one-time invite and shows `/#join=<invite>` as a QR code, and the invite itself as `XXXX-XXXX-XXXX` to type on a device without a camera. The invite is 12 characters of Crockford base32 (60 random bits; O, I and L are read as 0, 1, 1). It does not need 128 bits: it only opens a pairing room for 10 minutes (behind the token endpoint's rate limit), and the family key is only sent after an "Allow" with a matching 4-digit code, encrypted to the new device's own key. Someone who guesses or reads the invite learns nothing by watching, and an active attacker shows a different 4-digit code. The host joins a pairing room derived from the invite (role `pair`: data only, at most 3 participants, no microphone or camera).
2. The new phone ("guest") joins the same room and sends `pair.req { id, name, pub }`; the host answers `pair.host { id, name, pub }`. Both messages are sealed with the invite.
3. Both show `SHA-256("babyphone-sas-v1|" + invite + "|" + hostPub + "|" + guestPub)` as 4 digits. A stranger with a leaked invite has a different key, so the host shows a different code than the phone in your hand; someone posing as the host makes the guest show a different code.
4. On "Allow", the host sends `pair.ok`: the family key, epoch and member list, encrypted for the guest (ECDH host ↔ guest, HKDF, AES-GCM). "No" lets the next phone ask. The invite ends after one success, when the sheet closes, or after 10 minutes.

**The other way round.** The new device can make the invite instead: "Another device already has it" shows its own `/#add=<invite>` as a QR code and as text, and joins the pairing room as guest right away (repeating `pair.req`, a fresh invite every 10 minutes). A family device scans it in "Add a device" → "Scan its code" (`scan.js`: the browser's `BarcodeDetector` where it reads QR codes, jsQR otherwise; the picture never leaves the device), or types it, or opens the `#add=` link from the system camera. It then hosts that invite exactly as above. Nothing else changes: who made the invite does not matter, the 4 digits and the "Allow" tap on the family device do. A family device's own `#join=` code is refused there with a hint, and a device without a family that opens an `#add=` link is told to scan it on a family device.

**Removing a phone.**
1. The remover creates a new family key and wraps it for every remaining member with that member's public key (`babyphone-rekey-v1|epoch|id`). It sends `bp.rekey { e, by, list, w: { id: wrapped } }` in the old room.
2. Online members unwrap it with the sender's public key from their own list (so it proves who sent it), acknowledge, and move to the new room. The removed phone finds no entry for itself and shows "removed".
3. The remover waits for the acknowledgements (5 s at most), then calls `/api/retire` with the old room proof: the server refuses tokens for the old room from then on (`410`), drops its push subscriptions, and closes the LiveKit room, which disconnects the removed phone.
4. A phone that was off gets `410` when it comes back and is asked to be added again. Forwarding the new key to it automatically would need a device to wait in the old room, where the removed phone could also be; re-adding is simpler and safe.

Any family member can remove any other, as any member could already do everything else. If two members remove each other at the same moment, the first `bp.rekey` wins for everyone who receives it.

## Push notifications (`push.js`, `public/js/push.js`, `public/sw.js`)

- Opt-in on each parent phone ("Notifications"). The phone subscribes with its browser's push service and registers the subscription with the server under its room proof. It re-registers after a new key, and unregisters on "Stop listening".
- **"Offline" comes from the server**, because a frozen parent page cannot notice anything: every 10 s the server asks LiveKit who is in each room with subscribers. If a baby station was there and has been gone for 20 s, it pushes "offline", and "back online" when it returns. "Stop babyphone" tells the server first, so stopping on purpose is not an alarm. The server sees only identities in the room, never content. A participant that claims to be a baby station (`baby-…`) would hide a real outage from the server; the open parent page still checks the encrypted heartbeat itself.
- **"Sound" and "call" come from the baby station**, which asks the server (with its room proof). The server sends at most one sound push a minute and one call push every 15 s per room.
- The payload is `{ k: kind, t: time }`, encrypted to the browser (RFC 8291, aes128gcm) and signed with the server's VAPID key. Pushes go only to known push services (Google, Apple, Mozilla, Microsoft), without following redirects, so the server cannot be used to send requests elsewhere.
- The service worker shows the notification. While a babyphone page is open and visible, that page raises its own alarm, so the service worker shows the push silently and removes it at once. "Offline" and "call" stay until tapped.
- On iPhone, web push only works for apps added to the Home Screen (iOS 16.4+). The settings sheet says so.

## Onboarding (`app.js`)

Made for people who have never paired anything:

- **Welcome:** two choices only, "This is our first device" and "Another device already has it". The second shows this device's own code for a family device to scan ("Add a device" → "Scan its code"), and below it takes the family device's code, typed (or a pasted link).
- **First device:** role (step 1 of 2), then the pairing panel right on the screen (step 2 of 2) instead of in a menu: QR code, three numbered steps, the address and the code to type. After "Yes, same numbers", its "Done" button reads "Start baby station" and starts it. "Connect it later, start now" skips.
- **New device:** after it is let in, it says "Connected!", suggests the role the family is missing (the host sends `hasBaby` with the key) and starts with the tap on the role. Every start comes from a tap, which browsers need for microphone and sound.
- The same panel (`ui.js` `startPairing`) is used by "Add a device" later. A parent station alone in its family offers "Connect the baby station" in the main panel.

## Sound meter and crying (`sound.js`, `meter.js`)

- **Levels** are dB above the room's background (the gate's learned floor, but not below −70 dBFS), so a fan or humidifier reads as zero and the scale does not depend much on the phone's microphone. Ten lights at 5, 9, … 41 dB, in four bands: 1–3 quiet sounds, 4–6 sounds, 7–8 loud, 9–10 very loud. The parent plays the 100 ms values back at their own pace (half a second late), falls back smoothly, holds peaks for 1.5 s, and names the loudest band of the last 3 s.
- **Crying** is decided on the baby station, which has the sound also while nothing is sent. A 100 ms frame counts when it is at least 20 dB above the background and above −55 dBFS, and either voiced at 300–900 Hz (normalised autocorrelation ≥ 0.5 with a clear peak inside the range and a dip before it; rumble, fans and noise decay smoothly and fail, adult voices sit at 85–255 Hz) or louder than −15 dBFS (screaming, whatever its pitch). Crying = 12 such frames within 3 s; calm again after 15 s without one. Frames while the gate relearns (the baby station's own sleep sound) do not count.
- **Alarm on the parent:** priority below "no connection", above the child's call. Full screen (above the dimmed screen), a repeating tone with room between notes, vibration, the tab title, a notification or push. One alarm per crying episode; when it is calm again, the alarm goes quiet and says from when to when, but stays until answered. Each parent device can turn it off.
- **Push:** a `cry` kind (at most one a minute per room). A subscription can be `quiet`: then it gets no push for every sound, only crying, the call and "offline". That is the default; "Also notify for quieter sounds" turns it off.
- Known limits: the absolute levels (−55 and −15 dBFS) are guesses for phone microphones without auto gain and need checking on real phones. High steady beeps (a smoke alarm) pass the pitch check and would count as crying, which is arguably right.

## Screen direction and layouts (`orient.js`, `app.css`)

- The whole app sits in `#app`, which `html[data-rot]` turns by 0, 90, 180 or 270°. For 90/270 it swaps width and height first. Dialogs are drawn in the top layer, outside `#app`, so they get the same rotation themselves. Overlays (alarm, dim, toast) live in `#app` but outside the scroller, so they turn with it and stay in place.
- **Automatic** only handles what phones leave out: the browser still shows portrait the normal way up (`screen.orientation.angle` 0), but `deviceorientation` says the phone stands on its head (beta < −35° for 1.2 s). Lying flat keeps the current direction. When the browser turns the page itself (landscape), it wins. iPhones ask before a page may read the sensor; the baby station asks on its start tap.
- Layouts ask `#app` (a CSS size container), not the viewport, so a phone turned by the app gets the landscape layout too. Parent: one column on phones; on phones lying on their side, status and controls on the left and cards on the right; from 880 px (laptops, tablets) a sticky status column and cards in two columns. Baby station: the sky's frame widens when the screen is wider than tall (the art extends past the portrait frame on all sides), and the heart moves to the right.

## Night picture

- **Baby station:** 8 frames a second instead of 15, so the camera's automatic exposure can use longer exposure times; where the browser allows it (Android Chrome), exposure compensation set to maximum. A running camera keeps its capture settings, so switching night mode restarts the track. In a video call it is daylight again.
- **Red light:** the baby station's screen turns dim red while the night picture is on. The screen faces the bed, and red light disturbs sleep the least. It can be turned off.
- **Parent phone (`night-view.js`):** draws the picture into a canvas as a running average (each frame 30 %), which removes much of the sensor noise in a slow stream, and lifts the brightness towards a steady level (gain 1–4×, measured on a 32×18 copy five times a second). Nothing changes on the baby station for this.
- An infrared lamp does not help: most phone cameras filter infrared out.

## Sleep sound (`noise.js`)

- Pink noise (Paul Kellet's filter, equal energy per octave) or brown noise (integrated white noise, 3 dB less per octave). It is made on the baby station as a 20-second buffer whose end crossfades into its start, so the loop has no seam and needs no audio files. Both are normalised to the same loudness.
- A setting of the baby station like the others (`noise`, `noiseVol`, `noiseMin`). Parents change it from their phone; the baby station's sheet has a quick on/off. The timer (30 min, 1 h, 2 h or none) runs on the baby station from when the sound starts and ends with a 30-second fade.
- While a parent talks or is in a video call, the sound drops to 30 %, so the child hears them.
- **The baby station hears itself.** Its own microphone picks up the sound, which would open the noise gate and keep it open all night. Whenever the sound starts or gets louder, the gate *relearns* for a few seconds: it takes the new level as background and does not open. Afterwards the usual rule applies: sound has to be 10 dB above the background. Crying over the noise still comes through; very soft sounds may not, which the card says. Echo cancellation may remove part of the sound too, but that cannot be relied on for sound the page plays itself.
- The test plays the real output into two gates, one relearning and one not, and checks that the sound opens only the second, that a cry-like tone over it still opens the first, and that brown and pink have the expected spectral tilt (12 dB and 0 dB between the 100–200 Hz and 1.6–3.2 kHz octaves).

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

`test/security.mjs` plays intruders without the family key: one with a leaked pairing code (no key inside it; denied, gets nothing; the code works once), one who only knows the room name (gets no token for it), one in the room without encryption and one with the wrong key (not heard by the child, commands ignored, not counted as family), a removed phone that kept the old key (told so, token refused, old room closed, never sees the new key), a phone that was off during the removal (told to be added again), and fake "all quiet" heartbeats after the real baby station left (the connection-lost alarm still goes off). It fails against the earlier, trusting version of `link.js`.

`test/push.mjs` plays the push service and checks what arrives (decrypted, as a browser would), when, and what does not arrive.

## Tested

Automated end-to-end test (`npm test`, also in CI) with two headless Chromium phones against a LiveKit dev server, using a cry-like audio file: the first set-up with the second device in the same flow, a device added with a typed code, the sound meter, crying → alarm, the cry detector against brown noise and a deep voice, turning the screen (by hand and from the tilt sensor), landscape and laptop layouts, pairing with approval, E2EE on, mic muted while quiet and sending while loud, live listening, picture on demand (960×540), night picture, sleep sound, two-way video call, talk-back, wake-up sky, the child's call alarm, power nap alarm, settings sync, adding and removing a device, and the connection-lost alarm after 15 s.

Not tested yet: real phones (iOS Safari and Android Chrome), the cry detector with real babies and real phone microphones, the tilt sensor on real phones, turning notifications on in a real browser (headless Chromium has no push service), background behaviour, the night picture in real darkness, battery drain over a night, cellular networks with TURN.

## Known limits and next steps

1. **Background on phones (most important).** Mobile browsers throttle or freeze hidden pages. iOS stops background web pages almost immediately, and Android Chrome throttles them. Push notifications now cover the alerts (sound, call, offline) with the page closed. Listening live still needs the page open, so it keeps the screen awake and offers a dim mode. **Next:** wrap the same web app in Capacitor, with an Android foreground service and iOS background audio. Android apps can be installed as an APK without a store account; iOS needs a Mac (a free Apple ID allows 7-day builds). The baby station is fine as a web app (screen on, plugged in).
2. **No local fallback.** Everything goes through LiveKit, so an internet outage stops the babyphone even when both phones share the Wi-Fi. Running LiveKit on a home server avoids this. A native shell could add a direct LAN WebRTC fallback.
3. **Devices** can now be added only with approval and removed one by one (see "Devices" above). Still open: a phone that was off during a removal has to be added again by hand, and the 4-digit check relies on people actually comparing the codes.
4. **One baby station per family.** Supporting several rooms or children would need a station name in the state messages and a picker on the parent side.
5. **Camera at night:** the night picture (above) helps in dim light, but in real darkness a phone camera sees little. Leaving the camera off by default saves battery, and audio is the primary signal.
6. **Integration with schnackn:** this is a separate app on purpose, because schnackn's rooms disappear and this one is permanent. It can share schnackn's LiveKit server, but it should run on its own origin (e.g. `baby.example.com`), not under schnackn's domain: the family key is in the browser storage of that origin. Other apps on the same LiveKit must not issue tokens for `bp-` rooms or publish room names.
7. Ideas: lullabies on the baby station (the gate relearns for steady sleep sounds; music is not steady), a "nightlight" brightness schedule, a temperature reading where the phone has a sensor, and a short daily report.
