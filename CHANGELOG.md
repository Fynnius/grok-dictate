# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Dictating with AirPods connected works again, the app stops costing CPU while it sits idle, and fewer words go missing at the edges of a take. Findings and evidence: [docs/analysis-2026-11-27](docs/analysis-2026-11-27/README.md).

### Fixed

- **Dictation with a Bluetooth headset as the system input recorded nothing.** Pinning the built-in microphone (0.6.0) made the capture engine rebuild itself about five times a second, for minutes at a time, idle or not; every hold during such a loop delivered zero audio. The engine now restarts only when the device or its format really changed, ignores the change its own restart causes, and after three restarts in two seconds follows the system input for a minute instead. A restart during a take keeps the audio already captured, and one that fails ends the take with an error instead of recording into a dead microphone.
- **Idle CPU.** After a cancelled or discarded take the hidden pill kept animating its waveform at 60 fps, which cost the renderer and GPU process roughly a quarter of a core until the next successful dictation. Hiding the pill now unmounts it.
- **Hands-free takes that started late were thrown away.** The 10 s no-speech check ended any turn the server had not answered yet; it now ends a turn only when the microphone has been silent.
- **The last word of a take.** Capture keeps listening for up to 120 ms after the stop so audio already in flight is delivered, and 300 ms of silence goes to the server before the end of the stream so it can finish the last word. Neither changes the saved recording.
- **Preview text no final confirmed was dropped on a successful turn.** It is now kept as an unconfirmed tail in the pill, History and ⌃⌘V, as it already was on an error.
- **Running the tests, or a second copy of the helper, unmuted a dictation in progress.** The output-mute lock records its owner and is only restored when that owner is gone; a dry-run helper never touches the output.
- **A hold could stick** when Fn was released while the event tap was briefly off, or while the helper restarted. The release is now recovered.
- **A dictation cut off by Secure Input could vanish** when Secure Input cleared before the turn finished. It now lands in History and ⌃⌘V.
- **Fn + Space pressed while the previous dictation was still inserting** started nothing. It now starts hands-free once the insert is done.
- **`Fn` stayed dead after granting Accessibility** until a relaunch. The helper re-checks every second while the hotkey is not working.
- **Terminals that accept and discard an Accessibility write** are now pasted into rather than typed into.
- The "microphone sent no sound" hint only mentions a Bluetooth headset when one was recording, and errors name the service actually used (grok.com or the xAI API).
- A write to a helper or capture process that is exiting no longer raises an error dialog, and one that crashes right after starting is reported instead of restarting for ever.

### Added

- **Settings → Boost a quiet microphone**, on by default. Native capture sends the raw built-in microphone, about 10–15 dB quieter than a browser's auto-gained stream, and grok.com's voice gate is tuned for the browser — so soft words were the first the server skipped. An automatic gain now raises speech towards a normal level before it is sent (at most +20 dB, never clipping, never chasing room tone) and carries its level from one take to the next. Only what goes to the server changes: saved recordings, the level bars and the silence checks keep the raw signal. `scripts/probe-stt.ts --mic-boost` replays a saved take with it for comparison.

### Changed

- **Escape asks twice during a hands-free take.** The first press shows "Press Esc again to cancel"; a second within 1.5 s cancels. Escape is taken system-wide while dictating, so one stray press in another app used to throw away a long take. A hold and the processing moment after a take still cancel on one press, and the pill's ✕ stays immediate.
- **Connecting right after wake.** A network error before the speech service answers is retried for up to 5 s while recording continues.
- **The Grok CLI login is renewed only when dictation uses it**, never blocks startup unless the token has expired, and pauses while the Mac sleeps.
- **The sign-in window matches Dictation via.** A grok.com user is no longer asked for an API key at every launch.
- **One running instance.** A second launch opens Settings instead of starting a second app with its own hotkey.
- **Settings → Microphone processing** is shown only when the Chromium capture fallback is in use; native capture ignores it.
- The passkey sign-in's temporary Chrome profile (about 100 MB) is deleted once its cookies are imported, and on sign-out.
- The log file is written in batches, folds repeated lines, and records a startup timing line. Each take logs counts (words per segment, unconfirmed words, leading digital silence, post-roll), never text.
- Smaller download: React is no longer packaged twice, Finder/iCloud duplicate files are excluded, and the renderers are minified.
- `scripts/probe-stt.ts` takes `--vad-threshold`, `--gain-db`, `--transport grok-com` and real-time pacing, for comparing server settings on saved recordings.

