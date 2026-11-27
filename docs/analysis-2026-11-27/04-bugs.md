# 04 — Correctness and reliability bugs (v0.6.0, branch `dev`)

Scope: state machine and orchestrator races, helper and capture process supervision, the Swift helper and capture binaries, auth, history and config. Idle CPU/RAM and the "tail of speech not transcribed" path belong to other analysts. Where a finding touches their area it says so.

Evidence comes from code reading, both test suites, and `~/Library/Logs/grok-dictate/main.log` + `main.log.1` (about 15k lines, 2026-11-21 → 2026-11-27, packaged app). Log excerpts are trimmed: no transcripts, no keyterms, and Bluetooth device UIDs are redacted.

## Test health

| Suite                   | Result                                                                                                                                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nice npx vitest run`   | **963 passed, 1 failed**, 1 skipped (61 files). The failure is `src/main/native/helper-binary.test.ts > announces itself with ready before anything else`: the first frame was `log`, not `ready`. The cause is finding **B2**. It is a real cross-process bug, not a flaky test. |
| `nice ./native/test.sh` | **All pass**: 178 tests in 18 suites (HelperCore), 22 tests in 3 suites (CaptureCore).                                                                                                                                                                                            |

## Summary

| #   | Sev      | Confidence                         | Finding                                                                                                                                                                                         | Effort |
| --- | -------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| B1  | **High** | confirmed (logs)                   | Pinning the built-in mic puts the capture engine into a restart loop (~5 Hz). Every dictation with a Bluetooth headset as default input got **0 PCM** (4 of 4). Idle loops last up to 17 min    | M      |
| B2  | Med      | confirmed (logs + test)            | Every helper instance shares one `output-mute.lock`. A second helper (a test run or dev build) unmutes the live app mid-recording, and logs before `ready`                                      | S      |
| B3  | Med      | likely (code)                      | If Fn is released while the event tap is down or the helper is restarting, `ptt_up` is lost. Hold-mode recording then sticks: mic open, output muted, Esc grabbed system-wide, for up to 10 min | S      |
| B4  | Low–Med  | likely (code; near-misses in logs) | If Secure Input clears before an in-flight turn ends, the transcript is silently lost: no history row, no ⌃⌘V                                                                                   | S–M    |
| B5  | Low–Med  | confirmed (code)                   | Fn+Space pressed while `processing`/`inserting` never starts hands-free                                                                                                                         | S      |
| B6  | Low–Med  | confirmed (code)                   | A failed engine restart mid-session emits no error frame, so the turn runs on with a dead microphone                                                                                            | S      |
| B7  | Low      | likely (code)                      | Neither the helper's nor the capture process's stdin has an `'error'` listener. A write to a child that just died throws EPIPE as an uncaught exception in Electron main                        | S      |
| B8  | Low      | speculative                        | The restart give-up counter is reset by any frame. A helper or capture binary that crashes right after `ready` restarts forever every ~250 ms and is never reported                             | S      |
| B9  | Low      | speculative                        | Both Swift binaries write stdout from two threads. A frame over `PIPE_BUF` (capture chunks are about 4.3 KB) can interleave with another frame when the pipe is full                            | S      |

---

## B1 — Built-in-mic pin causes an engine-restart loop; Bluetooth-default dictation is dead (High, confirmed)

**What happens.** The default input is a Bluetooth headset and `preferBuiltInMic` is on (the 0.6.0 headline fix). The capture process pins the input node to the built-in microphone. Every new pinned engine is followed about 200 ms later by another `AVAudioEngineConfigurationChange`. The handler then rebuilds the whole graph, which pins again, which raises another change. The loop runs at about 4–5 Hz while idle and during a hold. During a hold each restart is a cold start (about 175 ms) and drops the chunker contents, so **no PCM chunk ever reaches main**.

**Evidence from the logs.**

- Every session that took the pin path in the logs failed. Each one shows `pcm_chunks=0`, `text_len=0` and 11–43 restarts:

  | session | duration | pin lines | restarts | pcm_chunks | outcome                       |
  | ------- | -------- | --------- | -------- | ---------- | ----------------------------- |
  | 1       | 3.3 s    | 18        | 17       | 0          | nothing                       |
  | 2       | 4.0 s    | 20        | 18       | 0          | nothing                       |
  | 3       | 2.5 s    | 12        | 11       | 0          | user pressed Esc              |
  | 4       | 10.0 s   | 44        | 43       | 0          | `stt_no_speech`, `sentSec: 0` |

- The loop shape, every ~200–250 ms:
  ```
  14:52:26.346 warn  capture stderr  "default input is a Bluetooth headset; capturing from the built-in microphone"
  14:52:26.374 info  capture         "engine start 173 ms (cold)\nengine restarted after a device change"
  14:52:26.536 warn  capture stderr  "default input is a Bluetooth headset; ..."
  14:52:26.565 info  capture         "engine start 173 ms (cold)\nengine restarted after a device change"
  ... ×43 ...
  14:52:36.061 warn  app.stt  turn failed  {code: stt_no_speech, sentSec: 0}
  ```
- The idle loop (no session; `prepareIdle` path) produced **11,610** identical stderr lines: 77% of both log files. Eight bursts exceeded 20 lines. The longest ran **1060 s** (5,305 lines, 2026-11-27 14:39→14:57Z), and others ran 627 s and 251 s. Each line is a full graph teardown and rebuild, so this is also an idle-CPU and log-rotation problem. Cross-ref: idle CPU/RAM analysis. The pending live AirPods check of 0.6.0 would fail this way.

**Code.** `native/Sources/grok-dictate-capture/Engine.swift`

- `handleConfigurationChange()` (`:377`) sets `hardwareFormat = nil` (`:393`) unconditionally. That forces `ensureGraph` → `hardwareFormatStillValid` false → `rebuildGraph()` + `finishRebuild` → `setDeviceID(builtIn)` + `prepare()` → `observe(engine)`. So every notification builds a brand-new pinned engine, even when the pin target and hardware format are unchanged.
- The `handlingConfigChange` guard (`:379`) only blocks _synchronous_ re-entry. The notification is delivered on `OperationQueue.main`, after the guard has been reset.
- With a live session, `start()` → `releaseSession(dropTail: true)` (`:107`) discards the partially filled chunk on every lap.

**Trigger.** Connect AirPods (or any Bluetooth headset) as the default input with `preferBuiltInMic` on, then press Fn. Not every connection loops. Root cause is **likely, not proven**: the new engine's own device pin or prepare seems to post the change. The symptom is confirmed.

**Proposed fix.**

1. In `handleConfigurationChange`, rebuild only when something actually changed: the `captureTarget(...)` differs from `pinnedDevice`, or `inputNode.inputFormat(forBus:0)` differs from the cached `hardwareFormat`. Otherwise re-arm IO on the existing engine (reinstall tap, `start()`) or do nothing while idle.
2. Coalesce notifications: debounce about 250 ms, and ignore any that arrive within a short window after our own rebuild.
3. Add a loop breaker. If more than N restarts happen in T seconds (e.g. 3 in 2 s), drop the pin for this session (follow the default), log once, and emit an error frame if that also fails (see B6).
4. Add a CaptureCore unit test with a fake engine that posts a change after every rebuild, and assert the rebuild count stays bounded.

**Effort:** M.

---

## B2 — Shared `output-mute.lock`: a second helper unmutes the live app (and breaks the protocol test) (Med, confirmed)

**What happens.** `SystemOutputMute` stores its crash-recovery snapshot at a fixed per-user path, `~/Library/Application Support/Grok Dictate/output-mute.lock` (`OutputMute.swift:39`). `HelperApp.start()` calls `outputMute.unmute()` **before** emitting `ready` (`HelperApp.swift:104` vs `:119`). Any helper process that starts while another one is muted therefore:

1. reads _the other process's_ lock and unmutes the user's output in the middle of that process's recording, then deletes its lock;
2. emits a `log` frame before `ready`, which breaks helper-protocol §2.

The live helper later finds output already unmuted and reports "user already unmuted".

**Evidence.** The vitest run started at 17:13:47Z. That fell inside a live hands-free dictation (17:13:09 → 17:14:00, output muted):

```
17:13:09.292 app.helper  mute_output: hardware mute on BuiltInHeadphoneOutputDevice
   (17:13:47 vitest spawns native/build/grok-dictate-helper → first frame is `log`, test fails)
