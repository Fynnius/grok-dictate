/**
 * Tuning constants, most of them ported from the Grok Build CLI Rust source.
 *
 *  is explicit that the Rust crate is to be treated as an
 * executable *specification* rather than forked — "its tuning constants and
 * edge-case handling are hard-won". Every value below therefore cites the file
 * and line it came from, so a future reader can check the reasoning instead of
 * re-deriving it (IMPLEMENTATION-PLAN.md §4, "Comment the non-obvious").
 *
 * Paths are relative to `grok-build/crates/codegen/xai-grok-voice/`.
 */

/** xAI streaming STT endpoint. `config.rs:36-48`,  */
export const STT_API_BASE = 'https://api.x.ai';
export const STT_WS_PATH = '/v1/stt';

/**
 * grok.com composer dictate (STT 2 Fast). Public `api.x.ai` 404s that model;
 * the website socket is cookie-auth and a different path.
 */
export const GROK_COM_ORIGIN = 'https://grok.com';
export const GROK_COM_STT_API_BASE = 'https://grok.com';
export const GROK_COM_STT_WS_PATH = '/ws/v1/stt';
export const GROK_COM_PARTITION = 'persist:grok-com';
/** Website `web_streaming_dictation_config.vad_threshold`. */
export const GROK_COM_VAD_THRESHOLD = 0.3;
/**
 * grok.com's Cloudflare edge 401s `grok-dictate/0.1`. Chromium/Electron-like
 * is what composer dictate sends.
 */
export const GROK_COM_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 16 kHz mono PCM16. `config.rs:36-48` (`sample_rate = 16000`).
 */
export const SAMPLE_RATE_HZ = 16_000;
export const CHANNELS = 1;
export const BYTES_PER_SAMPLE = 2;

/**
 * 100 ms per chunk = 3,200 bytes at 16 kHz PCM16 mono. This is xAI's own
 * recommended chunk size and what IMPLEMENTATION-PLAN.md
 * §3.3 requires the capture renderer to emit.
 */
export const CHUNK_DURATION_MS = 100;
export const CHUNK_BYTES =
  (SAMPLE_RATE_HZ * CHANNELS * BYTES_PER_SAMPLE * CHUNK_DURATION_MS) / 1000;

/** 32,000 bytes per second of audio — used to size and cap buffers. */
export const BYTES_PER_SECOND = SAMPLE_RATE_HZ * CHANNELS * BYTES_PER_SAMPLE;

/**
 * Cap on the pre-connect PCM backlog. `pipeline.rs:145`
 * (`BACKLOG_MAX_CHUNKS = 1024`). Sized far above any real connect: the connect
 * timeout aborts long before this is reached, so in practice it never drops —
 * it only bounds a pathological hang. 1024 × 100 ms ≈ 102 s of audio.
 */
export const BACKLOG_MAX_CHUNKS = 1024;

/**
 * How long a session may run without any transcript before the STT client
 * looks at the microphone level. `pipeline.rs:198` (`NO_SPEECH_TIMEOUT = 10s`).
 * Disarmed by the first transcript, so long dictation with pauses is
 * unaffected. It exists because "macOS may return silence instead of an error"
 * when mic permission is denied (`pipeline.rs:200-209`).
 *
 * It ends the turn **only if the audio so far is silent** (`SILENT_PEAK`). The
 * Rust original fired on time alone, and that killed 7 of ~100 real hands-free
 * dictations with 9.8 s of sound already sent: a user who pauses before
 * speaking, or speaks softly, can wait that long for a first partial
 * (docs/analysis-2026-11-27/02-audio-truncation.md, F2).
 */
export const NO_SPEECH_TIMEOUT_MS = 10_000;

/**
 * How long a first Escape during a hands-free take waits for the second one
 * that actually cancels it.
 *
 * Escape is taken system-wide for the whole take, and hands-free takes run for
 * minutes while the user works in other apps — closing a dialog, leaving insert
 * mode in vim — so one stray press used to throw away a long dictation
 * (docs/analysis-2026-11-27/02-audio-truncation.md, side note). **Chosen, not
 * measured:** long enough for a deliberate double press, short enough that two
 * unrelated presses rarely land inside it.
 */
export const ESCAPE_CONFIRM_MS = 1_500;

/**
 * Below this loudest-chunk RMS (normalised 0..1, one value per 100 ms chunk),
 * nothing reached the microphone that could have been speech. A muted or
 * permission-denied device, or a Bluetooth headset whose hands-free link never
 * came up, delivers exact digital silence (0.0); an open microphone in a quiet
 * room reports room tone well above this. −54 dBFS sits between them.
 *
 * `src/main/state/machine.ts` uses the same constant to pick the no-speech
 * copy from the `LEVEL` events — the RMS the capture helper computes for each
 * chunk.
 */
export const SILENT_PEAK = 0.002;

/** `streaming.rs:63-68` — 15 s on the WebSocket connect. */
export const STT_CONNECT_TIMEOUT_MS = 15_000;

/** `streaming.rs:154` — 10 s waiting for `transcript.created` after connect. */
export const STT_READY_TIMEOUT_MS = 10_000;

