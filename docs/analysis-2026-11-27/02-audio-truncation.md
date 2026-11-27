# 02 — "Part of what I said doesn't get transcribed": our side or the model's?

Scope: the full lifetime of one utterance in Grok Dictate 0.6.0 (branch `dev`), from Fn-down to inserted text, looking for every place audio or text can be lost. Read-only: no repo files were changed, the app was not restarted, and no audio was re-sent to any server.

## Verdict

**Both, and they are different failures.**

- **In the middle of a normal dictation, our audio path loses nothing.** In all 90 completed sessions in the log, the bytes captured, the bytes sent and the audio duration the server acknowledged (`transcript.done.duration`) agree to the millisecond. No chunk is dropped between the mic tap and the socket. So when a word goes missing from the middle of an otherwise good dictation, the server decided not to transcribe audio it received. That is model-side behaviour, but two of our parameter choices probably make it worse (F3, F4).
- **Our side loses audio or text at the edges, and loses whole dictations under some conditions:**
  - an AVAudioEngine rebuild loop with AirPods connected delivered zero audio for every hold during the loop (F1);
  - the 10 s no-speech watchdog killed 7 % of real dictations (F2);
  - roughly 150–220 ms is dead at the start of each take, and roughly 75 ms is cut at the end (F6, F7);
  - interim text that no final covers is dropped silently on a successful turn (F5).

**Confidence.** High that the stream itself is lossless (measured). High that F1 and F2 lose real dictations (measured). Medium that model-side drops explain most of the "part of it is missing" reports. The audio reached the server, so whatever is missing was dropped there. Whether the cause is the VAD gate, seam splicing or language is still a hypothesis. The diagnostic plan at the end settles it.

## Evidence base

- `~/Library/Logs/grok-dictate/main.log` and `main.log.1`: 142 sessions between 2026-11-21 and 2026-11-27, every one on the grok.com "STT 2 Fast" transport (`grok-stt-2-fast`, `endpointing=1500`, `vad_threshold=0.3`). The log level is `info`, so the client's `debug` lines are absent: backlog flush, `end of turn sent`, `capture stopped`.
- `~/Library/Application Support/grok-dictate/recordings/`: 37 WAVs linked from history rows. History supplied only counts (characters and words), never text.
- User config, non-sensitive fields only: `sttTransport=grok-com`, `endpointingMs=1500`, `repairSeams=false`, `audioCues=false`, `silenceGate=true`, `muteWhileRecording=true`, `languageMode=auto`, `micProcessing=true`. `micProcessing` is Chromium-only, and the native capture path ignores it.
- 118 of 140 sessions were converted to hands-free (Fn+Space). Hands-free is the normal mode in this data set, so a session normally ends on a bare Fn press, not a release.
- `nice npx vitest run src/main/stt src/main/audio src/shared --maxWorkers=2`: 23 files, 279 tests, all passing.
- xAI docs, fetched 2026-11-27: https://docs.x.ai/developers/model-capabilities/audio/speech-to-text

## Lifetime of an utterance: where loss can happen