17:14:00.422 app.helper  unmute_output: user already unmuted        ← the test helper had restored it
```

Every other session in the same hour logs `unmute_output: restored mute on …`. The failing assertion is `helper-binary.test.ts:139` (`expected 'log' to be 'ready'`).

**Other triggers.** The installed app plus a dev build (`npm run dev`, `--probe-*`) running at the same time. Any developer running `npx vitest` while dictating. A second app copy. In the reverse direction, `mute()` refuses whenever _any_ lock exists (`:43`), so the second instance silently never mutes.

**Proposed fix.**

- Record the owner PID in the snapshot. At launch, restore only if that PID is dead (`kill(pid, 0)` → `ESRCH`). Otherwise leave the lock alone.
- Defer the launch-time restore log until after `ready`, or make it a frame the contract allows first.
- For tests, give the binary an override (e.g. `GROK_DICTATE_MUTE_LOCK`, or skip mute entirely under `GROK_DICTATE_HELPER_DRY_RUN`). `helper-binary.test.ts` should set it so it can never touch the real machine's audio.

**Effort:** S.

---

## B3 — A lost `ptt_up` sticks a hold recording (Med, likely)

**What happens.** In hold mode only a `ptt_up` ends the turn. Three paths drop it with nothing to compensate:

1. **The tap is disabled by timeout or user input.** `EventTapController` re-arms and calls `recognizer.reset()` (`EventTapController.swift:88-93`). That clears `fnIsDown` but emits nothing. If Fn was released while the tap was down, the app is never told.
2. **The helper crashes and restarts.** `index.ts:267` (`if (info.willRestart) return;`) ignores restartable exits, and `HelperClient.#onExit` only fails pending inserts and frontmost lookups. A user holding Fn when the helper dies never gets `ptt_up`. The new helper's recognizer starts with `fnIsDown = false`, so the release produces no frame either.
3. **A dropped or corrupted stdout frame** (see B9).

