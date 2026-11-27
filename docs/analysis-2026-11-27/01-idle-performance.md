# Grok Dictate 0.6.0: idle CPU and memory

Scope: why the installed app burns CPU while idle (not dictating), and whether its memory use is reasonable. Analysis is read-only. Measurements come from the running `/Applications/Grok Dictate.app` (Electron 43.7.11, uptime about 11.5 h), using `top`, `footprint` and `sample`. Code references are to branch `dev` @ `856eb7a`.

## TL;DR

1. **The HUD renderer runs a 60 fps `requestAnimationFrame` loop inside the hidden pill window after any turn that ends without a terminal state.** Esc/cancel, a sub-threshold Fn tap, a silence-gated turn and a Secure-Input interrupt all end this way. `HudWindow.hide()` hides the native window but never tells the renderer, so React keeps the `recording` (or `processing`) view mounted, including `<Waveform>`'s rAF loop. `backgroundThrottling: false` keeps rAF firing while the window is hidden. That loop drives both the renderer CPU and the GPU-process CPU. The fix is one line plus a test.
2. **The capture binary can fall into an idle rebuild loop, about 5 AVAudioEngine rebuilds a second for minutes at a time, whenever the default input is a Bluetooth headset** (the new 0.6.0 built-in-mic pin). The logs hold 11,600+ "default input is a Bluetooth headset" lines in bursts of 230–345 a minute while no dictation was running. This does not show at the moment you measure, but it is real idle CPU (plus coreaudiod load and log churn) whenever AirPods are the default input.
3. Memory: about 170 MB total footprint across 7 processes is normal for a minimal Electron menu-bar app. There is no leak. Peaks over 11.5 h stayed low (main 122 MB, GPU 179 MB transiently, renderer 45 MB). There is little to win, and the obvious Electron knobs would not help (see §4).

---

## 1. Measurements (idle, not dictating)

Process list (pids from this run, paths shortened):

| Process                           | CPU (snapshot)                         | Idle wakeups / s (10 s delta) | Footprint | Peak footprint |
| --------------------------------- | -------------------------------------- | ----------------------------- | --------- | -------------- |
| Renderer (HUD, the only renderer) | 4.8 % (an earlier sample read 13–16 %) | **~64/s** (+643 in 10 s)      | 44 MB     | 45 MB          |
| GPU process                       | 1.7 % (an earlier sample read 7–10 %)  | **~34/s** (+337 in 10 s)      | 25 MB     | 179 MB         |
| Main                              | 0.0 %                                  | 0                             | 69 MB     | 122 MB         |
| AudioService utility              | 0.0 %                                  | ~0 (+1)                       | 8 MB      | 8 MB           |
| Network service                   | 0.0 %                                  | –                             | 7 MB      | 8 MB           |
| `grok-dictate-helper`             | 0.0 %                                  | –                             | 7 MB      | 8 MB           |
| `grok-dictate-capture`            | 0.0 %                                  | 0                             | 10 MB     | 13 MB          |

Cumulative CPU time over the 11.5 h uptime: renderer 14 m 36 s (about 2.1 % average), GPU 4 m 02 s (about 0.6 %), capture 6 m 45 s (about 1 %), main 1 m 14 s. **The renderer/GPU cost is intermittent.** Each cancelled turn switches it on and the next successful insert switches it off (see §2.1), which is why snapshots range from about 5 % to 16 %. The 1.7 M lifetime renderer wakeups (about 41/s on average) fit "60/s for most of the day".

`sample <renderer> 3`: the main thread is busy in V8 (`Function::Call` from the message loop) for about 6 % of samples, and the `Compositor` thread for about 5 %. The `AudioOutputDevice` thread sat in `read()` for 100 % of samples, so the cue `AudioContext` is not what's spinning. This profile is a JS callback plus a compositor frame on every vsync, which is the shape of a rAF loop. The GPU sample shows a `CVDisplayLink` thread being started and stopped, consistent with something requesting BeginFrames.

Log correlation: the last turn before the measurement ended with `escape pressed — cancelling the turn` → `event=idle`. There was no `inserted` view after it.