| Stage                                     | Code                                                            | Loss?                                                                                                                    | Evidence                                                                      |
| ----------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Fn-down → capture start                   | `orchestrator.ts:261`, `CaptureApp.swift:90`                    | ~50 ms (`device_open` median)                                                                                            | timing lines                                                                  |
| Device open → first live sample           | `Engine.swift:100-150`                                          | **~60–100 ms head, then 70–120 ms of exact digital zeros** in every WAV (F6)                                             | WAV analysis                                                                  |
| Device change mid-hold                    | `Engine.swift:377-412`                                          | **Restart gap plus dropped chunker tail. With AirPods, an endless loop that delivers no audio** (F1)                     | 11 loop episodes; 4 sessions with `pcm_bytes=0`                               |
| Tap → chunker → stdout → main             | `PcmChunker.swift`, `native-transport.ts`, `coordinator.ts:309` | none                                                                                                                     | pcm bytes = sent bytes in every session                                       |
| Pre-connect backlog                       | `client.ts:296-310`, `client.ts:665-697`                        | none (cap 1024 chunks ≈ 102 s, never hit)                                                                                | no `dropped pre-connect` warning                                              |
| `ws.send` while not OPEN                  | `client.ts:313`                                                 | silent drop, but only while the socket is closing (an error path follows)                                                | never observed                                                                |
| Client → server                           | —                                                               | none                                                                                                                     | `sentSec` equals the server's `duration` to the millisecond in 90/90 sessions |
| Server VAD and recognition                | server (`vad_threshold=0.3`, `url.ts:146`)                      | **possible: model-side drops of soft words and seam words** (F3, F4)                                                     | low words-per-speech-second outliers; seam examples in `stitch.ts`            |
| No-speech watchdog                        | `client.ts:281-289`, `constants.ts:62`                          | **whole turn discarded after 10 s with no text** (F2)                                                                    | 7 of ~100 real sessions                                                       |
| Stop → tail                               | `Engine.swift:181-206`, `CaptureApp.swift:166-176`              | **~75 ms median not delivered**, no post-roll (F7)                                                                       | (wall time − PCM time) per session                                            |
| `audio.done` → finals → `transcript.done` | `client.ts:318-344`, `client.ts:797-833`                        | none observed (finish timeout never hit; every turn got `transcript.done`)                                               | log                                                                           |
| Finals → committed → insert               | `frames.ts:200-217`, `machine.ts:776-779`                       | **interim text not covered by a final is dropped on success** (F5); stitching cannot drop words with `repairSeams=false` | code                                                                          |
| Esc while dictating                       | `ui/escape.ts`                                                  | whole turn cancelled (kept in history)                                                                                   | 25 Esc cancels (side note)                                                    |

## Findings

### F1 — AirPods: the AVAudioEngine rebuild loop delivers no audio (our side, 0.6.0 regression)

- **Where:** `native/Sources/grok-dictate-capture/Engine.swift:377-412` (`handleConfigurationChange`), together with `Engine.swift:251-315` (`finishRebuild`, which pins the device at `:282` and re-observes at `:314`) and `Engine.swift:107` (`start` runs `releaseSession(dropTail: true)`).
- **What happens:**
  1. Every `AVAudioEngineConfigurationChange` sets `converter = nil` (`:392`).
  2. That forces a full rebuild: a new `AVAudioEngine` and a new `setDeviceID(builtIn)`.
  3. Pinning the device on the new engine evidently posts another configuration change for that engine.
  4. Steps 1–3 repeat every 150–250 ms.
- **When idle,** the process rebuilds the graph about 5 times per second.
- **When live,** each pass calls `start()`, which drops the pending chunk and restarts the hardware. No tap buffer ever survives long enough to reach the chunker.
- **Evidence:**
  - 11,610 log lines reading `default input is a Bluetooth headset; capturing from the built-in microphone`.
  - 11 loop episodes, lasting 2 s to 17.7 min, with a period of 168–245 ms.
  - On 2026-11-27, four holds started inside the 14:39–14:57 episode. Each logged `engine restarted after a device change` every ~170 ms. Each ended with `pcm_bytes=0`, `sentSec=0` (3.1 s and 3.8 s holds), or with `stt_no_speech`.
  - The device was reported as `built_in`, so the pin itself worked. The loop is what kills the audio.
  - Collateral damage: the log spam rotates `main.log` within days, which destroys other evidence.
- **Does it explain the symptom?** For "nothing was transcribed": yes, high. For "part of it": medium. Any single mid-session configuration change, for example AirPods connecting or the default route changing while dictating, costs roughly 100 ms of dropped chunker tail plus a 100–150 ms cold restart. A loop that starts mid-dictation loses everything after that point.
- **Fix:**
  - Ignore a configuration change when the target device and hardware format are unchanged. Compare before rebuilding instead of setting `converter = nil` unconditionally.
  - Suppress the notification posted by our own `setDeviceID` (ignore notifications for a few hundred ms after a rebuild), and debounce.
  - Cap rebuilds, for example 3 per 5 s. Past the cap, log once and fall back to the unpinned default.
  - On a live restart, keep the chunker tail: restart without `releaseSession(dropTail: true)`.
  - Log the cause (the input device ID and formats before and after), not just the result.
- **Risk:** medium. This is device-routing code with a crash history (`NSException` on `prepare()`). Needs a live AirPods test, which the 0.6.0 change has not had yet.
- **Effort:** M.

### F2 — The 10 s no-speech watchdog discards real hands-free dictations (our side)