**Effect.** The machine sits in `recording` (hold). The mic is open, output is muted if `muteWhileRecording`, and the global Esc shortcut is held. This lasts until the user presses Fn again (`PTT_DOWN` in hold is ignored, but the next `PTT_UP` stops it), presses Esc, or hits `MAX_RECORDING_MS` (10 min). The pill does show "recording", so it is visible, but the cause is not obvious.

**Evidence.** Code only. Zero `event tap re-armed` and zero `helper exited unexpectedly` lines in the current logs, so this has not been observed in the field.

**Proposed fix.**

- **Helper:** in `onRearmed` (and once just after `ready`), read `CGEventSource.flagsState(.combinedSessionState)`. If the recognizer believed Fn was down and `.maskSecondaryFn` is now clear, emit `ptt_up` before resetting.
- **App:** on a `willRestart` exit while `state === 'recording' && mode === 'hold'`, dispatch `PTT_UP`. Treat it like a release: finish the turn rather than discard it.

**Effort:** S.

---

## B4 — Secure Input clearing before the turn ends drops the transcript (Low–Med, likely)

**What happens.** `enterBlocked` from `recording` sends `stop_capture` + `finish_stt` and keeps `ctx.sessionId`. The finished turn is meant to land in `blocked` (history row, `lastTranscript`). `SECURE_INPUT(false)` in `blocked`, however, transitions to `idle` with `sessionId: null` (`machine.ts:958-973`). A `TURN_ENDED` or `SESSION_ERROR` arriving after that is stale and dropped by `isStale` (`:979`). The result is no history row and no ⌃⌘V, and `ctx.committed` is thrown away at the next `startSession`. That breaks invariant §9.7 ("a transcript never vanishes without a trace"). The same applies when `blocked` is entered from `processing`.