---

## 2. Findings, ranked by impact

### 2.1 Hidden HUD keeps animating after cancelled turns: the main idle-CPU cause

- **Symptom:** renderer at 5–16 % CPU and about 60 wakeups/s, plus GPU process at 2–10 %, while idle and with the pill not visible.
- **Root cause:**
  - `src/main/hud/hud-window.ts:155-174`: `hide()` calls `window.hide()` and resets `#view`, but **never sends `{ type: 'hud', view: { kind: 'hidden' } }` to the renderer**. Only `show()` (`:130`) messages the renderer.
  - `src/main/state/orchestrator.ts:461-465`: a `hidden` HUD effect goes to `hud.hide()`, never to `show()`.
  - The renderer only unmounts on a `hidden` view: `src/renderer/hud/main.tsx:378` (`if (view.kind === 'hidden') return null;`). That message never arrives, so it keeps the last view.
  - The last view after these transitions is `recording` or `processing`. Both mount `<Waveform>` (`main.tsx:225, 258, 289`), whose effect runs an unconditional `requestAnimationFrame` loop that writes 10 `transform`s per frame (`main.tsx:91-116`). `processing` also mounts the `steps(8) infinite` spinner (`hud.css:225`).
  - `src/main/hud/flags.ts:56` `backgroundThrottling: false` (kept for the cues) means Chromium keeps the page "visible" and keeps delivering rAF to the hidden window, so the compositor and GPU process produce frames nobody sees.
  - Transitions that go straight from `recording`/`processing` to `hidden` (no terminal pill with a dwell): cancel/Esc (`machine.ts:345`), Secure-Input interrupt (`machine.ts:526`), sub-threshold Fn tap (`machine.ts:1074`), silence-gated turn (`machine.ts:1248`). The successful path (`inserted` → dwell → fade → `hide()`) leaves a `Check` capsule with finite animations, so it goes quiet. That is why the problem comes and goes.
- **Evidence:** the 60/s renderer wakeups match vsync. The `sample` profile is JS plus compositor every frame. The last logged turn was an Esc cancel. The log shows 4 Esc cancels and 3 discarded utterances in the current log alone, so the app enters this state several times a day.
- **Fix (S):** in `HudWindow.hide()`, after `window.hide()` and `setOpacity(1)`, send the hidden view to the renderer: `window.webContents.send(MAIN_TO_RENDERER_CHANNEL, { type: 'hud', view: { kind: 'hidden' } })`. Optionally also `this.#broadcast(...)` it so the settings preview stays consistent. Send it after `hide()` so no empty frame can flash. Add a case to `src/main/hud/hud-window.test.ts` asserting that `hide()` sends `hidden`. Defence in depth (optional, S): have `<Waveform>` stop its loop after N frames of zero level once the view is not `recording`. Not required once main sends `hidden`.
- **Expected impact:** renderer goes from about 5–16 % to about 0 % and about 60/s (120/s on a ProMotion display, if present) to about 0 wakeups/s. GPU process goes from about 2–10 % to under 1 %. That is roughly 10–25 % of one core and most of the reported "~30 % at idle".
- **Risk/tradeoff:** very low. The next `show()` remounts the capsule and replays its 160 ms `capsule-in` animation. That is arguably more correct than reusing a stale tree. It does not touch the focus-critical window flags, so the focus e2e test is not affected.
- **Side benefit (privacy):** today a cancelled hands-free turn leaves its last live-text tail (`p.liveText`, `presentation.ts:80-92`) in the hidden HUD's DOM until the next turn. Unmounting clears it.
- **Alternative considered:** toggling `webContents.setBackgroundThrottling(true)` while hidden. Rejected as the primary fix. `flags.ts:44-55` keeps it off on purpose for cue latency from this renderer, and it would only mask a stale view.

### 2.2 Capture binary: idle AVAudioEngine rebuild loop while a Bluetooth headset is the default input