- **Where:** `src/main/stt/client.ts:281-289` arms it, `:627` disarms it on the first non-empty partial, and the constant is `src/shared/constants.ts:62`.
- **What happens:** if the server has returned no text 10 s after the turn starts, the turn fails with `stt_no_speech` and the audio is discarded from the live path. The audio is archived to history, but nothing is typed.
- **Evidence:**
  - 7 sessions failed with exactly `sentSec=9.8`: 9.8 s of audio had reached the server.
  - Time to first partial across 100 sessions: p50 1.6 s, p90 3.6 s, maximum **9.45 s**, with four sessions above 6 s.
  - The failures sit on the tail of the same distribution. These are hands-free turns where the user paused before speaking, or spoke softly enough that the server produced no text for a while (see F3).
  - The watchdog was ported from the Grok CLI to detect a denied microphone, which delivers digital silence. The machine already tells silence from sound by peak level (`machine.ts` `noSpeechCopy`, `SILENT_PEAK = 0.002`).
- **Does it explain the symptom?** For whole dictations: yes, high. It also cuts off speech that starts late in a hands-free take.
- **Fix:**
  - Fire only when the captured peak is below the silent threshold, which is the case the watchdog exists for.
  - Otherwise do not kill the turn: keep recording, or at most warn in the HUD.
  - Alternatively, disable it in hands-free mode, or raise it substantially (for example 30 s) when the level shows sound.
- **Risk:** low. The dead-microphone case keeps its fast error.
- **Effort:** S.

### F3 — Server VAD gate at 0.3 on raw, un-gained audio (model-side drop, our parameter)

- **Where:** `src/shared/constants.ts:26` (`GROK_COM_VAD_THRESHOLD = 0.3`) and `src/main/stt/url.ts:146`. The capture path applies no gain (`Engine.swift:20-21`, "no AGC").
- **What the docs say:** the streaming `vad_threshold` default is **0.08** (range 0–1, and `0` disables the gate). "Lower values catch quiet speech but can produce spurious text." It "does not affect endpointing or `speech_final` timing", meaning it gates what gets recognised. Audio the gate rejects is never transcribed.
- **Evidence:**
  - The 0.3 value was copied from grok.com's web dictation config. The website almost certainly captures through `getUserMedia`, where Chrome enables `autoGainControl` by default. Assumption: not verified that grok.com leaves it on.
  - The native capture sends the raw built-in mic. The median RMS of active 20 ms frames in the analysed recordings is −36 to −41 dBFS, roughly 10–15 dB below typical AGC-processed speech.
  - So the model gets quieter audio than the setting was tuned for, at a gate about 4× stricter than the API default.
  - Words per active-speech second across 32 inserted recordings: 1.6–3.8, median ≈ 2.8. Three inserted takes fall below 2.0 (1.59, 1.86, 1.96). These are the candidates for dropped speech. The measure cannot separate dropped words from background noise counted as "activity"; see the diagnostic plan.
- **Does it explain the symptom?** For "soft or trailing words missing": medium. This is the most plausible mechanism for drops in the middle of a stream, given that every byte reached the server.
- **Fix:**
  - A/B test `vad_threshold` at 0.08 and 0 against 0.3 on the saved WAVs (plan, step 2).
  - Alternatively apply a fixed gain or a simple AGC in capture. AGC also changes the silence-gate and level semantics, so measure first.
  - Alternatively switch the transport to `api.x.ai` with `grok-voice-transcribe-2.0`, which uses the 0.08 default.
- **Risk:** low to medium. A lower gate can hallucinate text out of noise; the docs warn about this.
- **Effort:** S to change, M to evaluate.

### F4 — Seams between endpointed segments drop words (model-side, our parameter)

- **Where:** the `endpointingMs` user setting is 1500 (default `constants.ts:96`, 2000); `frames.ts:204-209`; `src/shared/stitch.ts:32-38`.
- **What happens:** each `speech_final` re-transcribes one segment, independently of the one before it. `stitch.ts` documents real examples of words eaten at a seam: a split compound and a lost negation. These are unrecoverable without the audio.
- **Evidence:**
  - Up to 39 finals in one 409 s turn, and 13–14 in several 2–3 min turns. Each seam is a cut point at a pause, which is exactly where sentence-final words trail off.
  - The docs confirm `speech_final` is the "complete stitched utterance". Our accumulator (`frames.ts:200-217`) is therefore correct to replace the locked chunk-finals rather than concatenate them; this is not a client bug.
  - Long single segments are not truncated by the server: one turn of 120 s with 1 final produced about 16.7 chars/s, and one of 145 s with 1 final about 11 chars/s.
  - With `repairSeams=false`, our join is a plain concatenation and removes nothing.
