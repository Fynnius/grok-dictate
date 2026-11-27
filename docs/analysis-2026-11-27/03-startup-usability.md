# 03 — Time-to-ready, daily usability, macOS integration

Grok Dictate 0.6.0 (`dev`), analysed 2026-11-27. Read-only: no repo files changed, the running app was not restarted.

**Sources.** Code under `src/main/`, `native/Sources/`, `electron-builder.yml`. Measurements come from `~/Library/Logs/grok-dictate/main.log` plus `main.log.1`, covering 2026-11-21 09:35Z to 2026-11-27 17:14Z: 15,022 lines, **139 timed sessions** and 2 app launches. Outcome counts come from `history.json` and its pending journal, using only fields (target app, tier, inserted, cancelled) and never `text`. The bundle facts come from the installed `/Applications/Grok Dictate.app` and its extracted `app.asar`.

**Already known, not repeated here.** Clipboard replacement and no restore (decided). The paste-tier receipt and the 120-unit threshold. HUD screen-reader access (listed as "not claimed" in `report-latency-ux-2026-08-22.md`). Pre-warming `getUserMedia` (rejected). The AirPods HFP wedge that 0.6.0 targets (see finding 1, which is a _new_ failure inside that fix).

---

## Ranked summary

| #   | Finding                                                                                                                                | Impact                                                                                 | Effort                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------- |
| 1   | Capture engine rebuild loop when a Bluetooth headset is the default input. Live holds record **zero** PCM                              | Dictation silently produces nothing, with a misleading error                           | M                      |
| 2   | Accessibility grant never re-checked after launch, and ad-hoc `cdhash` identity resets TCC on every update                             | `Fn` stays dead after granting or updating, until relaunch                             | S (poll) / M (signing) |
| 3   | Grok CLI auto-renew runs even when Dictation via = grok.com. It blocks startup 3–5 s and spawns the CLI every minute during dark wakes | Wasted CPU and wakeups at login and overnight. Slower "ready"                          | S                      |
| 4   | First-launch Sign in window ignores the grok.com transport                                                                             | A grok.com-only user gets an API-key window on every launch                            | S                      |
| 5   | No sleep/wake or offline handling. A connect error cancels capture, so speech after it is never recorded                               | The first press after opening the lid can lose the whole utterance                     | M                      |
| 6   | No single-instance lock                                                                                                                | Two taps lead to double sessions and double inserts (dev plus packaged, or two copies) | S                      |
| 7   | Short cmux dictations now take the type route: AX is accepted and discarded, then Unicode                                              | Text can be dropped by xterm.js kitty mode (cross-ref insertion)                       | S                      |
| 8   | Bundle carries 14 MB of iCloud duplicates, 16.7 MB of unused React `node_modules`, and 47 MB of Chromium locales                       | 327 MB app / 122 MB zip, of which about 77 MB is removable                             | S                      |
| 9   | Settings shows a no-op "Microphone processing" toggle; error copy says "xAI" on the grok.com path                                      | Confusing settings and messages                                                        | S                      |
| 10  | Per-dictation latency is healthy; small wins remain                                                                                    | Release→text 280 ms median                                                             | S–M                    |
| 11  | Log hygiene: sync append per line, and spam rotates the startup record away                                                            | Diagnostics lost within hours                                                          | S                      |
| 12  | Smaller items: passkey Chrome profile (103 MB) kept forever, Esc stolen during long hands-free turns, App Nap unmeasured               | Minor                                                                                  | S                      |

---

## Measured timelines

### Startup (two launches in the log)

| Mark                                                      | Login launch 2026-11-27 (token near expiry) | Manual relaunch 2026-11-21 |
| --------------------------------------------------------- | ------------------------------------------- | -------------------------- |
| process exec (`ps lstart`, 1 s resolution)                | ≈ −1.4 s                                    | —                          |
| `starting helper` / capture spawn (first log line)        | 0 ms                                        | 0 ms                       |
| `tray ready`                                              | +284 ms                                     | +113 ms                    |
| `helper ready`                                            | +385 ms                                     | +124 ms                    |
| `event tap installed` → **`Fn` works**                    | **+413 ms**                                 | **+125 ms**                |
| `hud window created`                                      | +1,130 ms                                   | +280 ms                    |
| `grok models` renew (awaited)                             | +1,155 → +4,316 ms (**3,161 ms**)           | skipped                    |
| `grok-dictate ready` (sign-in decision, auto-renew armed) | **+4,318 ms**                               | +286 ms                    |