- **Symptom:** bursts of `grok-dictate-capture: default input is a Bluetooth headset; capturing from the built-in microphone` on stderr, about every 200 ms (5/s) for 10–20 minutes, with no dictation running. Counts per minute: `main.log` 14:42–14:56 UTC shows 345, 337, 336 … 232. `main.log.1` shows bursts on 11-21, 11-23 (3,334 in one hour), 11-26 and 11-27. That is 11,600+ lines in total.
- **Root cause (hypothesis, strongly supported by code plus cadence):** `native/Sources/grok-dictate-capture/Engine.swift`
  - `:377-411` `handleConfigurationChange()` with no live session sets `hardwareFormat = nil` (`:393`) and calls `prepareIdle`.
  - `:210-227` `ensureGraph`: `hardwareFormatStillValid` (`:317-324`) then always fails because `hardwareFormat` is nil, so the graph goes through a full `rebuildGraph()` + `finishRebuild()`: a new `AVAudioEngine`, `setDeviceID(builtIn)` (`:282`), `prepare()`, log line (`:312`), and `observe(engine)` (`:360-371`).
  - Pinning the input AU to a non-default device and preparing the new engine evidently posts another `AVAudioEngineConfigurationChange` for that new engine, delivered asynchronously on the main queue. That restarts the cycle. The `handlingConfigChange` guard (`:378`) only stops re-entrancy, not an async loop. The log line is only emitted from the pinned branch, which is why the loop only shows with a BT default input (the 0.6.0 `preferBuiltInMic` path, commit `7b2de35`).
  - The same loop appears inside live turns: 89 × "engine start (cold) … engine restarted after a device change" at about 220 ms intervals during a BT-output session at 14:49. Each restart removes the tap and starts the engine again, so this is likely also an audio-continuity bug, not just a CPU one. Flag this to whoever owns capture.
- **Evidence:** the 200 ms cadence, the counts above, and the code path. The rate decays over a burst (345 → 232/min), which suggests rising HAL cost per iteration. Not observed while measuring (capture: 0 wakeups in 10 s), because the default input currently is not Bluetooth.
- **Fix (S–M):**
  1. On an idle config change, do not throw away `hardwareFormat`. Let `ensureGraph` rebuild only if `captureTarget` or the hardware format actually changed. If nothing changed, return.
  2. Coalesce config-change notifications (e.g. 300–500 ms debounce) and cap rebuilds (e.g. at most N per minute, then wait for the next `start`).
  3. Alternatively, on an idle config change just mark the graph dirty and rebuild lazily at the next `start`. That costs one cold HAL open (a few hundred ms) on the first press after a device change.
  4. Log "pinned to built-in mic" only when the pin changes, not on every rebuild.
- **Expected impact:** removes bursts of continuous capture-process CPU, plus coreaudiod churn and main-process logging (each line goes through the main-process logger to `main.log`), whenever AirPods are the default input. It also stops the 2 MB log rotation from being consumed by this one line (`main.log.1` is 7,030 of about 9,000 lines of it), which currently pushes useful diagnostics out.
- **Risk/tradeoff:** option 3 trades idle CPU for one cold start after a device change. Options 1+2 keep the warm graph. Needs a live AirPods check (the 0.6.0 AirPods path has not had a live check yet). Verify by connecting AirPods as the default input, idling for 2 minutes, and grepping for the log line.

### 2.3 Cue `AudioContext` alive for the whole process lifetime: negligible, leave it

- `src/renderer/hud/cues.ts:44-58, 140-144` builds an `AudioContext` at module load and resumes it when suspended. This is why the Electron AudioService utility process exists (about 8 MB).
- Measured cost is about 0: AudioService accumulated 21 s CPU in 11.5 h, made 1 wakeup in 10 s, and the renderer `AudioOutputDevice` thread was 100 % blocked. Chromium's silent-sink suspension is doing its job.
- Possible change (M, not recommended now): play the cues natively (helper or capture binary, `AVAudioPlayer`/`AudioServicesPlaySystemSound`). That would drop the AudioService process (about 8 MB) and remove the reason for `backgroundThrottling: false` in the HUD, and therefore the risk class behind 2.1. The cost is moving the cue synthesis and its 80 ms latency budget into Swift. Only worth doing if the HUD is reworked anyway.