- **Does it explain the symptom?** Medium, for the words just before or after a thinking pause.
- **Fix:**
  - Raise `endpointingMs` toward 5000, the documented maximum. End-of-turn latency does not depend on it (spike 2), so the only cost is a later live preview.
  - Longer term: optionally re-transcribe the full utterance buffer in one pass after `transcript.done` for long turns. The buffer already exists, and History Retry (`transcribe.ts`) is most of the machinery.
- **Risk:** low.
- **Effort:** S for the setting, L for the re-transcription.

### F5 — Interim text not covered by a final is dropped on a successful turn (our side, frequency unknown)

- **Where:** `src/main/state/machine.ts:776-779` (`beginInsert` sets `interim: ''`), reached from `endTurn` at `:918`. The same pattern is in `src/main/stt/transcribe.ts` (`lastInterim` is ignored when any final exists).
- **What happens:** on `SESSION_ERROR`, interim text is salvaged and labelled `unconfirmedTail` (`state-machine.md` §10). On a successful `TURN_ENDED`, any interim text after the last final is discarded silently. If the server's last `speech_final` is shorter than what the preview showed (its VAD dropped the tail, or its re-transcription differs), the lost words never appear anywhere: not in the insert, the HUD or history.
- **Evidence:** none either way. Nothing logs the interim length at `TURN_ENDED`, and that gap is itself a finding.
- **Likelihood:** low to medium. This is exactly the failure that would read as "the end of what I said is missing", and nothing would show it.
- **Fix:**
  - First, log `interim_len_at_done` (a count, no text) and per-segment `last_interim_words` against `final_words`.
  - If a non-empty uncovered interim shows up in practice, append it with the existing `unconfirmedTail` label, or at least record it in history.
- **Risk:** low.
- **Effort:** S.

### F6 — Start: ~150–220 ms dead window, no pre-roll (our side, minor for hands-free use)

- **Where:** `Engine.swift:100-150` (warm `start()` after `pause()`) and `orchestrator.ts:261-300`.
- **Evidence:**
  - `device_open` lands about 50 ms after Fn-down.
  - Every one of the 37 WAVs then contains 60–100 ms of low-level audio followed by **70–120 ms of exact digital zeros**. Two WAVs instead start with about 170 ms of zeros.
  - Live audio therefore starts about 200 ms after Fn-down.
  - The origin of the zero run is unknown: it could be the HAL restarting after `pause()`, or converter priming. It is consistent across takes.
  - `audioCues=false`, so the user gets no "listening" signal.
- **Likelihood:** low for hands-free sessions (84 % of this data set), where speech usually starts after pressing Space. Medium in hold mode, where the first syllable can clip.
- **Fix:** log the zero-run length per take. Then either keep the engine running for a short pre-roll ring buffer (this costs the orange indicator while idle, which is a product trade-off), or find and remove the zero run. At minimum, suggest enabling the start cue.
- **Effort:** M.

### F7 — End: ~75 ms of in-flight audio discarded at stop, no post-roll, no trailing padding (our side, minor)

- **Where:** `Engine.swift:181-206`. `releaseSession` sets `onChunks = nil` and `converter.reset()` before `removeTap` and `pause()`. A tap buffer in flight, or waiting on the lock, is dropped by the guard at `:421`. Audio still in the IO cycle is never delivered.
- **Evidence:**
  - For each session, (wall time from device open to drain) − (PCM duration) = 15–146 ms, median **75 ms**, consistently. This is how much audio before the stop never reaches the chunker.
  - Six of 37 WAVs end with sound in the last 300 ms (−20 to −36 dBFS). That could be speech or the Fn key click.
  - `audio.done` goes out right after the last PCM, with no trailing silence for the server's VAD or decoder to settle on.