## [0.6.0] — 2026-11-12

Dictating with AirPods no longer ends in silence: the app records from the Mac's own microphone while the headphones keep playing.

### Added

- **Settings → Dictation → Use the Mac’s microphone with Bluetooth headphones**, on by default. When AirPods or another Bluetooth headset is the system input, native capture records from the built-in microphone instead, and the headset stays in its normal playback mode. Not applied when the lid is closed (the built-in microphone is disconnected then) or the Mac has none; wired and USB microphones are left alone. Turn it off to always use the system input.

### Fixed

- **"The microphone sent no sound" with a Bluetooth headset.** Opening a headset's microphone forces it into hands-free (call) mode. The switch stopped the capture engine right after it started, rebuilding it blocked capture for 2–3 s so short holds recorded nothing, and after a stop and start during the handover macOS's Bluetooth stack could leave the headset input sending pure silence for every later hold until it was reconnected. The fix above avoids that mode entirely. The error itself now names a Bluetooth headset as a cause instead of pointing only at mute and Privacy & Security.

## [0.5.0] — 2026-10-15

Secure Input moves to the menu bar and names who holds it, a Grok CLI login no longer fails a dictation in its last minute, and Electron picks up current Chromium security fixes.

### Changed

- **Settings → Dictation splits “where it talks” from “which model”.** _Dictation via_ is xAI API or grok.com. The API path pins [Voice Transcribe 2.0](https://docs.x.ai/developers/model-capabilities/audio/speech-to-text) (1.0 stays selectable). grok.com is still STT 2 Fast, not a third API slug. Existing `grok-stt` configs become a 2.0 pin; existing Fast configs become Dictation via grok.com. Unknown model slugs are kept and sent, not rewritten to the default.
- **Secure Input stays in the menu bar.** When a password field, a password manager or the lock screen turns Secure Input on, macOS disables every event tap and `Fn` goes dead. The app no longer puts a message on screen for it: the menu bar's status row names the app holding it — "Secure Input is on in 1Password", "at the lock screen", or "turn off Terminal ▸ Secure Keyboard Entry" — and a press while it is on plays the error cue. A dictation it cuts off is kept in History.
- **Each take logs what kind of microphone it opened** — transport (built-in, Bluetooth, USB, …) and sample rate — on the `device_open` and `summary` timing lines. Not its name or UID: logs get pasted into issues, a Bluetooth UID carries the MAC address, and names are often personal. About one hold in five took 2–4 s from `Fn` to the first audio, and speech in that gap is never recorded; this is what will say whether a Bluetooth headset switching profiles is the cause.
- Electron 43.7.11 (Chromium security fixes; the grok.com session runs inside it), Vite 8 / electron-vite 6, and the rest of the toolchain to current minors. TypeScript 7, Vitest 5 and jsdom 30 are held back: typescript-eslint does not support TS 7 yet, and the other two need Node 22.

### Fixed

- **"The Grok login was renewed automatically" is only logged when it was.** While the Mac sleeps the Grok CLI defers a refresh and exits 0 with the token unchanged; each of those runs was logged as a renewal. Only an expiry that actually moved counts now. If a dictation meets a token in its last minute and renewing changes nothing, the token is used as long as it has 30 s left — enough for the connection and its retries — instead of failing the dictation.
- **The Swift helper builds on Xcode 27.** `native/build.sh` and `native/test.sh` failed on a new weak-capture diagnostic; `native/test.sh` also runs outside the iCloud-synced tree now, where `codesign` refused its test bundles.
- The output mute no longer leaks a small string per audio device each time it looks one up.

## [0.4.0] — 2026-09-12

The microphone opens through Core Audio, grok.com STT 2 Fast is a real option, and a cancelled take is no longer gone.

### Added

- **Settings → Account** is three independent logins at the top of the pane: xAI API key, grok.com, and Grok CLI. Each row shows its own signed-in / expired / signed-out state. **Sign in with Grok CLI** opens Terminal.app and runs `grok login`, then watches `~/.grok/auth.json` until it is usable. It never writes that file, so there is no CLI Sign out. **Keep the Grok CLI login signed in** moved here from General.
- **History submenu** in the menu bar: the last five transcripts, click to copy, plus Open History…. Same shape as Language.
- **Retry a recording from History.** Esc and session errors now keep the audio (and a history row) instead of throwing it away. History offers Retry while that wav is still on disk. Retry transcribes in place and does not insert — Copy is still the paste action from that window.
- **In-app grok.com sign-in** (Settings → Account → grok.com). STT 2 Fast talks to grok.com's website STT socket using a session that lives in its own Electron partition (`persist:grok-com`), not the system browser's cookies and not the xAI API key. Signing out in Settings clears that partition only.
- **Passkeys (Chrome)** for that grok.com session. Electron cannot show iCloud Keychain passkeys (it is not Safari, and Apple Associated Domains cannot be claimed for grok.com). The button opens Chrome/Edge/Brave, where those passkeys work, then copies only grok.com / x.ai cookies back. The in-app window still works for a password sign-in.

### Changed

- **A take can run for 10 minutes**, up from 6. In the last minute the recording capsule turns orange so the cap is visible before it ends the turn.
- **Transcripts stay until you delete them.** The old days-spinner is gone. Audio sidecars expire after one day, and Retry disappears with them. Stats are over all history on disk.
- Settings groups are one topic each. grok.com is no longer mixed into Dictation.
- **Microphone processing is off by default.** Chromium echo cancellation, noise suppression and auto-gain were always requested, which is what a phone call wants and not what a recogniser wants. The Grok CLI captures raw, and this app mutes other audio while you talk, so there is usually nothing to cancel. Settings → Dictation → Microphone processing turns the three flags back on together. Native capture ignores the setting — it is already raw.
- **Dictation captures through a native Core Audio process** (`grok-dictate-capture`) instead of Chromium `getUserMedia`, when that binary is present. Same 16 kHz mono PCM16, same 100 ms chunks, microphone still opens only when you press. The hidden capture window is created only as a fallback if the binary is missing.
- **Settings → Dictation → Speech model.** _Standard_ (the default) still uses the xAI API with the stored API key / Grok CLI login. _STT 2 Fast_ is `grok-stt-2-fast`, the model grok.com composer dictate uses; it needs the grok.com sign-in above, not the public `api.x.ai` socket.

### Removed

- **Scratchpad.** Menu, HUD button, window, and hash route.
- **Audio cues** from the menu bar. The setting is still in Settings → General.

### Fixed

- **Fn on an error pill starts a new take.** It used to only dismiss the pill, so you had to press once to clear it and again to record. Clicking the pill still just dismisses it.
- **Clicking History in the menu bar opens History.** A macOS submenu never fires its own click, so the row did nothing unless you slid into Open History…. History is now a normal item; recent copies sit under Recent.
- **Dictation no longer inserts `. ,` or `? ,`.** A pause is punctuated by the recogniser as both a sentence end and a comma — inside one `speech_final`, not only at a segment join. Seam repair keeps the sentence-end, drops the comma, and capitalises a closed-class word that follows. Off with **Settings → Dictation → Repair segment joins**, like the other stitch rules.
- The Account row no longer says Sign in when you are already signed in via the Grok CLI.
- **The first word of a hold is no longer cut off waiting for the microphone.** Every Fn press used to construct a new `AVAudioEngine`, `prepare()` it, and `stop()` it at release — and `stop()` throws away the prepare, so the next press paid a cold HAL open (a few hundred milliseconds of speech that never became a sample). The graph is now prepared at launch and **paused** between holds; the orange indicator still only lights while hardware is running. The start cue waits until the device is actually open, so it means "we are listening" rather than "we saw the key".
- **The capture process no longer aborts on the first hold.** `AVAudioEngine.prepare()` was called before the input node existed, which raises an `NSException` Swift cannot catch (`inputNode != nullptr || outputNode != nullptr`). The node is created first, and those exceptions are caught so a graph error is a recoverable HUD message rather than a dead process.

## [0.3.0] — 2026-09-06

Dictation now pastes instead of typing, where pasting is better — and it costs you your clipboard.

### Changed

- **A long dictation lands in one step instead of streaming in character by character.** A 2,000-character transcript took **1,785 ms** to type; it now goes onto the clipboard as a promise and arrives with one ⌘V. 39 % of dictations were long enough to be affected, and the ones going into a terminal were the ones being dropped outright — `cmux` runs xterm.js, which cancels synthetic keystrokes before they reach the shell, so typing more slowly was never going to fix it. Terminals also get real _paste_ semantics now: bracketed paste, no shell autosuggestion churn per character, and embedded newlines that do not submit.

  **The trade, stated plainly: whatever was on your clipboard is gone.** The transcript is never sitting there as plain data — macOS hands it over only when the target actually asks for it — it is marked so clipboard managers skip it, and it is taken back within about 200 ms of being read. But your previous clipboard is not restored, and that is deliberate rather than unfinished: restoring it would mean _reading_ your clipboard first, and reading is the operation macOS has started putting a permission prompt in front of. Writing never prompts.

  **Settings → Dictation → Insert text by.** _Automatic_ (the default) pastes long text and terminals and types everything else. _Typing_ is exactly the old behaviour and never touches your clipboard. _Pasting_ always pastes.

- **The app can now say the text arrived and mean it.** Every earlier "verified" was the app measuring a side effect and inferring from it — and in the application where most dictations land there was no side effect to measure, so it could say nothing at all. A paste comes with a read receipt from the operating system: the target asked us for the text. History shows `inserted · paste`.

- **Typing sends 10× fewer events.** The 20-UTF-16-unit ceiling per keystroke event was folklore from a 2015-era bug report; measured on macOS 26.6, the API does not truncate at 20, 200, 1,000 or 2,000. It is now 200.

- **A brush of `Fn` shorter than 200 ms no longer opens the microphone.** It used to start a turn, show the spinner, then report that the microphone sent no sound. The hold now cancels from recording: no processing, no STT, no error. Distinct from the silence gate in 0.2.0, which still talked to the server.

- **Click the error pill, or press `Fn`, to dismiss it** without starting a new turn.

- **The pill can be dragged.** It still sits at the bottom-centre the next time the app launches.

- **Start and stop are struck glass, not a sine sweep.** The stop cue does not play over the error cue.

### Removed

- **Two subsystems that defended against the wrong thing, and five environment variables.** The slow-down for long text was written against a 60-second dictation a terminal dropped in August. The diagnosis was "too many events too fast", and it appears to have been wrong — the terminal was cancelling the keystrokes at the protocol level, which spacing does not touch. It taxed 39 % of dictations for nothing. The length check meant to catch such drops shipped switched off, because it produced seven false "not inserted" alarms over text that was on screen and never once caught a real one. Both are gone, and the receipt does the job properly. `GROK_DICTATE_INJECT_CHUNK`, `_INJECT_DELAY_MS`, `_INJECT_TAP`, `_INJECT_VERIFY` and `_AX_SKIP` went with them; one setting replaces all five.

## [0.2.0] — 2026-08-27

The round trip is now measurable, and the app shows what it already knew. A dictation session writes a greppable timing line per lifecycle event. The pill stays wordless while you speak. Accidental silent taps no longer wait on the server. System output mutes while the microphone is open. Unicode injection prefers the target process over the global event stream. The audio graph stays warm across holds without lighting the orange indicator. Stats, derived only from history, sit next to History in the menu. Insert outcomes no longer raise a paragraph overlay — History and ⌃⌘V are the recovery.

Transcript accuracy. A hold is cut into segments whenever the speaker pauses, and each segment is re-transcribed with no knowledge of the one before it — so the joins, not the recognition, were where the text was going wrong. Measured over 67 real dictations: 4.9 segments per hold, one every ~8 s, worst case 41.

Insertion honesty. A code review on 2026-08-09, cross-checked against the log of an incident where a 60-second dictation was typed into a terminal, dropped by it, and reported back with a green check, found seven bugs. All seven are fixed here. Four of them were silent data loss: text that was said, was not delivered, and had nothing anywhere admitting it.

### Changed

- **`endpointingMs` now defaults to 2,000 ms, not 400.** 400 came from the Grok CLI, where each segment is its own submitted line; here it cut a hold into five. Ending a turn does not wait for silence, so the longer value costs nothing in latency. Existing settings are untouched — change it under Settings → Dictation.
- Segment joins are repaired before insertion: a duplicated word across the seam is dropped, a sentence capital that lands mid-sentence is lowered, and a "Thank you." hallucinated out of the leading or trailing silence is removed. Deterministic and conservative — no model, and content words are never touched. New **Settings → Dictation → Repair segment joins** turns it off.
- The applied microphone processing (`echoCancellation`, `noiseSuppression`, `autoGainControl` as the device actually reports them) is logged with every capture, so whether Chromium's telephony-tuned processing helps or hurts accuracy here can finally be measured.
- **Insertion waits for the server to finish the turn** instead of firing on the first completed sentence after you stop. It costs the milliseconds between the last segment and the end of the turn — 3 ms in the incident log — and it is what stops a pause just before you release the key from cutting the ending off the text that gets typed.
- **`insert_result` carries `verified`** (`contracts/helper-protocol.md` §2). `true` means the helper confirmed the text landed. `null` means it could not be checked. History records the distinction; the HUD is a wordless green check either way. Unicode length-checking is **off unless `GROK_DICTATE_INJECT_VERIFY=1`** — a false "not inserted" over text that landed (cmux reporting AX length 0) was worse than noticing a drop yourself and pressing ⌃⌘V.
- **Long text is typed more slowly.** Above 200 characters the gap between keystroke events rises from a flat 5 ms to 15 ms, so a minute of dictation takes about half a second to type instead of a quarter. Short insertions are untouched — they were never the ones being dropped. `GROK_DICTATE_INJECT_DELAY_MS` still overrides at any length.
- **History is journalled rather than rewritten on every row.** `history.json` is still rewritten atomically and is still valid JSON at rest; rows appended since the last rewrite live one per line in `history.pending.jsonl` and are folded back at launch. A build older than this one would not see rows still sitting in the journal.
- Roughly half the interface updates while you speak: HUD frames are floored at 90 ms and a frame identical to the one before it is not sent at all.

### Added

- **A timing channel for every dictation.** One `key=value` line per lifecycle event (hotkey → first PCM in main → socket → insert → idle) plus a summary, lengths and counts only. On by default; `GROK_DICTATE_TIMING=0` turns it off. The reducer is still pure — the orchestrator stamps the clock.
- **The pill does not show live words.** A leftover Settings flag from an earlier build is ignored; the capsule is bars and a spinner.
- **Accidental taps are dropped.** A short hold that is measurably silent no longer opens a wait on the server or shows an error. "Yes" / "no" / "OK" are kept. If any partial with text already arrived, nothing is dropped. Off under Settings → Dictation. Distinct from the ten-second no-speech watchdog.
- **Other audio mutes while you talk.** System output mutes after the start cue and restores before the stop cue, on Esc, errors, timeouts, and quit. A crash leaves a lock file the next launch restores. A user who unmutes during the recording is not overwritten. Off under Settings → General.
- **Stats.** Menu bar → Stats. Words, time spent, dictations, insertion rate, where it went, language split — from history, labelled as the retention window (default 90 days), never lifetime. "Time saved" shows the 40 words/minute assumption. Purge zeros the numbers. No transcripts on that screen.
- Unicode injection **posts to the target pid** when it has one, and falls back to the global tap when it does not. Private event source, cleared flags, and the modifier wait stay on both routes. Length-checking is off by default. Pacing is kept.

- **The Grok CLI login now renews itself.** A CLI token lasts hours, so a menu-bar app left running reliably met an expired one — and the result was a dead `Fn` key and an error pill telling you to go and run `grok` yourself. Grok Dictate now runs that command for you: `grok models`, in the background, about four minutes before the token expires, and again at startup if it expired while the app was closed. A dictation that still meets an expired token renews on the spot and continues.

  It is **not** a token refresh path, and the distinction is deliberate — §5.6 forbids one, and `test/e2e/audit-5b.test.ts` still passes over this code unchanged. Nothing here mints, rotates or writes a token; `grok` does all of it, holding `auth.json.lock` exactly as it does when a human runs it.

  Two behaviours worth knowing, both measured against `grok 1.0.5` and documented in `src/main/auth/renew.ts`: a refresh the **server rejects** makes the CLI clear `auth.json` — the login really is gone at that point and you will get the Sign in window — while a refresh that fails because you are **offline** leaves your credentials untouched. Turn the whole thing off with **Settings → General → Keep the Grok CLI login signed in**. Does nothing if you use an xAI API key, which does not expire.

- `npm run replay:history` — replays your own transcripts through the seam repairer and prints what it would have changed. Run it before and after touching a rule; a rule that fires on well-formed sentences is too eager whatever its unit tests say. Reads only, prints locally, sends nothing anywhere.

### Fixed

- **Unmute restores the device that was muted**, even if the default output changed mid-recording. The first mute build compared numeric `AudioDeviceID`s, dropped the lock, and left speakers silent. Restore now looks up a stable CoreAudio UID and only drops the lock after a successful apply (or if the user already unmuted).
- **A reused capture worklet no longer prepends the previous session's leftover frames** onto the next hold. Stop (and the next start) posts a reset; empty input after disconnect does not count as one.
- **The HUD no longer puts issue paragraphs over the document.** "Typed — not confirmed" and "Not inserted — the app ignored the keystrokes" were overlaying text that had in fact landed (cmux reports AX length 0 whether or not it took the keystrokes). Insert outcomes are a wordless check or a red flash; History and ⌃⌘V are the recovery. `0 → 0` AX length is unverifiable, not a failure, if length-checking is turned back on.
- **The end of the last word never reached the server — on every single dictation.** The capture window flushes its final ~100 ms of audio after being told to stop, and the main process was discarding that chunk and ending the turn without it. Stopping is now two-phase: the tail is forwarded, acknowledged, and only then is the turn closed. A capture window that never answers cannot hold a dictation open — it gets 250 ms.
- **Speaking without pausing lost everything if the connection dropped.** Continuous speech produces no confirmed segments at all, so a drop mid-utterance discarded the lot: not in the pill, not in History, not reachable by `Ctrl+Cmd+V`. What was transcribed is now kept, shown and searchable, labelled where the end of it was never confirmed. It is still never typed — half a sentence appearing in your editor is worse than none.
- **A `speech_final` arriving after the insert was dispatched was silently discarded**, losing the last segment of the turn from the pill, from History and from `Ctrl+Cmd+V`. Insertion now waits for the turn to end, so that segment is typed with the rest; the late-arrival path is kept as a safety net and says so in the log when it fires.
- **Typing a password no longer puts a message on screen.** macOS turns on Secure Input whenever a password field takes focus, and the app announced it every single time — a pill explaining that dictation is unavailable, raised at someone who was signing in to something and had no thought of dictating, on top of whatever was on screen before it. It is now said only when you ask for it: press `Fn` (or `Fn+Space`, or `Ctrl+Cmd+V`) inside a password field and it refuses exactly as loudly as before, cue and all, and Secure Input arriving in the middle of a dictation still interrupts you visibly. Otherwise the menu-bar icon changes and nothing else does.
- **Sleeping the Mac mid-dictation could kill the turn** with "the connection stopped responding" on a connection that was perfectly fine. A gap between watchdog checks far longer than the interval means this process was not running, not that the link died; it re-arms and probes instead of failing.
- **Every successful dictation leaked the object holding it** — handlers, accumulated text and options — for the life of the app. A tray app runs for weeks.
- `src/main/stt/frames.ts` described `speech_final` as a re-transcription "of the whole turn". It is one segment. That sentence is why the joins were treated as concatenation for so long.

## [0.1.0] — 2026-08-12

First public-ready release of Grok Dictate. Ad-hoc signed Apple Silicon build — not notarized. See the Gatekeeper note in the [release](https://github.com/Fynnius/grok-dictate/releases/tag/v0.1.0).

### Added

- Hold `Fn` to dictate; `Fn+Space` for hands-free; `Ctrl+Cmd+V` to re-insert
- Streaming transcription against `wss://api.x.ai/v1/stt`
- First-run Sign in window for an xAI API key (Keychain via Electron safeStorage)
- Automatic use of an existing Grok CLI login at `~/.grok/auth.json`
- Menu-bar HUD, History, Scratchpad, and Settings
- Swift helper for the global hotkey and the Accessibility → Unicode insertion ladder
- The clipboard is written only when the user clicks Copy