**Evidence.**

- No test covers this order. `machine.test.ts:649` only covers `SECURE_INPUT(true)` → `TURN_ENDED`.
- Real near-misses on 2026-11-27: two hands-free dictations (about 11 s and 97 s) were cut off by `SecurityAgent` (`previousState: "recording"`). In both, `turn complete` arrived 0.1–0.25 s after the block, and Secure Input cleared 1–5 s later, so the text survived in History. It is lost only when the turn takes longer to finish than Secure Input stays on. The helper polls every 1 s, so that needs a slow or timed-out finish (`FINISH_TIMEOUT_MS` 8 s).

**Proposed fix.** On `SECURE_INPUT(false)` in `blocked` with `ctx.sessionId !== null`, keep the session alive. One option is to go to `idle` but remember an "orphan turn id" whose late `TURN_ENDED`/`SESSION_ERROR` still runs the blocked salvage (history + `lastTranscript`, no insert). The other is to stay in a `processing`-like wait with insertion suppressed. Add the reversed-order test.

**Effort:** S–M.

---

## B5 — Fn+Space while busy never starts hands-free (Low–Med, confirmed by code)

**What happens.** Fn+Space produces three frames: `ptt_down`, `toggle`, `ptt_up`. In `processing` or `inserting`, `ptt_down` sets `pendingStart`, `toggle` is ignored (`machine.ts:1280`, `:1376`), and `ptt_up` clears `pendingStart` (`:1267`, `:1311`). The press is discarded and nothing records. If the insert finishes between Fn-down and Fn-up instead, the drain starts a _hold_ session (`finishInsert` always passes `'hold'`, `:706`), and the following `ptt_up` ends it at once. That is either a sub-threshold cancel or a near-empty turn.

**Trigger.** Pressing Fn+Space within the ~0.3–1 s after the previous dictation stops (processing plus paste). The pending-start design (§5) exists for exactly this case.

**Proposed fix.** Carry the mode with the queue: `pendingStart: null | 'hold' | 'toggle'`. A `TOGGLE` while `pendingStart === 'hold'` upgrades it to `'toggle'`. `PTT_UP` clears only a `'hold'`. The drain calls `startSession(..., pendingStart)`.

**Effort:** S.

---

## B6 — A failed engine restart mid-session is silent (Low–Med, confirmed by code)

`Engine.swift:401-408`: when `start()` throws inside `handleConfigurationChange` with a live session, the only result is `logStderr(...)`. No `.error` frame reaches the app. The turn keeps "recording" into a dead device. If speech had already been heard, the no-speech watchdog is disarmed, so the user can talk for minutes and get only the text from before the device change. The comment above the function promises the opposite ("does not sit in silence").

**Fix.** Give `CaptureEngine` an `onFatal` callback that `CaptureApp` turns into `.error(sessionId, .audioDevice, …)`. The app then salvages via `SESSION_ERROR` (§10). Pair it with B1's loop breaker.

**Effort:** S.

---

## B7 — Writing to a dead child's stdin can throw in Electron main (Low, likely)

`HelperSupervisor.send` (`helper-supervisor.ts:180`) and `NativeCaptureTransport.#write` (`native-transport.ts:165`, `:228`) call `child.stdin.write` with no `'error'` listener on `child.stdin`. There is also no `process.on('uncaughtException')` anywhere in `src/main`. If the child has died but `'exit'` has not yet been processed, the write fails asynchronously with `EPIPE`. That becomes an unhandled `'error'` event, which Electron shows as "A JavaScript error occurred in the main process". Writes are triggered by hotkeys, mute/unmute and `get_frontmost`, so a crash during a dictation is the realistic window.