- **Likelihood:** low to medium for "the last word is clipped", especially if the user presses Fn while still finishing a word.
- **Fix:**
  - Post-roll: keep the tap installed until a buffer whose `AVAudioTime` passes the stop host time, about 100–150 ms, then release.
  - Append about 300 ms of zero PCM before `audio.done`. This is cheap and is common practice for streaming ASR.
- **Risk:** low. Adds about 150–300 ms before the final.
- **Effort:** S (padding) to M (time-based post-roll).

### Lower-probability items checked

- **Silence gate** (`silence-gate.ts`): applies only to takes of 900 ms or less with no text. 6 takes were gated, all short taps at peak 0.025 or below. Low.
- **Drain timeout** (`coordinator.ts:104`, 250 ms): never fired. **Finish timeout** (8 s): never fired. **Liveness failure:** never fired. Every completed turn received `transcript.done` with a duration.
- **Finals after `transcript.done`:** the client marks the turn terminal on `done`, but the docs say the connection closes after `done`, so nothing follows it. The "final during inserting" warning never appeared.
- **One recording** contains two mid-stream zero runs (32 ms and 84 ms) with no matching log event, possibly an IO overload. Isolated.
- **Language:** `auto`, with turns detected across several languages, including occasional misdetections. Code-switching or dialect can make the model skip or translate stretches. Model-side; unquantified.
- **`filler_words` defaults to false:** the server strips "um" and "uh", which can read as "missing words". Benign.
- **Side note, Esc:** Esc is a global cancel while recording (`ui/escape.ts`). 25 of 140 turns were cancelled, several after a minute or more of speech, and in terminals and editors Esc is an everyday key. The text survives in history as `cancelled`, but nothing is typed. Worth checking whether some cancels were accidental.

## Server protocol vs. what the client does

| Docs                                                                              | Client                                                                         | OK?                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------ |
| Wait for `transcript.created` before sending audio                                | backlog until `created`, then flush (`client.ts:665-697`)                      | yes                            |
| 100 ms chunks, 3200 bytes for 16 kHz PCM16                                        | `CHUNK_BYTES` 3200                                                             | yes                            |
| `audio.done` triggers the flush and `transcript.done`, then the connection closes | `audio.done` sent after drain and backlog; a close after finish counts as done | yes                            |
| `speech_final` is the "complete stitched utterance"                               | replaces the locked chunk-finals                                               | yes                            |
| `endpointing` default 400, range 0–5000                                           | 1500 (user setting)                                                            | allowed (F4)                   |
| `vad_threshold` default 0.08 on the API                                           | 0.3 on grok.com                                                                | see F3                         |
| Real-time-paced chunks                                                            | live path paced; History Retry sends everything in one burst                   | Retry is not a faithful replay |

## Diagnostic plan to settle the open questions

1. **Instrument, as counts only and never text:**
   - per final: word count, the server's `start` and `duration`, and the last interim word count before it;
   - `interim_words_at_done`;
   - per take: the length of the leading zero run;
   - the configuration-change cause and count;
   - per-take peak and RMS on `stt_no_speech` failures.

   This answers F5 and F7 directly. It also lets us build an audio-coverage map: compare the time ranges the finals cover with the speech-energy regions of the saved WAV. Speech energy with no final over it is a server-side drop, and if those regions are quieter than the rest, the VAD gate is implicated.

2. **Offline A/B on the saved WAVs.** Use a _real-time-paced_ replay via `scripts/probe-stt.ts`, which first needs a `vad_threshold` flag and the grok.com cookie path. Run the low-words-per-second takes plus 5 normal ones under four conditions:
   - (a) the current settings;
   - (b) `vad_threshold` 0.08;
   - (c) `vad_threshold` 0;
   - (d) +12 dB gain, at the current settings.

   If (b), (c) or (d) recover words that (a) loses, F3 is confirmed and the fix is ours. If all four agree, the drops are intrinsic to the model.

3. **Endpointing A/B:** replay the same takes at 1500 and at 5000. Words that appear only at 5000 were lost at the seams (F4).
4. **Live check of the F1 fix with AirPods**, in this order: connect AirPods as the default input; idle for 2 minutes; start a hold; connect or disconnect mid-hold. Assert that there are no more than 3 rebuilds and that `pcm_bytes` > 0.
5. **Watch the `stt_no_speech` rate** after F2 ships. It should drop to zero for turns that contain sound.
