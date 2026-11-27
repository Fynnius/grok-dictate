/**
 * FROZEN CONTRACT — user configuration schema and defaults.
 *
 * Frozen at the end of Phase 1 (IMPLEMENTATION-PLAN.md §2). Phase 4 owns the
 * settings UI and the on-disk store; this file owns the shape and the defaults.
 *
 * Parsing is forgiving in one specific way: an unreadable or partially invalid
 * file falls back to defaults per field rather than failing the app to a stop.
 * Dictation must still work when the config is corrupt.
 *
 * ## 2026-08-22 latency/honesty pass
 *
 * Three flags added, each because the new behaviour discards, rewrites, or
 * reaches outside the app, and a user who disagrees must be able to switch
 * it off without waiting for a release (`repairSeams` is the precedent):
 *
 *   - `liveHudText` — leftover flag. The pill is wordless; this is parsed so
 *     an older config.json still loads, and is otherwise ignored.
 *   - `silenceGate` — drop a short, measurably silent tap without waiting on
 *     the server. Off restores "every release goes to STT". Default on.
 *   - `muteWhileRecording` — mute system output while the mic is open. Off
 *     leaves the user's music alone. Default on.
 *
 * ## 2026-09-06 paste tier
 *
 * One flag, `insertMethod`, for the same reason and by the same rule: pasting
 * replaces what the user had on their clipboard, and anything that discards
 * something of the user's gets a switch. Default `auto`.
 *
 * ## 2026-09-19 speech model / transport split
 *
 * Dictation talks to one of two sockets. That is `sttTransport`, not a model
 * id. The public xAI API catalog (`grok-voice-transcribe-2.0` /
 * `grok-voice-transcribe-1.0`) is `sttModel`. grok.com STT 2 Fast is the
 * grok.com transport, not a third catalog entry. Legacy `grok-stt` configs
 * pin Transcribe 2.0; legacy `grok-stt-2-fast` becomes transport `grok-com`.
 *
 * ## 2026-11-12 Bluetooth headset microphone
 *
 * One flag, `preferBuiltInMic`. Opening an AirPods microphone forces the
 * headset into hands-free mode, and macOS's Bluetooth stack measurably wedges
 * there (silent input until the headset reconnects — see
 * `native/Sources/CaptureCore/InputRouting.swift`). With the flag on, native
 * capture records from the built-in microphone while the headset keeps
 * playing. A setting because it changes which microphone hears the user.
 * Default on.
 */

import { z } from 'zod';
import {
  DEFAULT_ENDPOINTING_MS,
  KEYTERM_MAX_COUNT,
  KEYTERM_MAX_LENGTH,
} from '../src/shared/constants.js';

/**
 * `auto` here means *the app's own detection*, not the wire value. Grok's
 * `auto` never reaches the wire — `language.rs` resolves it from the process
 * locale and the code asserts "must never send auto to STT API". Whatever we
 * send is always a concrete catalog code.
 *
 * What `auto` actually does is decided by spike 1 and 3 (docs/spike-results.md):
 * if the server reports a detected language, read it; otherwise sticky
 * per-utterance detection.
 */
export const LANGUAGE_MODES = ['auto', 'de', 'en'] as const;
export const LanguageModeSchema = z.enum(LANGUAGE_MODES);
export type LanguageMode = (typeof LANGUAGE_MODES)[number];

/**
 * Which socket a hold talks to.
 *
 * `api` is `wss://api.x.ai/v1/stt` with the stored API key / env / Grok CLI
 * bearer. `grok-com` is `wss://grok.com/ws/v1/stt` with grok.com cookies and
 * a fixed model (`GROK_COM_STT_MODEL`). These are not versions of each other.
 */
export const STT_TRANSPORTS = ['api', 'grok-com'] as const;
export const SttTransportSchema = z.enum(STT_TRANSPORTS);
export type SttTransport = (typeof STT_TRANSPORTS)[number];
export const DEFAULT_STT_TRANSPORT: SttTransport = 'api';

/**
 * Public xAI Speech-to-Text catalog (docs 2026-09-18).
 *
 * Always sent as the `model` query parameter — we do not omit it and hope
 * the server default stays put. `grok-stt-2-fast` is not in this list: it
 * only exists on grok.com.
 */