The hotkey path is **not** blocked by auth: the orchestrator and helper start synchronously in `main()` (`src/main/index.ts:139`, `:247`), before `whenReady`. What the CLI renewal blocks is everything after `index.ts:527`: the `ready` line, the sign-in decision and `startAutoRenew`. At login it also competes with every other login item for CPU. A press inside the first ~1.1 s gets no HUD, because the HUD is created later (`index.ts:521`).

### Per dictation (139 sessions, 2026-11-21 → 27)

| Span                                     |   n |   p10 |  median |   p90 |   max |
| ---------------------------------------- | --: | ----: | ------: | ----: | ----: |
| `Fn` → device open (warm graph)          | 138 |    43 |  **53** |    62 |   103 |
| device open → first PCM in main          | 129 |   200 | **201** |   207 |   209 |
| `Fn` → first PCM in main                 | 129 |   244 |     254 |   261 |   279 |
| `Fn` → STT session ready (`socket_open`) | 130 |   393 | **426** |   505 |   683 |
| ready → first partial (server)           |  99 | 1,038 |   1,119 | 3,106 | 9,059 |
| `audio_done` → final transcript          |  94 |   108 |     203 |   296 |   552 |
| final → `insert_begin`                   |  86 |     0 |       0 |     1 |     1 |
| `insert_begin` → `insert_end`            |  86 |    10 |      81 |   110 |   123 |
| **`audio_done` → text inserted**         |  86 |   179 | **272** |   383 |   636 |
| real holds: key up → text inserted       |   7 |   226 | **277** |     — |     — |

Usage shape: 131 of 139 sessions were hands-free (`hold converted to hands-free`, 118 lines). Median session 20.8 s, p90 155 s. Median transcript 179 chars. All 138 device opens were `built_in` (finding 1 explains why that is not reassuring). In the last two weeks 38 of 173 history rows were cancelled, with 25 Esc presses in the log.

---

## 1. Capture rebuild loop with a Bluetooth default input (0.6.0 `preferBuiltInMic`)

> Overlaps the idle-CPU and "speech not transcribed" analysts. Included because this is the AirPods/device-change recovery path in my scope, and the user-visible result is _total_ silence, not partial loss.

**Evidence.**

- 11,610 of 15,022 log lines (77 %) are one stderr message, `default input is a Bluetooth headset; capturing from the built-in microphone`. They arrive every **~160–220 ms** in bursts: 5,306 lines in the hour from 2026-11-27 14:00Z, 3,334 at 2026-11-23 16:00Z, 1,027 at 2026-11-21 09:00Z.
- During a burst, a live session logs `engine start 140–162 ms (cold)` plus `engine restarted after a device change` at the same ~200 ms cadence. That is a full graph rebuild 5 times a second while the user speaks.
- 2026-11-27 14:40–14:52Z: four consecutive sessions (3.3 s, 4.0 s, 2.5 s, 10.0 s) ended with **`pcm_chunks=0`**, `peak=0 rms=0`, 0 finals. The last one was `stt_no_speech, sentSec 0`. The user would have seen "The microphone sent no sound", and its hint tells them to _reconnect the Bluetooth headset_ (`machine.ts:906-912`), which is the device 0.6.0 deliberately does not record from.

**Likely mechanism (needs a confirming run).** In `native/Sources/grok-dictate-capture/Engine.swift`:

- `handleConfigurationChange()` (`:377-411`) clears `converter` and `hardwareFormat` and then calls `start()` (live) or `prepareIdle()` (idle).
- Both go to `ensureGraph()` (`:210`), whose reuse check needs `converter != nil` and `hardwareFormatStillValid()` (`:317`). With both cleared it can never reuse, so it **always rebuilds a new `AVAudioEngine`**.
- `finishRebuild()` calls `input.auAudioUnit.setDeviceID(builtIn)` (`:282`), which changes the engine's configuration. `observe(engine)` is registered at the end of the same function (`:313`), and the `AVAudioEngineConfigurationChange` that the pin caused is delivered afterwards on `OperationQueue.main`. That triggers another rebuild, and the loop never ends.
- The loop stops only when the system's default input stops being Bluetooth.

**Impact.** This is the most user-visible fault in the log. With AirPods connected, dictation can fail on every press for minutes at a time (the 0.6.0 headline scenario), with wrong advice on screen. While idle it is a 5 Hz engine rebuild and a sync log write: energy cost and log churn (finding 11).

**Fix.**

1. In `handleConfigurationChange`, re-read the target and the hardware format first. If the pinned device is unchanged and alive and the format is the same, **reinstall the tap / restart IO on the existing engine** instead of clearing state.
2. Ignore the first configuration change that arrives within ~250 ms of a rebuild this process made itself (a self-inflicted notification).
3. Add a circuit breaker: if more than 3 rebuilds happen in 2 s, stop pinning for this hold, log once, and record from the default.
4. Log the Bluetooth message on _transition_ only.
5. Make `noSpeechCopy` aware of the pin. When `device.transport == built_in` and `peak == 0`, the hint should not mention reconnecting a headset.

Test: drive `handleConfigurationChange` with a stub engine and assert at most one rebuild per external change.

**Risk.** Medium: AVAudioEngine state transitions are what aborted the process in 0.4.0, so keep every change behind `GDCatchException`. **Effort.** M.

---

## 2. `Fn` stays dead after granting Accessibility, and every update revokes it

**Evidence.**

- `HelperApp.swift:215 publishPermissionsIfChanged()` is the only code that retries installing the tap once Accessibility is granted. It is called at startup (`:148`) and from the Secure Input change callback (`:154`), and nowhere else. The 1 s `SecureInputMonitor` timer only calls back on a Secure Input _change_ (`SecureInputMonitor.swift:66-70`).
- So a user who follows the tray's **Open Accessibility…** (`tray/menu.ts:291`) and flips the switch still has a dead `Fn`. It stays dead until they relaunch the app or happen to lock and unlock the screen. The tray keeps saying "⚠️ Accessibility permission is needed".
- `codesign -dr -` on the installed app and helper prints `designated => cdhash H"…"`. Ad-hoc signing (`scripts/package.sh:120`) ties every TCC grant to the exact binary hash, so each rebuild or release is a new identity to TCC. `docs/permissions.md` states this. The insertion report counted **7 Accessibility errors after app updates**. In System Settings the old toggle often still _shows_ as on while it does not apply to the new binary, which is the most confusing state for a user.

**Fix.**

- (a) **S:** while `tap?.isEnabled != true`, call `publishPermissionsIfChanged()` from the existing 1 s timer. `AXIsProcessTrusted()` is cheap, and the existing tracker suppresses repeats. Also send a `permissions` frame so the tray flips to Ready without a relaunch.
- (b) **M:** sign local builds with a stable self-signed code-signing certificate (`codesign --sign "Grok Dictate Local"`). The designated requirement then becomes identifier plus certificate, and grants survive rebuilds. Releases still need Developer ID plus notarization for the same effect for downloaders.
- (c) **M:** a small first-run checklist in the Sign in window: Microphone / Accessibility / Input Monitoring with live ticks driven by (a). Explain the "toggle shows on but is stale → remove with − and re-add" case after an update.

**Risk.** Low for (a). (b) changes the TCC identity once, so every user re-grants one last time. **Effort.** S / M.

---

## 3. Grok CLI renewal runs for users who do not use it, and blocks startup

**Evidence.**