/**
 * Silence appended after the last captured chunk, before `audio.done`.
 *
 * Without it the stream ends on the last sample the microphone delivered, often
 * mid-word, and the server's VAD and decoder have nothing to settle on: the
 * last word is the one most often clipped or dropped. Trailing padding is
 * standard practice for streaming ASR (docs/analysis-2026-11-27/02, F7).
 * 300 ms is three whole chunks, so the 3,200-byte chunking is kept.
 *
 * Sent by the STT client only. The captured audio (history WAV, Retry buffer)
 * never contains it, and the client reports `transcript.done`'s duration with
 * the padding taken back out.
 */
export const END_OF_TURN_PADDING_MS = 300;

/**
 * Silence, in ms, before the server declares end of utterance.
 *
 * **This is the one constant here that is deliberately not the Rust CLI's.**
 * `config.rs:36-48` sets 400 and xAI documents 10; both are tuned for a TUI
 * prompt box, where each endpointed segment is its own submitted line. Here the
 * user defines the turn boundary by letting go of a key, and every mid-hold
 * split is pure cost: the server re-transcribes each segment independently, so
 * a split loses the word straddling it, re-capitalises the next one, and
 * sometimes hallucinates a "Thank you." into the pause.
 *
 * Measured over 67 real dictations at 400 ms (a user's own `main.log`): **4.9
 * segments per turn on average**, one every ~8 s, worst case 41 in a single
 * hold. Their transcripts carry the damage verbatim — `run? From the Mac.` +
 * `A book at home.` for "MacBook", `you You have like index?`, `and it should
 * Do any code changes yet` for "it shouldn't do".
 *
 * 2,000 ms is longer than a thinking pause and shorter than the gap that means
 * the user has genuinely stopped. It costs nothing at the end of a turn: spike 2
 * measured `audio.done` → `speech_final` at 318-344 ms *regardless* of this
 * value, because ending the turn explicitly does not wait for silence. It only
 * suppresses mid-hold splits, which is the entire point.
 *
 * `src/shared/stitch.ts` repairs the seams that remain. Fewer seams first,
 * though — a repaired seam is still worse than one that never happened.
 */
export const DEFAULT_ENDPOINTING_MS = 2_000;

/** `keyterm`: max 100 terms of 50 chars each. */
export const KEYTERM_MAX_COUNT = 100;
export const KEYTERM_MAX_LENGTH = 50;

/**
 * Hard ceiling on a single recording. The xAI socket has no published session
 * cap (spike 4 streamed 15 min without a server close). This bounds the
 * full-utterance buffer (§11.1.1) at 10 min × 32 KB/s ≈ 19 MB, and the HUD
 * turns the capsule orange for the last `RECORDING_WARN_REMAINING_MS`.
 */
export const MAX_RECORDING_MS = 10 * 60 * 1000;
/** How long before the cap the recording capsule warns (orange). */
export const RECORDING_WARN_REMAINING_MS = 60_000;
export const MAX_UTTERANCE_BUFFER_BYTES = (MAX_RECORDING_MS / 1000) * BYTES_PER_SECOND;

/**
 * Unicode injection chunking, and the mirror of
 * `TextChunker.defaultMaxUTF16Units` in the helper — that file carries the
 * reasoning.
 *
 * Was 20 until 2026-09-06, from 2015-era reports that
 * `CGEventKeyboardSetUnicodeString` truncates at about twenty units. Measured
 * on macOS 26.6 with `--probe-chunk`, it does not truncate at 20, 200, 1,000 or
 * 2,000. 200 is FluidVoice's value and means 10× fewer events for the same
 * text.
 */
export const UNICODE_CHUNK_UTF16_UNITS = 200;

/**
 * Margin before `expires_at` at which the token is treated as already expired,
 * so a session cannot die mid-utterance. IMPLEMENTATION-PLAN.md §3.3: "use
 * `key` as bearer if `expires_at` is in the future with ≥ 60 s margin".
 */
export const TOKEN_EXPIRY_MARGIN_MS = 60_000;

/** Where the Grok CLI keeps its OIDC tokens. */
export const AUTH_JSON_RELATIVE_PATH = '.grok/auth.json';

/** Encrypted API-key file, relative to Electron `userData`. */
export const CREDENTIALS_FILE_NAME = 'credentials.json';

/** Official page for creating an xAI API key. */
export const XAI_CONSOLE_API_KEYS_URL = 'https://console.x.ai/team/default/api-keys';

/** Official streaming STT docs. */
export const XAI_STT_DOCS_URL =
  'https://docs.x.ai/developers/model-capabilities/audio/speech-to-text';

/**
 * Sentinel expiry for an xAI API key. The speech service does not tell us when
 * a key will be revoked, so `getBearer` treats a stored key as always valid
 * and lets a 401 surface the real failure.
 */
export const API_KEY_SENTINEL_EXPIRY = new Date('2099-01-01T00:00:00.000Z');

/** Protocol version carried by every helper frame (IMPLEMENTATION-PLAN.md §3.1.2). */
export const HELPER_PROTOCOL_VERSION = 1;