export const API_STT_MODELS = ['grok-voice-transcribe-2.0', 'grok-voice-transcribe-1.0'] as const;
export type ApiSttModel = (typeof API_STT_MODELS)[number];
export const DEFAULT_STT_MODEL: ApiSttModel = 'grok-voice-transcribe-2.0';
export const GROK_COM_STT_MODEL = 'grok-stt-2-fast';

/** Wire model id: a catalog slug, grok.com Fast, or a user-kept unknown string. */
export type SttModel = string;

export const API_STT_MODEL_LABELS: Record<ApiSttModel, string> = {
  'grok-voice-transcribe-2.0': 'Transcribe 2.0',
  'grok-voice-transcribe-1.0': 'Transcribe 1.0',
};

const LEGACY_STT_MODELS = new Set(['grok-stt', 'grok-stt-2-fast']);

export function isKnownApiSttModel(model: string): model is ApiSttModel {
  return (API_STT_MODELS as readonly string[]).includes(model);
}

export function isGrokComSttModel(model: string): boolean {
  return model === GROK_COM_STT_MODEL;
}

export function sttModelLabel(model: string): string {
  if (isKnownApiSttModel(model)) return API_STT_MODEL_LABELS[model];
  if (isGrokComSttModel(model)) return 'STT 2 Fast';
  return model;
}

/** `sttModel` is a free string so an unknown slug is kept, not rewritten. */
export const SttModelSchema = z.string().min(1).max(128);

/** The 25-code xAI STT catalog. */
export const STT_LANGUAGE_CATALOG = [
  'ar',
  'cs',
  'da',
  'nl',
  'en',
  'fil',
  'fr',
  'de',
  'hi',
  'id',
  'it',
  'ja',
  'ko',
  'mk',
  'ms',
  'fa',
  'pl',
  'pt',
  'ro',
  'ru',
  'es',
  'sv',
  'th',
  'tr',
  'vi',
] as const;

/** `language.rs:30` — `STT_LANGUAGE_DEFAULT = "en"`. */
export const STT_LANGUAGE_DEFAULT = 'en';

export const HotkeyBindingsSchema = z.object({
  /** Push-to-talk. `fn` is `kCGEventFlagMaskSecondaryFn`. */
  ptt: z.string().min(1).default('fn'),
  /** Hands-free toggle. */
  toggle: z.string().min(1).default('fn+space'),
  /**
   * In-memory re-insertion, NOT a paste. Wispr Flow uses the
   * same combination for "Paste Last Transcript" (§4.7) — convergent design.
   */
  retry: z.string().min(1).default('ctrl+cmd+v'),
});
export type HotkeyBindings = z.infer<typeof HotkeyBindingsSchema>;

