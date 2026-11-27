# Performance, reliability and transcription analysis — 2026-11-27

A broad read-only review of Grok Dictate 0.6.0 (branch `dev` @ `856eb7a`). There were four questions:

- why the app costs CPU while idle;
- why some speech never gets transcribed;
- how fast and usable it is in daily use;
- which bugs a user could hit.

No code changed. This page has the verdicts and a ranked fix list. The detailed reports, with file:line evidence, fixes, risk and effort for every item, are:

| Report                                             | Scope                                                      |
| -------------------------------------------------- | ---------------------------------------------------------- |
| [01-idle-performance.md](01-idle-performance.md)   | Idle CPU and memory                                        |
| [02-audio-truncation.md](02-audio-truncation.md)   | Where audio or text is lost: our side or the model's       |
| [03-startup-usability.md](03-startup-usability.md) | Time-to-ready, latency, daily usability, macOS integration |
| [04-bugs.md](04-bugs.md)                           | Correctness and reliability bugs, test health              |

**Evidence base.** The installed app was measured idle with `top`, `footprint` and `sample`. Logs covered 2026-11-21 → 27: about 15k lines, about 140 dictation sessions and 2 launches. Saved WAVs and history were analysed **as counts only**: no transcript text, audio content, credentials or personal paths appear in these documents. The xAI streaming STT docs were checked on 2026-11-27. Both test suites were run.

## Verdicts

**Idle CPU (~25–30 % of one core): our bug, small fix.**

- `HudWindow.hide()` (`src/main/hud/hud-window.ts:155`) hides the pill window but never tells the renderer.
- After any turn that ends without a result pill (Esc, a short Fn tap, a silence-gated take, a Secure Input cut-off), the hidden page keeps the waveform's 60 fps `requestAnimationFrame` loop running.
- `backgroundThrottling: false` keeps that loop alive while hidden. The renderer and GPU process then render frames nobody sees until the next successful dictation clears it, which is why the number comes and goes.
- A second, intermittent idle cost is the Bluetooth rebuild loop below.

**Memory (~170–200 MB): normal.** That is typical for a single-window Electron app. There was no growth over 11.5 h and about 30 dictations. Not worth optimising.

**"Part of what I said wasn't transcribed": both sides, as different failures.**

- **The stream itself is lossless.** In all 90 completed sessions, the bytes captured, the bytes sent and the duration the server confirmed match to the millisecond. A word missing from the middle of an otherwise good dictation was received by the server and not transcribed.
- **Two of our settings probably make the server-side drops worse:**
  - a VAD threshold of 0.3, against an API default of 0.08, applied to raw un-gained mic audio at about −37 to −41 dBFS;
  - 1500 ms endpointing, which splits long takes into many segments, and words get lost at the seams.
- **Our side loses audio at the edges and whole takes in some conditions:**
  - the Bluetooth rebuild loop: zero audio;
  - the 10 s no-speech watchdog: 7 % of real dictations killed;
  - about 75 ms cut at stop, with no trailing padding;
  - interim text with no final over it is dropped silently.
- **Confidence:** high for the measured items. Medium that the VAD threshold and seams explain most partial drops. The diagnostic plan (item 5 below) settles that.

**Startup and latency: healthy.**

- `Fn` works 0.13–0.41 s after launch.
- Median release → text inserted is about 280 ms.
- `Fn` → mic open is a median 53 ms. Audio is buffered while the socket opens.

**Tests:**

- vitest: 963 pass, 1 fails. The failure is real: bug B2 below.
- Swift: all 200 tests pass.

## Ranked fix list

Effort: S = hours, M = a day or two, L = larger. IDs refer to the detailed reports.

### P0 — fix next

| #   | Fix                                                                                                                                                                                                                                                                                                                                                                                                                       | Why                                                                                                                                                                                                                              | Effort | Refs                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------- |
| 1   | **Break the capture-engine rebuild loop** when a Bluetooth headset is the default input and the built-in mic is pinned. Rebuild only when the device or format really changed, ignore the self-inflicted configuration change, debounce, cap restarts and fall back to the default device, log on transition only. Make a failed restart emit an error frame. Fix the "reconnect your headset" hint for the built-in path | 0.6.0 regression. Every dictation inside a loop recorded **zero audio** (4 of 4). Idle loops run at ~5 Hz for up to 18 min. 77 % of log lines are this one message, which rotates other evidence away. Needs a live AirPods test | M      | 01 §2.2 · 02 F1 · 03 #1 · 04 B1, B6 |
| 2   | **`HudWindow.hide()` sends `{kind:'hidden'}` to the renderer**, plus a unit test                                                                                                                                                                                                                                                                                                                                          | Removes the idle renderer/GPU CPU (~60 wakeups/s → ~0). Also clears a cancelled turn's live text from the hidden DOM                                                                                                             | S      | 01 §2.1                             |
| 3   | **No-speech watchdog fires only on true silence** (peak below the silent threshold), not on 10 s without server text                                                                                                                                                                                                                                                                                                      | Killed 7 of ~100 real hands-free dictations after 9.8 s of audio had been sent                                                                                                                                                   | S      | 02 F2 · 03 #9                       |
| 4   | **Per-owner output-mute lock**: store the owner PID, restore only when that owner is dead, give tests their own lock path                                                                                                                                                                                                                                                                                                 | Any second helper (a test run, a dev build) unmutes the live app mid-dictation. This also causes the one failing test                                                                                                            | S      | 04 B2                               |