- `auth/index.ts:577-589 renewIfExpiringSoon()` checks the stored key, `XAI_API_KEY` and `autoRenewLogin`, but **not `sttTransport`**. The analysed machine runs `sttTransport: "grok-com"`, yet the log shows **36 `grok models` spawns in 6.5 days**.
- Startup awaits renewal (`index.ts:527`): 3,161 ms at the 2026-11-27 login launch. A 5,154 ms run happened on 2026-11-25.
- The 60 s `setInterval` (`auth/index.ts:554-561`) keeps firing during dark wakes and Power Nap. Overnight it spawns the CLI **once a minute for 4–5 minutes**, on three nights in the log window (the CLI defers while asleep and exits 0 with nothing renewed). Six more "login is still not usable" warnings followed on 11-25 and 11-26.

**Impact.** About 3 s of extra CPU at login, slower `ready`, and periodic Node CLI spawns plus network calls during sleep, all for a token a grok.com-transport user's dictation never reads.

**Fix.**

- Return early unless `config.sttTransport === 'api'` and the resolved source is `grok-cli`.
- At startup, don't await the renew when `status()` already says signed-in. Run it in the background, and await only when the token is actually expired.
- Use `powerMonitor` `suspend`/`resume` to pause the interval while asleep. On resume, run one check after a short delay (finding 5).

**Risk.** Low. Keep `renewCliNow()` (Settings → Refresh now) unconditional. **Effort.** S.

---

## 4. Sign in window at launch ignores the grok.com transport

**Evidence.** `index.ts:528-537`: `if (status.state !== 'signed-in') await signIn.open()`. `status` is the xAI-API auth chain only (`auth/index.ts:604-632`). A user with Dictation via = grok.com, a valid grok.com session and no API key or CLI login gets the API-key window on **every launch**, including launch at login. The tray also shows "Sign in…" (`tray/menu.ts:283`).

**Fix.** Decide on the credential that the _selected transport_ needs. For `grok-com`, check `grokCom.hasSession()`, and if it is missing open the grok.com sign-in. **Effort.** S. **Risk.** Low.

---

## 5. Sleep, wake and offline: a connect failure throws away the rest of the utterance

**Evidence.**

- There is no `powerMonitor` anywhere in `src/` (grep for `powerMonitor`, `suspend`, `resume`, `lock-screen` finds nothing).
- A socket error maps straight to `SESSION_ERROR` (`stt/client.ts:848-889`, `#fail`). In `recording`, `toIdleWithError` (`machine.ts:812-830`) emits `cancel_capture` and `abort_stt`. Audio captured _so far_ is kept for Retry (0.4.0). But on an `ENOTFOUND`/`ENETUNREACH` that arrives ~50 ms after `Fn` (the typical first press after opening the lid, while Wi-Fi is still associating), "so far" is nothing. The user keeps talking into a dead turn, then gets "could not reach the xAI speech service".
- Sleep mid-turn is handled only as a watchdog gap (CHANGELOG 0.2.0). Output mute and an open socket ride through a lid-close.

**Fix.**

1. Treat _connect-phase_ network errors (`ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH`, before `transcript.created`) as retryable. Retry with backoff for up to ~5 s while capture continues. The backlog already buffers up to ~102 s (`client.ts:302`).
2. If the turn still can't connect, **keep recording until release**, save the WAV, and show a pill: "Offline — recording saved. Retry from History."
3. On `powerMonitor` `suspend` or `lock-screen` during a turn, finish it gracefully: stop capture, unmute, transcribe what exists or save it. Don't let it die in the watchdog.
4. Optionally, on `resume`, pre-resolve DNS for the STT host once the network is back.

**Risk.** Medium: it changes the state-machine contract for errors during `recording`, so update `contracts/state-machine.md`. **Effort.** M.

---

## 6. No single-instance lock

**Evidence.** There is no `requestSingleInstanceLock` in `src/`. LaunchServices dedupes a double-click on the same bundle path, but not `open -n`, a second copy (`release/mac-arm64/Grok Dictate.app` next to `/Applications`), or `npm run dev` while the packaged app runs. Each instance spawns its own helper and event tap (`createNativeHelper`, `index.ts:139`), so one `Fn` press starts two sessions, two sockets and two inserts. Both instances also write the same `history.json` and journal.

**Fix.** Call `app.requestSingleInstanceLock()` at the top of `main()`. If the lock is not acquired, `app.quit()`. On `second-instance`, open Settings. In dev, use a separate `userData` dir so dev and packaged can coexist knowingly, or warn. **Effort.** S. **Risk.** Low.