**Fix.** Add `child.stdin.on('error', (e) => log.warn(...))` in both spawn paths and treat it like a closed pipe.

**Effort:** S.

---

## B8 — The give-up counter resets on any frame (Low, speculative)

`helper-supervisor.ts:225` and `native-transport.ts:241` set `#consecutiveFailures = 0` on every parsed frame. A binary that reliably crashes just after `ready` (for example in tap install, which runs after `ready`) restarts forever at the base backoff, about 250 ms. It never reaches `maxConsecutiveRestarts`, so the "could not be restarted" pill (`index.ts:266-274`) never appears. The logs fill and nothing is shown to the user. Not observed.

**Fix.** Reset only after the child has been up for a minimum time (e.g. 30 s), or after `ready` plus a quiet period.

**Effort:** S.

---

## B9 — Concurrent stdout writers in the Swift binaries (Low, speculative)

- **Capture:** `emit(.chunk)` runs on the AVAudio tap thread (`CaptureApp.swift` start closure). `emit(.started)`, `.drained` and `.error` run on main. A chunk frame is about 4.3 KB, more than `PIPE_BUF` (512). If Electron main stalls and the pipe fills, `FileHandle.write` can split the chunk, and a `started` frame can land inside it. The frame is then dropped as malformed: no start cue or mute, or a lost chunk.
- **Helper:** `InsertionLadder` and the AX/paste tiers log through `emit` from the insertion queue (`BackgroundInsertion`). Hotkey and `insert_result` frames come from main. These frames are small, so the risk is lower. `stdoutIsBroken` is also an unsynchronised flag.

**Fix.** Route every `emit` through one serial `DispatchQueue` per binary.

**Effort:** S.

---

## Checked and found sound

- **No muted output left behind.** Every path that leaves `recording` emits `unmute_output`: release, Esc, error, cap, blocked, `TURN_ENDED`, sub-threshold tap. The orchestrator also unmutes on helper `ready` and on dispose, the helper unmutes on EOF/shutdown/start, and the lock handles SIGKILL. The `OutputMuteRestore` decisions are correct (they never clobber a user who unmuted or changed volume). The one hole found is cross-instance (B2).
- **`insert` never rejects**: there is a 15 s timeout, and a helper exit fails it immediately. `getFrontmost` also never rejects. The capture drain is bounded at 250 ms, and a capture process that dies mid-drain still delivers `capture-drained` (`native-transport.ts #onChildGone`).
- **STT turns** are released on `onDone`/`onError` (BUG-5 fix intact). `abort()` clears timers and closes or terminates the socket. The no-speech timer is armed before the async `#begin`, so a rejected credential lookup cannot hang a turn.
- **Auth:** renewal is single-flight with a cooldown (`renew.ts #inFlight`), and credential-store read/decrypt errors degrade to "signed out" instead of throwing.
- **History:** the journal is crash-safe (partial last line is dropped with a warning; base file written atomically, corrupt file quarantined). Writes are synchronous, so there is no in-process race. History is unbounded by design (`sweep(0)` keeps forever; 374 KB now). Recordings are swept after 24 h (37 files, 79 MB at the time of checking).
- **Processes:** exactly one helper and one capture child under the app, with no orphans or zombies.
- **Paste tier:** both "inserting while Control+Command is still held" warnings (⌃⌘V retries) still pasted successfully with a read receipt. No self-triggered retry loop.

## Not pursued (other owners)

- The chunker tail dropped on every `start()`/restart (`Engine.swift:107`): tail-of-speech analyst.
- The idle cost of the B1 loop (a full `AVAudioEngine` rebuild about 5 times a second for minutes): idle CPU analyst.