### 2.4 Main-process timers: fine

- Idle timers are `history.sweep` on an interval (`src/main/ui/index.ts:91`, unref'd), the CLI-login renew check once a minute (`src/main/auth/index.ts:556`; spawns `grok models` only near expiry), and helper/capture supervisors that only arm on exit. The per-turn tick (`orchestrator.ts:613`) and the STT liveness interval (`stt/client.ts:721`) are cleared at the end of a turn.
- Measured: the main process made 0 idle wakeups in 10 s. Nothing to do.

### 2.5 Window lifecycle: fine

- Settings/History panels (`src/main/ui/panels.ts:57-97`), the Sign-in window and the grok.com sign-in window are destroyed on close. Only one renderer process (the HUD) exists at idle.
- The fallback capture renderer (`src/main/audio/capture-window.ts`) is not created on the native path, as documented.
- The Chrome passkey helper (`src/main/auth/chrome-passkey.ts`) is a one-shot child that is killed after sign-in.

---

## 3. Suggested order of work

| #   | Change                                                                                                                      | Effort | Expected win                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------- |
| 1   | `HudWindow.hide()` sends `hidden` to the renderer, plus a unit test                                                         | S      | Renderer 5–16 % → ~0, GPU 2–10 % → <1 %, ~60 wakeups/s → ~0                                              |
| 2   | Stop the idle config-change rebuild loop in `Engine.swift` (keep `hardwareFormat`, debounce, rebuild only on a real change) | S–M    | No idle capture/coreaudiod bursts with AirPods default; cleaner logs; likely fixes mid-turn restarts too |
| 3   | (Optional) Native cues, then drop `backgroundThrottling: false`                                                             | M      | −8 MB (AudioService), removes the hidden-renderer-animates class of bug                                  |

How to verify #1 without a code change (repro on the current build):

1. Dictate once successfully (green check). Wait 10 s, then run `top -l 1 -stats pid,idlew,time -pid <renderer>` twice, 10 s apart. Expect about 0 wakeups.
2. Press Fn, then Esc. Repeat the measurement. Expect about 600 wakeups per 10 s and about 0.5 s of CPU per 10 s.

After the fix, step 2 should also read about 0.

## 4. Memory (secondary)

- **About 170–200 MB is reasonable.** Seven processes: main 69 MB, HUD renderer 44 MB, GPU 25 MB, capture 10 MB, AudioService 8 MB, network 7 MB, helper 7 MB. A minimal Electron app with one window typically sits at 150–250 MB. Peak footprints over 11.5 h (main 122 MB, renderer 45 MB, capture 13 MB) show no growth across about 30 dictations. The GPU peak of 179 MB is transient, from compositing the transparent, `backdrop-filter: blur(24px)` pill (`hud.css:292`) while it is visible, and was released afterwards.
- On-disk state is bounded: `history.json` 368 KB, journal compaction at 200 rows (`history/index.ts:113`), `recordings/` 79 MB in 37 WAVs with a retention sweep (`history/index.ts:500-552`). `grok-com-chrome/` (103 MB) and `Partitions/` (51 MB) are on disk only (passkey Chrome profile, `persist:grok-com`) and are not loaded at idle.
- **Electron-level knobs, and why they mostly aren't worth it:**
  - `app.disableHardwareAcceleration()`: not justified. Chromium still runs a GPU process for the display compositor (SwiftShader/software), so the saving is about 10–20 MB at best. Software-compositing a transparent, blurred, always-on-top pill at 60 fps would raise CPU during every recording. The idle GPU cost is caused by §2.1, not by acceleration.
  - Destroying the HUD between turns: saves about 44 MB, but costs a renderer cold start (hundreds of ms) at Fn-press and loses the cue player. That is a bad trade for a latency-critical path.
  - Fewer processes: the only optional one is AudioService (about 8 MB), removable via native cues (§2.3).
  - V8 flags (`--max-old-space-size`, `--lite-mode`): renderer JS heap is a few MB, so there is nothing to gain and lite mode would slow the waveform.
- Conclusion: don't spend effort on memory. Fixing §2.1 is the user-visible win.