---

## 7. Short cmux dictations no longer paste (cross-ref insertion)

**Evidence.**

- 2026-11-27 12:24, 15:29 and 16:18: cmux inserts of 102, 74 and 82 UTF-16 units logged `cmux accepted an AX write and discarded it — the selected range is still {0, 0}`, then `posting Unicode events to pid … (cmux)`.
- History for the last two weeks shows cmux at 21 `paste` and **3 `unicode`**. `report-paste-tier §13` had found that every cmux insert pasted, at any length. The xterm.js signature rule (`settable == false && count == 0`) has evidently stopped matching this cmux build: it now reports settable.
- Unicode into xterm.js with the kitty protocol is the drop mechanism the paste tier exists to avoid.

**Fix.** In `InsertionLadder`, when the AX tier declines with "accepted and discarded", fall through to **paste**, not Unicode, unless `insertMethod == type`. That signal is stronger than the static signature, because it is the app proving it ignores AX. **Effort.** S. **Risk.** Low (clipboard trade already accepted for `auto`).

---

## 8. Bundle and packaging

**Evidence.** The installed app is 327 MB; the release zip is 122 MB.

- `app.asar` is 29 MB (33 MB unpacked) for 1.2 MB of `out/`:
  - **944 of 1,823 asar entries are iCloud Drive duplicates** (`index 3.js`, `package 3.json`, `README 3.md`, …), totalling **14 MB**. The build checkout lived in an iCloud-synced folder, and `node_modules` picked up the duplicates.
  - `react` + `react-dom` + `scheduler` = **16.7 MB** in `node_modules`, unused at runtime. `out/main/index.js` imports only `electron`, `ws`, `zod` and `node:*`, and the renderers already bundle React (`out/renderer/assets/jsx-runtime-*.js`, 567 KB, production build, unminified).
  - `zod` ships `src/`, `v3/`, `locales/` and `mini/` (15 MB with duplicates) for a few schemas.
- 47 MB of Chromium `*.lproj/locale.pak` in `Electron Framework.framework/Resources`, for an English-only UI.
- Squirrel/Mantle/ReactiveObjC auto-update frameworks ship unused (≈0.8 MB).

**Fix.**

- Move `react`/`react-dom` to `devDependencies`.
- Add `'!**/* [0-9].*'` and `'!**/* [0-9]'` to `files`. Better: have `package.sh` build from a clean non-iCloud checkout (it already signs in `/tmp`).
- Add `electronLanguages: [en]` to `electron-builder.yml`.
- Optionally let Vite bundle `zod` and `ws` into main (`build.externalizeDeps: false`), so `node_modules` disappears from the asar.
- Enable renderer minification.

Expected saving: ~77 MB on disk, ~25–30 MB zipped. Startup gain is negligible (asar is lazily read). This is download and disk size only. **Effort.** S. **Risk.** Low. Smoke-test the packaged app once.

---

## 9. Settings and copy clarity

- **"Microphone processing"** (`SettingsView.tsx:455-463`) is visible and toggleable, but its own tooltip says it "has no effect when the app is using native capture", which is the normal shipped path. It was **on** in the analysed config. Hide or disable it when `audio` reports native capture, or move it under an "if native capture is unavailable" note.
- **"xAI speech service"** appears in every connect and no-speech error (`client.ts:285, 854, 866, 875`), including on the grok.com path. Name the transport that was actually used.
- **No-speech hint** (`machine.ts:906-912`) blames mute, a Bluetooth headset or permission. Once finding 1 is fixed, use `device.transport` from the session: on `built_in` with peak 0, say the built-in mic was silent (lid, mute, or permission).
- `stt_no_speech` fired 7 times with `sentSec 9.8` on grok.com. The 10 s watchdog is close to the observed max first-partial (9.45 s). Cross-ref the partial-transcription analyst. A per-transport watchdog may be warranted.

**Effort.** S each.

---

## 10. Latency: what is left, by value