export const AppConfigSchema = z.object({
  languageMode: LanguageModeSchema.default('auto'),

  /**
   * Which socket a hold talks to. Independent of which API model is pinned
   * — grok.com STT 2 Fast is this field, not `sttModel`.
   */
  sttTransport: SttTransportSchema.default('api'),

  /**
   * xAI API model slug, sent as the `model` query parameter on
   * `wss://api.x.ai/v1/stt`. Ignored on the grok.com transport, which always
   * sends `GROK_COM_STT_MODEL`. Unknown slugs are kept and sent as-is so a
   * hand-edit survives until the next catalog update.
   */
  sttModel: SttModelSchema.default(DEFAULT_STT_MODEL),

  /**
   * Server-side custom dictionary: max 100 terms × 50 chars.
   *  expects this to improve real accuracy *more* than
   * language detection does, because the user's speech is code-switched
   * ("deployed that on the staging server") and no language setting
   * handles a sentence whose correct answer is neither language.
   */
  keyterms: z.array(z.string().min(1).max(KEYTERM_MAX_LENGTH)).max(KEYTERM_MAX_COUNT).default([]),

  /**
   * Silence before the server declares end of utterance — and, measured, the
   * single biggest lever on transcript quality this app has. See
   * `DEFAULT_ENDPOINTING_MS` for the field data behind the default.
   */
  endpointingMs: z.number().int().min(10).max(5000).default(DEFAULT_ENDPOINTING_MS),

  /**
   * Repair the joins between `speech_final` segments before inserting.
   *
   * One hold produces several segments, each re-transcribed with no knowledge
   * of the one before it, and the joins are where the text goes wrong —
   * duplicated seam words, mid-sentence capitals, "Thank you." hallucinated out
   * of the closing silence, a pause punctuated as `. ,`. `src/shared/stitch.ts`
   * has the evidence and the rules.
   *
   * On by default because every rule is a measured artefact, and a setting
   * because this is the one thing in the app that rewrites what a person said:
   * a user who disagrees with a repair must be able to switch it off without
   * waiting for a release. Off restores the historical `segments.join(' ')`.
   */
  repairSeams: z.boolean().default(true),

  hotkeys: HotkeyBindingsSchema.default({
    ptt: 'fn',
    toggle: 'fn+space',
    retry: 'ctrl+cmd+v',
  }),

  /**
   * Days of transcript history to keep; 0 means keep forever. Default is 0:
   * History is the recovery surface, so rows stay until the user deletes
   * them. The field is kept so an older `config.json` still parses; the app
   * no longer sweeps transcripts by this value. Audio sidecars expire on
   * their own clock (`AUDIO_RETENTION_MS` in the history store).
   */
  historyRetentionDays: z.number().int().min(0).max(3650).default(0),

  /** Short start/stop cues, under ~80 ms. Dictation is
   *  eyes-free; this is the entire feedback channel. */
  audioCues: z.boolean().default(true),

  /**
   * Leftover. The HUD never draws live words; a saved `true` from an earlier
   * build is ignored. Kept so an older `config.json` still parses.
   */
  liveHudText: z.boolean().default(false),

  /**
   * At end of turn, drop an utterance that is both short and measurably silent
   * without waiting on the server.
   *
   * A brushed hotkey otherwise opens a socket, ships room tone, and shows a
   * failure. Duration is a *precondition* for looking, not the gate — "yes",
   * "no", "OK" are legitimate and short. If any partial with text already
   * arrived, this never fires. Distinct from `NO_SPEECH_TIMEOUT_MS`, which
   * handles a long recording with no speech.
   *
   * A setting because this discards audio the user produced, even if the
   * production was an accidental tap. Law 5. Default on.
   */
  silenceGate: z.boolean().default(true),

  /**
   * Mute system output while recording, restore when it ends.
   *
   * Muting is local, reversible, and leaves the user's media where it was —
   * the podcast keeps playing muted and they lose the seconds they talked
   * over, which is what they wanted. Pausing other apps' media was considered
   * and rejected: it reaches into another application's state.
   *
   * A setting because it is a system-wide side effect. Default on. Restoration
   * is crash-proof (helper teardown + startup repair) and must not clobber a
   * user who unmutes or changes volume during the recording.
   */
  muteWhileRecording: z.boolean().default(true),

  /**
   * Chromium echo cancellation, noise suppression, auto-gain — telephony, not
   * dictation.
   *
   * Off by default because the CLI captures raw and this app mutes output
   * while recording, so there is usually nothing to cancel. A setting because
   * it changes what the recogniser hears. Does nothing when capture is not
   * going through Chromium `getUserMedia` (a native adapter ignores it).
   */
  micProcessing: z.boolean().default(false),

  /**
   * Raise a quiet microphone towards normal speech level before it is sent to
   * the speech server, the way Chromium's auto-gain does for a browser
   * (`src/shared/mic-boost.ts`). Only the bytes on the wire change: the saved
   * recording, the level bars and the silence checks keep the raw signal.
   *
   * Native capture sends the raw built-in microphone, which in the analysed
   * takes sat 10–15 dB below an auto-gained stream, while grok.com's voice
   * gate is tuned for the browser's (docs/analysis-2026-11-27, F3). A setting
   * because it changes what the recogniser hears. Default on.
   */
  micBoost: z.boolean().default(true),

  /**
   * When the system default input is a Bluetooth headset, record from the
   * Mac's built-in microphone instead — unless the lid is closed or there is
   * no built-in microphone. The headset stays in high-quality playback mode.
   *
   * Native capture only; the Chromium fallback follows the system default.
   * Off restores "always use the system default input". Default on.
   */
  preferBuiltInMic: z.boolean().default(true),

  launchAtLogin: z.boolean().default(false),

  /**
   * Keep the Grok CLI login alive by running `grok models` in the background
   * when the token is near expiry, instead of failing the dictation and telling
   * the user to run `grok` themselves.
   *
   * **This is not the refresh path §5.6 forbids** — the CLI does the refresh,
   * the rotation and the locked write, exactly as it does when a human runs it.
   * `src/main/auth/renew.ts` documents the measured behaviour, including the one
   * surprising case (a refresh the *server* rejects makes the CLI clear
   * `auth.json`; a network failure leaves it alone).
   *
   * A setting because it spawns a process and talks to the network on the user's
   * behalf, and somebody will reasonably want neither. Off means the previous
   * behaviour: an expired token is an error that says to run `grok`.
   */
  autoRenewLogin: z.boolean().default(true),

  /**
   * How text is put into other applications.
   *
   *   auto  — the helper chooses per insertion: paste for long text and for
   *           terminals, type for everything else. The default.
   *   paste — always publish the transcript and press ⌘V. Fast everywhere ⌘V
   *           works, and replaces what is on the clipboard every time.
   *   type  — never touch the clipboard. Synthetic key events, which is what
   *           every dictation did before 2026-09-06.
   *
   * **A setting because pasting replaces what the user had on their clipboard**,
   * which is the app discarding something the user produced — the same category
   * as `repairSeams` and `silenceGate`, and the same rule: if the app throws
   * away or rewrites something of the user's, there is a switch. It is also the
   * escape hatch if the paste route turns out to trip macOS 26's Terminal
   * paste-protection dialog, which is measured nowhere as of this writing
   * (report §9.5 Q2).
   *
   * `auto` rather than `type` as the default because the numbers are lopsided:
   * a 2,000-character dictation takes 1,785 ms to type and ~20 ms to paste, and
   * 86 % of this user's dictations go into a terminal, where typing is defeated
   * outright by xterm.js cancelling the synthetic keydown.
   */
  insertMethod: z.enum(['auto', 'paste', 'type']).default('auto'),

  /**
   * Emit `{"type":"finalize"}` instead of `{"type":"audio.done"}` at end of turn.
   *
   * **Defaults to false on the evidence of spike 2** (docs/spike-results.md).
   *  expected `finalize` to be faster because it is documented
   * specifically for push-to-talk; measured, the two are indistinguishable
   * (318-344 ms end-of-audio → `speech_final`, across `endpointing` 50 and 400).
   * `audio.done` additionally produces `transcript.done` — the only source of
   * the `duration` telemetry §11.1.6 wants — and lets the server close the
   * socket, whereas `finalize` leaves it open with no terminal frame.
   *
   * Kept as a setting rather than deleted because `finalize` is the right
   * choice if the app ever holds one socket across several utterances.
   */
  useFinalize: z.boolean().default(false),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export const DEFAULT_CONFIG: AppConfig = AppConfigSchema.parse({});

/**
 * Parse a config value that came from disk. Never throws and never returns
 * `undefined`: unknown or invalid fields fall back to their default, and the
 * rejected fields are reported so the caller can warn instead of silently
 * changing the user's settings.
 */
export function parseConfig(raw: unknown): { config: AppConfig; issues: string[] } {
  const source =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? migrateSttFields(raw as Record<string, unknown>)
      : raw;

  const parsed = AppConfigSchema.safeParse(source);
  if (parsed.success) return { config: parsed.data, issues: [] };

  const issues = parsed.error.issues.map(
    (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
  );

  // Retry field-by-field so one bad value does not discard the whole file.
  const record =
    source !== null && typeof source === 'object' && !Array.isArray(source)
      ? (source as Record<string, unknown>)
      : {};
  const salvaged: Record<string, unknown> = {};
  for (const key of Object.keys(AppConfigSchema.shape)) {
    if (!(key in record)) continue;
    const fieldSchema = AppConfigSchema.shape[key as keyof typeof AppConfigSchema.shape];
    const fieldResult = fieldSchema.safeParse(record[key]);
    if (fieldResult.success) salvaged[key] = fieldResult.data;
  }
  return { config: AppConfigSchema.parse(salvaged), issues };
}

/**
 * Lift a config written before transport and model were separate fields.
 *
 * `grok-stt-2-fast` was a picker value that meant "talk to grok.com". It is
 * now `sttTransport: 'grok-com'`. `grok-stt` meant "omit model and follow the
 * API default"; that is now an explicit pin of Transcribe 2.0.
 *
 * Unknown `sttModel` strings are left alone — rewriting them to the default
 * is how a hand-edited new slug became unselectable.
 */
function migrateSttFields(source: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...source };
  const model = next.sttModel;
  if (next.sttTransport === undefined) {
    next.sttTransport = model === GROK_COM_STT_MODEL ? 'grok-com' : 'api';
  }
  if (typeof model === 'string' && LEGACY_STT_MODELS.has(model)) {
    next.sttModel = DEFAULT_STT_MODEL;
  }
  return next;
}

/**
 * Resolve the value to put in the `language` query parameter, or `null` to omit
 * it entirely.
 *
 * **This is not what  planned, and spike 1/3 are why**
 * (docs/spike-results.md). The server performs real acoustic language detection
 * and reports it in every `transcript.partial` as a `language` field — a field
 * the Grok CLI's `serde` struct silently discards (`stt/types.rs`). English
 * audio sent with `language=de` came back `"language":"en"` with a correctly
 * formatted English transcript, so the parameter did not steer recognition or
 * formatting in any test we could construct.
 *
 * Consequences:
 *   - `auto` **omits** the parameter. Sending a wrong code is at best inert and
 *     at worst a silent trap.
 *   - `de`/`en` still send the code, because it costs nothing and it is the
 *     honest expression of the user's intent — but see the note in
 *     docs/spike-results.md: it is **not** a reliable override. Phase 4's tray
 *     "force DE/EN" escape hatch (§5.9) cannot be implemented this way.
 *   - The former Layer 1 "sticky detection" and Layer 2 "replay" designs are
 *     unnecessary. Read the field.
 *
 * `localeSubtag` is retained only as the last resort for an explicit mode, in
 * the spirit of `language.rs:176-186`; it is unused on the `auto` path.
 */
export function resolveWireLanguage(
  mode: LanguageMode,
  detected: string | undefined,
  localeSubtag: string | undefined,
): string | null {
  if (mode === 'auto') return null;
  if (isCatalogLanguage(mode)) return mode;
  if (detected !== undefined && isCatalogLanguage(detected)) return detected;
  if (localeSubtag !== undefined && isCatalogLanguage(localeSubtag)) return localeSubtag;
  return STT_LANGUAGE_DEFAULT;
}

export function isCatalogLanguage(code: string): boolean {
  return (STT_LANGUAGE_CATALOG as readonly string[]).includes(code);
}

/**
 * Value for the `model` query parameter. Always a concrete slug — omitting
 * it used to track an invisible server default, which is how Transcribe 2.0
 * shipped without a name in this app.
 */
export function resolveWireSttModel(model: string | null | undefined): string {
  if (model === null || model === undefined || model.length === 0 || model === 'grok-stt') {
    return DEFAULT_STT_MODEL;
  }
  if (model === GROK_COM_STT_MODEL) return GROK_COM_STT_MODEL;
  return model;
}

/**
 * Wire model for a hold, from the split transport + catalog settings.
 *
 * grok.com always sends Fast. The API path sends the pinned slug, and
 * refuses to send Fast at `api.x.ai` (that 404s).
 */
export function resolveTurnSttModel(config: {
  readonly sttTransport: SttTransport;
  readonly sttModel: string;
}): string {
  if (config.sttTransport === 'grok-com') return GROK_COM_STT_MODEL;
  if (config.sttModel === GROK_COM_STT_MODEL) return DEFAULT_STT_MODEL;
  return resolveWireSttModel(config.sttModel);
}