### P1 — the "partial transcript" investigation and high-value small fixes

| #   | Fix                                                                                                                                                                                                                                                                                                                                                                    | Why                                                                                              | Effort | Refs                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------ | ------------------- |
| 5   | **Instrument, then A/B.** First log counts only: words per final, interim words left at `transcript.done`, the leading zero run, the configuration-change cause. Then replay saved WAVs in real time at `vad_threshold` 0.3 / 0.08 / 0, with +12 dB gain, and at endpointing 1500 vs 5000. This needs a threshold flag and the grok.com path in `scripts/probe-stt.ts` | Decides whether partial drops are ours to fix (threshold, gain, seams) or intrinsic to the model | M      | 02 F3, F4, F5, plan |
| 6   | Append ~300 ms of silence before `audio.done`, and add a short post-roll at stop                                                                                                                                                                                                                                                                                       | ~75 ms median of speech is cut at stop. Trailing padding is standard for streaming ASR           | S–M    | 02 F7               |
| 7   | Keep uncovered interim text (label it `unconfirmedTail`, or at least record it in history)                                                                                                                                                                                                                                                                             | Today it vanishes without a trace on a successful turn                                           | S      | 02 F5               |
| 8   | Re-check Accessibility on the existing 1 s timer while the tap is not installed                                                                                                                                                                                                                                                                                        | After granting it, `Fn` stays dead until relaunch                                                | S      | 03 #2               |
| 9   | Grok CLI renewal: skip it unless the API transport uses the CLI login, don't block startup on it, pause it during sleep                                                                                                                                                                                                                                                | Wasted 3–5 s at launch and CLI spawns every minute during overnight dark wakes                   | S      | 03 #3               |
| 10  | Sign-in window at launch checks the credential for the _selected_ transport                                                                                                                                                                                                                                                                                            | A grok.com-only user gets an API-key window on every launch                                      | S      | 03 #4               |
| 11  | Recover a lost `ptt_up` (tap re-armed, helper restarted mid-hold)                                                                                                                                                                                                                                                                                                      | A hold recording can stick with the mic open and output muted                                    | S      | 04 B3               |
| 12  | `app.requestSingleInstanceLock()`                                                                                                                                                                                                                                                                                                                                      | Two instances mean double sessions and double inserts                                            | S      | 03 #6               |
| 13  | AX "accepted and discarded" → fall through to paste, not typing                                                                                                                                                                                                                                                                                                        | Some short inserts into xterm.js-based terminals are now typed, which can drop characters        | S      | 03 #7               |

### P2 — robustness, polish, housekeeping

| Fix                                                                                                                                | Effort | Refs                  |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------- |
| Sleep/wake and offline handling: retry connect-phase network errors while still recording; save the audio when offline             | M      | 03 #5                 |
| Keep a turn alive when Secure Input clears before it ends (today the transcript can vanish)                                        | S–M    | 04 B4                 |
| Carry hands-free mode through the pending-start queue (Fn+Space while busy)                                                        | S      | 04 B5                 |
| `stdin` error listeners on child processes; reset restart counter only after uptime; serialise stdout writes in Swift              | S each | 04 B7–B9              |
| Esc during long hands-free turns: consider a double-Esc to cancel                                                                  | S      | 02 side note · 03 #12 |
| Bundle: `electronLanguages: [en]`, React to devDependencies, exclude Finder/iCloud duplicate files, minify renderers (~77 MB less) | S      | 03 #8                 |
| Settings and copy: hide the no-op "Microphone processing" toggle on native capture; name the actual transport in errors            | S      | 03 #9                 |
| Log hygiene: coalesce repeated lines, buffer file writes, add a one-line startup timing summary                                    | S      | 03 #11                |
| Delete the passkey Chrome profile (~100 MB) after cookie import                                                                    | S      | 03 #12                |
| Stable code-signing identity so TCC grants survive updates                                                                         | M      | 03 #2                 |
| Optional: play cues natively and drop `backgroundThrottling: false`                                                                | M      | 01 §2.3               |

## Not worth doing

- `app.disableHardwareAcceleration()`: saves little and costs CPU while recording.
- Destroying the HUD between turns: adds a renderer cold start at `Fn`.
- V8 memory flags.

See 01 §4.

## Open questions

- The exact trigger of the Bluetooth loop: some Bluetooth periods in the log did not loop. Confirm live with AirPods as the default input.
- Whether `vad_threshold`, gain or endpointing recover the missing words (item 5).
- App Nap state of the main process, and a real lid-close during a hands-free turn: neither was measured.