The pipeline is in good shape. The warm graph works (53 ms to device open). Audio is buffered while the socket opens, so `socket_open` (426 ms) is off the critical path for any turn longer than ~0.5 s. Release→text is 272 ms median, dominated by server finalisation (~200 ms) and the paste (81 ms, including the 50 ms observer grace).

1. **Fixed 200 ms between device open and the first PCM in main**, on every one of 129 sessions. This is AVAudioEngine's ~100 ms tap delivery plus the 100 ms `PcmChunker` (the requested `tapBufferFrames = 512` is not honoured). No audio is lost, but the HUD level bars and the "it's hearing me" feedback start ~250 ms after the press. Option: send the _level_ frame per tap callback rather than per 3,200-byte chunk. **S, low value.**
2. **Hotkey delivery latency is unmeasured.** The helper stamps `timestampMs` on the `hotkey` frame, but the timing line starts at main receipt. Log `helper_to_main_ms` once per session. That number would show whether App Nap or main-thread stalls (sync log writes, finding 11) ever delay `Fn`. **S.**
3. **Each turn opens a fresh TLS+WS connection** (`client.ts:430`, no shared agent), and grok.com adds a 20–56 ms cookie read before `connecting`. A shared `https.Agent` may allow TLS session resumption: maybe 1 RTT, unverified. Only worth it once item 2 and the existing `handshakeMs` debug line show handshake time matters. **M, unverified.**

---

## 11. Log hygiene

- `log-file.ts:67` does `appendFileSync` on the main thread for every line. That's fine at normal volume, but finding 1 drives it at ~5 lines/s, all synchronous disk writes on the same thread that services the hotkey pipe.
- The 2 MB single-generation rotation meant the two files hold only 6.5 days. Spam filled 77 % of them, and the earlier launches are gone, which is why only two startups could be measured here.
- **Fix:**
  - Coalesce identical consecutive stderr lines ("… ×N in 10 s").
  - Buffer file writes, flushing every 250 ms and on quit or crash.
  - Log a one-line startup summary with per-phase durations (helper ready, tap, HUD, auth), so time-to-ready is measurable from any log.
- **Effort.** S.

---

## 12. Smaller items

- **Passkey Chrome profile kept forever.** `auth/chrome-passkey.ts:135` uses `userData/grok-com-chrome`, which is now **103 MB** here (45 MB of it Chrome's optimisation model store) and is never removed after the cookie copy. Delete it after a successful import, or on sign-out. S.
- **Esc is captured system-wide for the whole hands-free turn** (`ui/escape.ts`). With 85 % of sessions hands-free and a p90 of 155 s, an Esc meant for another app (closing a dialog, vim) cancels a long take. The audio is kept and Retry exists, but Retry does not insert. Options: require Esc twice within 1 s during hands-free, or have Retry offer "insert at cursor". S.
- **App Nap / energy.** The main process is an `LSUIElement` app with no visible window most of the time. Nothing opts out of App Nap (`backgroundThrottling: false` covers renderers only). No measurement exists yet. Item 10.2 gives one cheaply, and Activity Monitor's "App Nap" and "Preventing Sleep" columns give the rest. An Electron audio-service utility process is running even though capture is native and `audioCues` is off here (cross-ref idle analyst).
- **Multiple displays.** The HUD goes to the display under the cursor (`hud-window.ts:305`), and a drag anchor is re-clamped to the nearest display's work area. That is correct. No `display-removed` handler exists, but every show re-resolves the display, so no fix is needed.
- **Launch at login** (`ui/launch-at-login.ts`) reconciles intent with LaunchServices on every config change. That's fine, but with an ad-hoc identity the Login Items entry and TCC grants can disagree after an update. Finding 2(b) covers it.

---

## Not verified

- Finding 1's exact trigger, and why some Bluetooth periods do not loop: 11-21 sessions with the same pin worked. Confirm by attaching to `grok-dictate-capture` with AirPods as default input and counting `AVAudioEngineConfigurationChange` per rebuild.
- Whether TLS session reuse helps `socket_open` (10.3).
- App Nap state of the main process.
- Behaviour of a hands-free turn across a real lid-close and wake (no such event in the log window).
