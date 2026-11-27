/**
 * The session state machine — see `contracts/state-machine.md` for the contract
 * this implements, including the resolution of
 *
 * A reducer: `(snapshot, event) → { snapshot, effects }`. All non-determinism
 * (clock, id generation) is injected via `MachineEnv`, so the whole thing is
 * deterministic under test. Side effects are *returned as data* and interpreted
 * by the composition root, which is what lets Phase 1 prove the entire
 * round-trip without Electron, a microphone or a socket.
 */

import type { AudioCue, FrontmostApp, InsertOutcome } from '@contracts/ports.js';
import {
  secureInputHoldersEqual,
  type InsertRoute,
  type SecureInputHolder,
} from '@contracts/helper-protocol.js';
import type {
  CaptureDeviceTransport,
  HistoryEntry,
  HudView,
  NotInsertedReason,
  SessionMode,
  SessionState,
} from '@contracts/events.js';
import type { AppError } from '@shared/result.js';
import type { LogLevel } from '@shared/logger.js';
import { stitchSegments } from '@shared/stitch.js';
import { ESCAPE_CONFIRM_MS, SILENT_PEAK } from '@shared/constants.js';

/* ------------------------------------------------------------------ *
 * Events in
 * ------------------------------------------------------------------ */

export type SessionEvent =
  | { type: 'PTT_DOWN'; ts: number }
  | { type: 'PTT_UP'; ts: number }
  | { type: 'TOGGLE'; ts: number }
  | { type: 'RETRY_INSERT' }
  /**
   * Insert arbitrary text — an older history row. Same shape as `RETRY_INSERT`
   * but the text comes from the caller rather than from `lastTranscript`. Added
   * in Phase 5; see `contracts/events.ts`.
   */
  | { type: 'INSERT_TEXT'; text: string }
  | { type: 'CANCEL' }
  /**
   * Escape, from the global shortcut. A single press cancels like `CANCEL`,
   * except in a hands-free recording, where it arms and a second press within
   * `ESCAPE_CONFIRM_MS` cancels. `CANCEL` stays immediate: it is the pill's ✕
   * and the tray, which nobody presses by accident.
   */
  | { type: 'ESCAPE' }
  /**
   * `holder` is nullish on the wire and here: absent or `null` means
   * "unknown", which covers both `enabled: false` and a holder the helper
   * could not name. Added 2026-10-15; see `SecureInputHolder`.
   */
  | { type: 'SECURE_INPUT'; enabled: boolean; holder?: SecureInputHolder | null }
  | { type: 'FRONTMOST'; sessionId: string; app: FrontmostApp }
  | { type: 'TRANSCRIPT_INTERIM'; sessionId: string; text: string }
  | { type: 'TRANSCRIPT_FINAL'; sessionId: string; text: string }
  | { type: 'TURN_ENDED'; sessionId: string; durationSec: number | null }
  | { type: 'SESSION_ERROR'; sessionId: string | null; error: AppError }
  | { type: 'INSERT_RESULT'; sessionId: string; outcome: InsertOutcome }
  | { type: 'INSERT_TIMEOUT'; sessionId: string }
  | { type: 'RECORDING_CAP_REACHED'; sessionId: string }
  | { type: 'LEVEL'; sessionId: string; level: number }
  /**
   * The capture device actually opened for this turn, as `onStarted` reported
   * it; `null` when the adapter could not say (the Chromium fallback). Only the
   * transport — no name, no UID (`CaptureDeviceInfo`). Added 2026-11-27 so
   * `noSpeechCopy` blames a Bluetooth headset only when one was recording.
   */
  | { type: 'CAPTURE_DEVICE'; sessionId: string; transport: CaptureDeviceTransport | null }
  | { type: 'TICK'; now: number }
  /**
   * The orchestrator dropped a short silent tap after drain, without waiting
   * on the server. `processing` → `idle`, HUD hidden, not an error.
   * Added 2026-08-22. The decision is *not* made here — the reducer has no
   * PCM — only interpreted.
   */
  | { type: 'SILENCE_GATED'; sessionId: string };

/**
 * Everything except `SECURE_INPUT`, which `reduce` handles up front for every
 * state (contract §8). The sub-reducers take this narrower type so TypeScript
 * can prove their switches are exhaustive.
 */
type PostSecureEvent = Exclude<SessionEvent, { type: 'SECURE_INPUT' } | { type: 'ESCAPE' }>;

/* ------------------------------------------------------------------ *
 * Effects out
 * ------------------------------------------------------------------ */

/**
 * A history row without the fields the reducer cannot know: `id` and `at` are
 * non-deterministic, and `language` is whatever the STT layer actually put on
 * the wire. The
 * composition root fills all three in.
 */
export type HistoryDraft = Omit<HistoryEntry, 'id' | 'at' | 'language'>;

export type Effect =
  | { type: 'start_capture'; sessionId: string }
  | { type: 'stop_capture'; sessionId: string }
  | { type: 'cancel_capture'; sessionId: string }
  | { type: 'start_stt'; sessionId: string }
  | { type: 'finish_stt'; sessionId: string }
  | { type: 'abort_stt'; sessionId: string }
  | { type: 'request_frontmost'; sessionId: string }
  /**
   * `route` is the user's `insertMethod`, read at the moment the insert is
   * dispatched rather than snapshotted at the start of the turn — unlike
   * `repairSeams`, which has to be stable across a dictation because it decides
   * how that dictation is assembled. Nothing about the route affects text
   * already in flight, and `INSERT_TEXT` re-inserts an old transcript with no
   * turn behind it at all, so "whatever the setting says now" is both simpler
   * and the honest reading.
   */
  | {
      type: 'insert';
      sessionId: string;
      text: string;
      targetBundleId: string | null;
      route: InsertRoute;
    }
  | { type: 'hud'; view: HudView }
  /** `holder` is omitted outside the blocked/inserting-while-blocked paths,
   *  where it is `ctx.secureInputHolder`. */
  | { type: 'tray'; state: SessionState; secureInput: boolean; holder?: SecureInputHolder | null }
  | { type: 'cue'; cue: AudioCue }
  | { type: 'history_append'; entry: HistoryDraft }
  /**
   * Snapshot the utterance PCM before `cancel_capture` frees it. The
   * orchestrator writes the wav (if any) and attaches `audioRelPath` on the
   * following `history_append`. Always emit this *before* `cancel_capture`.
   */
  | { type: 'archive_audio'; sessionId: string }
  | { type: 'log'; level: LogLevel; message: string; fields?: Record<string, unknown> }
  /**
   * Mute system output. Capture has already been asked to start; the
   * orchestrator delays the helper command until the start cue has played.
   * Added 2026-08-22.
   */
  | { type: 'mute_output' }
  /**
   * Restore system output. Issued on every path that leaves recording, and
   * is idempotent in the helper. Added 2026-08-22.
   */
  | { type: 'unmute_output' };

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

export interface SessionContext {
  readonly sessionId: string | null;
  readonly mode: SessionMode;
  readonly targetBundleId: string | null;
  readonly targetName: string | null;
  /** `speech_final` segments this turn. The ONLY text that may be inserted. */
  readonly committed: readonly string[];
  /** Live preview. Never inserted. */
  readonly interim: string;
  readonly level: number;
  /**
   * The loudest `LEVEL` of this turn. Kept because it is the only evidence that
   * separates "the microphone is dead" from "nobody spoke" once the turn ends
   * with no words — see `noSpeechCopy`.
   */
  readonly peakLevel: number;
  /** The `CAPTURE_DEVICE` transport of this turn, for `noSpeechCopy`. */
  readonly inputTransport: CaptureDeviceTransport | null;
  readonly lastTranscript: string | null;
  /**
   * A press that arrived while busy (§5), and the mode it asks for. `'hold'`
   * from a `ptt_down`; a `toggle` while it is queued upgrades it to `'toggle'`,
   * so Fn+Space pressed during processing or inserting still starts hands-free
   * (docs/analysis-2026-11-27/04-bugs.md B5). `null` when nothing is queued.
   */
  readonly pendingStart: SessionMode | null;
  readonly secureInput: boolean;
  /**
   * Who macOS reports is holding Secure Input, while `secureInput` is true.
   * `null` when unknown, or once it clears. Added 2026-10-15 so the tray/HUD
   * can name the app instead of just saying something is blocking the hotkey.
   */
  readonly secureInputHolder: SecureInputHolder | null;
  readonly startedAt: number | null;
  readonly elapsedMs: number;
  readonly durationSec: number | null;
  /** Text handed to the helper, held until `insert_result` comes back. */
  readonly inserting: string | null;
  /**
   * Whether `committedText` repairs the joins between `speech_final` segments
   * (`src/shared/stitch.ts`).
   *
   * Snapshotted per turn from the config rather than read at join time, so
   * toggling the setting mid-dictation cannot change how the dictation already
   * in flight is assembled.
   */
  readonly repairSeams: boolean;
  /**
   * When the last `recording` frame was emitted, for coalescing (see
   * `recordingFrame`). Part of the context rather than of the interpreter
   * because the reducer is where the decision belongs and the reducer is pure.
   */
  readonly hudFrameAt: number;
  /**
   * Snapshotted per turn from config, like `repairSeams`. Off blanks
   * `HudView.interim` so the pill stays wordless; `ctx.interim` itself is
   * kept for salvage and the silence gate.
   */
  readonly liveHudText: boolean;
  readonly silenceGate: boolean;
  readonly muteWhileRecording: boolean;
  /**
   * This turn was cut off by Secure Input, which has since cleared while the
   * turn was still finishing. It waits in `processing` and ends into History
   * and ⌃⌘V — never typed, nothing on screen. See `finishCutOffTurn`.
   */
  readonly cutOffBySecureInput: boolean;
  /**
   * When the first Escape of a hands-free take was pressed, while the second
   * one that would cancel is still awaited; `null` otherwise. See `reduceEscape`.
   */
  readonly escapeAt: number | null;
}

export interface Snapshot {
  readonly state: SessionState;
  readonly ctx: SessionContext;
}

export interface MachineEnv {
  newSessionId(): string;
  now(): number;
  /**
   * Floor on a hold-mode press, milliseconds. A release faster than this is
   * an accidental tap: cancel from recording, never processing. Optional so
   * a test may omit it and get 0 — `PTT_DOWN`/`PTT_UP` in the same breath
   * still reach processing.
   */
  minPttHoldMs?: () => number;
  /**
   * The `repairSeams` setting, read once per turn. Optional so that a test may
   * supply a two-field env and get the shipping behaviour.
   */
  repairSeams?: () => boolean;
  liveHudText?: () => boolean;
  silenceGate?: () => boolean;
  muteWhileRecording?: () => boolean;
  /** `AppConfig.insertMethod`, read when an insert is dispatched. */
  insertMethod?: () => InsertRoute;
}

export interface Step {
  readonly snapshot: Snapshot;
  readonly effects: readonly Effect[];
}

export const INITIAL_CONTEXT: SessionContext = {
  sessionId: null,
  mode: 'hold',
  targetBundleId: null,
  targetName: null,
  committed: [],
  interim: '',
  level: 0,
  peakLevel: 0,
  inputTransport: null,
  lastTranscript: null,
  pendingStart: null,
  secureInput: false,
  secureInputHolder: null,
  startedAt: null,
  elapsedMs: 0,
  durationSec: null,
  inserting: null,
  repairSeams: true,
  hudFrameAt: 0,
  liveHudText: false,
  silenceGate: true,
  muteWhileRecording: true,
  cutOffBySecureInput: false,
  escapeAt: null,
};

export const INITIAL_SNAPSHOT: Snapshot = { state: 'idle', ctx: INITIAL_CONTEXT };

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Committed segments joined into the text that will actually be inserted.
 *
 * The join is not a `' '` — one hold routinely produces several `speech_final`
 * segments (4.9 on average across 67 measured dictations), each re-transcribed
 * with no knowledge of the one before it, and the joins are where the text goes
 * wrong. `src/shared/stitch.ts` documents the artefacts and what is done
 * about them.
 */
export function committedText(ctx: SessionContext): string {
  return stitchSegments(ctx.committed, ctx.repairSeams);
}

/**
 * Everything this turn produced when it is about to be thrown away — including
 * the tail that was still only interim.
 *
 * **The 2026-08-09 incident, BUG-3.** `committed` holds `speech_final` segments,
 * and the server only emits one when it hears an endpoint. Speak continuously
 * for a minute with no pause long enough to trigger endpointing and `committed`
 * is *empty* the whole time, while a minute of text streams past as interim. If
 * the connection then drops — or the liveness watchdog fires — salvaging
 * `committedText` alone salvaged nothing: not history, not `lastTranscript`,
 * nothing for ⌃⌘V. The entire minute vanished with no trace, which is exactly
 * the failure §9.7 forbids.
 *
 * Interim text is imperfect: the server revises it, and the last words of it
 * are the least settled. It is still strictly better than nothing, so it is
 * kept and **labelled** — `unconfirmedTail` reaches both the HUD copy and the
 * history row, so the user always knows which half they are reading.
 *
 * It is joined through `stitchSegments` like any other segment, because the
 * seam between the last `speech_final` and the interim that followed it is the
 * same kind of seam with the same artefacts (`src/shared/stitch.ts`).
 *
 * **This never makes text insertable.** Every caller is a path that
 * deliberately does not type — a failed turn, or Secure Input — and
 * `contracts/state-machine.md` §9.1 (interim text is never inserted) is
 * unaffected: `beginInsert` still reads `committed` and only `committed`.
 */
function salvage(ctx: SessionContext): { text: string; unconfirmedTail: boolean } {
  const interim = ctx.interim.trim();
  if (interim.length === 0) return { text: committedText(ctx), unconfirmedTail: false };
  return {
    text: stitchSegments([...ctx.committed, interim], ctx.repairSeams),
    unconfirmedTail: true,
  };
}

/** Archive (if this turn still has a session) then append. Order is load-bearing. */
function appendHistory(ctx: SessionContext, entry: HistoryDraft): Effect[] {
  const effects: Effect[] = [];
  if (ctx.sessionId !== null) {
    effects.push({ type: 'archive_audio', sessionId: ctx.sessionId });
  }
  effects.push({ type: 'history_append', entry });
  return effects;
}

function cancelToIdle(ctx: SessionContext): Step {
  const sessionId = ctx.sessionId ?? '';
  const { text, unconfirmedTail } = salvage(ctx);
  return step(
    'idle',
    {
      ...ctx,
      sessionId: null,
      committed: [],
      interim: '',
      pendingStart: null,
      level: 0,
      lastTranscript: text.length > 0 ? text : ctx.lastTranscript,
    },
    [
      ...appendHistory(ctx, {
        text,
        durationSec: ctx.durationSec,
        frontmostBundleId: ctx.targetBundleId,
        frontmostName: ctx.targetName,
        tier: 'none',
        inserted: false,
        unconfirmedTail,
        cancelled: true,
      }),
      { type: 'cancel_capture', sessionId },
      { type: 'abort_stt', sessionId },
      ...unmuteEffect(ctx),
      { type: 'hud', view: { kind: 'hidden' } },
      { type: 'tray', state: 'idle', secureInput: ctx.secureInput },
    ],
  );
}

function recordingView(ctx: SessionContext): HudView {
  return {
    kind: 'recording',
    elapsedMs: ctx.elapsedMs,
    level: ctx.level,
    // The pill is wordless. `ctx.interim` is kept for salvage and the
    // silence gate; it must not reach the overlay.
    interim: '',
    mode: ctx.mode,
    ...(ctx.escapeAt === null ? {} : { cancelArmed: true as const }),
  };
}

function processingView(): HudView {
  return { kind: 'processing', interim: '' };
}

/**
 * The `tray` effect for the blocked regime, with `holder` omitted — not sent as
 * an explicit `null` — whenever it is not known, so a strict equality check
 * against the bare effect still matches.
 */
function trayBlockedEffect(state: SessionState, holder: SecureInputHolder | null): Effect {
  return holder === null
    ? { type: 'tray', state, secureInput: true }
    : { type: 'tray', state, secureInput: true, holder };
}

function muteEffect(ctx: SessionContext): Effect[] {
  return ctx.muteWhileRecording ? [{ type: 'mute_output' }] : [];
}

function unmuteEffect(ctx: SessionContext): Effect[] {
  return ctx.muteWhileRecording ? [{ type: 'unmute_output' }] : [];
}

/**
 * The floor between two level/tick HUD frames.
 *
 * **Why there is a floor at all** (2026-08-09 incident, BUG-7): `LEVEL` and
 * `TICK` each emitted a frame, at 10 Hz apiece — one per 100 ms audio chunk and
 * one per HUD tick — interleaved into roughly **twenty IPC round trips a
 * second**, every one of them allocating a fresh view object, for as long as
 * the user held the key.
 *
 * 90 ms collapses each interleaved pair into one frame, halving that to ~11 Hz,
 * and it is deliberately just under the 100 ms cadence of both sources so that
 * neither is ever throttled against *itself* — every level packet still reaches
 * the HUD, at worst one half-period late, because the suppressed event still
 * updates the context and the next frame carries its value. Nothing is dropped;
 * only the duplicate frame is.
 *
 * The number is chosen rather than measured. What backs it is the cadence of
 * the two sources (`CHUNK_DURATION_MS` and the orchestrator's tick, both 100 ms)
 * and the fact that the recording capsule renders neither the elapsed time nor
 * the interim — it is ten bars driven by `level`, animated at 60 fps in the
 * renderer from its own interpolator, so the frame rate here sets how often the
 * *target* moves, not how smooth it looks.
 *
 * `TRANSCRIPT_INTERIM` frames are deliberately not coalesced: partials arrive
 * about twice a second and are not part of the churn.
 */
const HUD_FRAME_MIN_MS = 90;

/**
 * A `recording` HUD frame, unless one has just gone out.
 *
 * The suppressed event still updates the context, so the next frame carries its
 * value — the coalescing loses a frame, never a measurement.
 */
function recordingFrame(next: SessionContext, now: number): Step {
  if (now - next.hudFrameAt < HUD_FRAME_MIN_MS) return step('recording', next, []);
  const framed = { ...next, hudFrameAt: now };
  return step('recording', framed, [{ type: 'hud', view: recordingView(framed) }]);
}

function step(state: SessionState, ctx: SessionContext, effects: Effect[]): Step {
  return { snapshot: { state, ctx }, effects };
}

function ignored(snapshot: Snapshot, reason: string, event: PostSecureEvent): Step {
  return {
    snapshot,
    effects: [
      {
        type: 'log',
        level: 'debug',
        message: `ignored ${event.type}: ${reason}`,
        fields: { state: snapshot.state },
      },
    ],
  };
}

/**
 * Events carrying a `sessionId` are only meaningful for the current session.
 *  / `pipeline.rs:50-63`: a superseded session's trailing final
 * must never land on the new target.
 */
function isStale(ctx: SessionContext, event: SessionEvent): boolean {
  if (!('sessionId' in event) || event.sessionId === null) return false;
  return event.sessionId !== ctx.sessionId;
}

/** Begin a new turn. Shared by `idle` starts and the `pendingStart` drain (§5). */
function startSession(ctx: SessionContext, mode: SessionMode, env: MachineEnv): Step {
  const sessionId = env.newSessionId();
  const startedAt = env.now();
  const next: SessionContext = {
    ...ctx,
    sessionId,
    mode,
    targetBundleId: null,
    targetName: null,
    committed: [],
    interim: '',
    level: 0,
    // Per turn, not per app: last turn's loud microphone says nothing about
    // whether this one's is muted.
    peakLevel: 0,
    inputTransport: null,
    pendingStart: null,
    startedAt,
    elapsedMs: 0,
    durationSec: null,
    inserting: null,
    repairSeams: env.repairSeams?.() ?? true,
    liveHudText: env.liveHudText?.() ?? false,
    silenceGate: env.silenceGate?.() ?? true,
    muteWhileRecording: env.muteWhileRecording?.() ?? true,
    cutOffBySecureInput: false,
    escapeAt: null,
    // The frame below counts: the first `LEVEL` of a turn arrives ~100 ms later
    // and has nothing to add to it.
    hudFrameAt: startedAt,
  };
  return step('recording', next, [
    // The frontmost app is captured *now*, at press time, and verified before
    // insertion — focus can move during the processing window (§11.1.10).
    { type: 'request_frontmost', sessionId },
    // Mic and socket open concurrently; PCM captured during the handshake is
    // buffered rather than dropped (`pipeline.rs:218-220`, ).
    { type: 'start_capture', sessionId },
    { type: 'start_stt', sessionId },
    { type: 'hud', view: recordingView(next) },
    { type: 'tray', state: 'recording', secureInput: next.secureInput },
    { type: 'cue', cue: 'start' },
    // The orchestrator holds the start cue until the device is actually open
    // (`onStarted`). Playing it at press trained people to talk into a closed
    // microphone. Mute is scheduled from that same moment so a device-level
    // mute cannot swallow the only eyes-free confirmation that the mic opened.
    ...muteEffect(next),
  ]);
}

/**
 * Enter `blocked`, finalising any in-flight capture so the text is not lost (§8).
 *
 * **Nothing goes on screen.** Secure Input turns on whenever focus lands in a
 * password field, which for a menu-bar app is usually nothing to do with
 * dictating, and a message there covered whatever the user was looking at. The
 * menu bar carries it instead: the tray icon turns and its status row names the
 * holder (`tray/menu.ts`). A turn that was cut off ends with the recording pill
 * hidden and the error cue, and its words go to History like any other
 * untyped take. The warn line is still logged, because a dead hotkey is exactly
 * what someone reading the log afterwards needs explained.
 */
function enterBlocked(snapshot: Snapshot, holder: SecureInputHolder | null): Step {
  const { state, ctx } = snapshot;
  const effects: Effect[] = [];
  if (state === 'recording' && ctx.sessionId !== null) {
    effects.push({ type: 'stop_capture', sessionId: ctx.sessionId });
    effects.push(...unmuteEffect(ctx));
    effects.push({ type: 'finish_stt', sessionId: ctx.sessionId });
  }
  // A turn in flight is being taken away mid-sentence: take its pill down and
  // say so by ear. The menu bar explains why.
  // A cut-off turn still finishing was taken away once already.
  const interrupted = state === 'recording' || (state === 'processing' && !ctx.cutOffBySecureInput);
  if (interrupted) {
    effects.push({ type: 'hud', view: { kind: 'hidden' } });
    effects.push({ type: 'cue', cue: 'error' });
  }
  effects.push(trayBlockedEffect('blocked', holder));
  effects.push({
    type: 'log',
    level: 'warn',
    message: secureInputBlockedLogMessage(holder),
    fields: { previousState: state, holderName: holder?.name ?? null },
  });
  // An insert already dispatched to the helper cannot be recalled; stay in
  // `inserting` and let the result land, which routes to `blocked` below.
  const nextState: SessionState = state === 'inserting' ? 'inserting' : 'blocked';
  return step(
    nextState,
    {
      ...ctx,
      secureInput: true,
      pendingStart: null,
      secureInputHolder: holder,
    },
    effects,
  );
}

/**
 * The holder changed while Secure Input stayed on — one password field losing
 * focus to another without ever clearing in between. Updates the context and
 * the menu bar's status row.
 */
function updateBlockedHolder(snapshot: Snapshot, holder: SecureInputHolder | null): Step {
  const { state, ctx } = snapshot;
  const effects: Effect[] = [];
  effects.push(trayBlockedEffect('blocked', holder));
  effects.push({
    type: 'log',
    level: 'warn',
    message: secureInputBlockedLogMessage(holder),
    fields: { holderChanged: true, holderName: holder?.name ?? null },
  });
  return step(state, { ...ctx, secureInputHolder: holder }, effects);
}

/** The existing Secure Input warn line, naming the holder when known. */
function secureInputBlockedLogMessage(holder: SecureInputHolder | null): string {
  const base = 'Secure Input is active — the event tap is disabled system-wide';
  return holder?.name ? `${base} (held by ${holder.name})` : base;
}

/**
 * Why the HUD should say a transcript was not inserted.
 *
 * `reasonWhenFailed` is what the *caller* knows (the helper never answered, we
 * were blocked); the helper's own `reason` is what actually happened at the
 * other end and wins when it is present. Before Phase 5 there was no such
 * field, so a focus change during the processing window was reported as
 * "neither insertion method was accepted by that app", which is both wrong
 * and unactionable.
 */
function notInsertedReason(outcome: InsertOutcome, fallback: NotInsertedReason): NotInsertedReason {
  const reason = outcome.reason ?? null;
  if (reason === null) return fallback;
  switch (reason) {
    case 'target_changed':
      return 'target_changed';
    case 'verification_failed':
      // Its own reason, not the generic one: the ladder *did* run and the
      // keystrokes *were* posted — they simply did not arrive. That is a
      // different sentence and a different instruction to the user.
      return 'verification_failed';
    case 'empty_text':
    case 'no_tier':
      // Both mean "the ladder had nothing it could do", which is what
      // `insert_failed`'s HUD copy already says.
      return 'insert_failed';
  }
}

/**
 * What the pill shows when an insert completes — three outcomes, not two.
 *
 * Until the 2026-08-09 incident this was `outcome.ok ? inserted : not_inserted`,
 * and `ok` meant "the helper posted the keystrokes". `CGEventKeyboardSetUnicodeString`
 * has no return channel, so a target that ignores synthetic input (the incident
 * was an Electron terminal, 38 events in 245 ms, every one dropped) produced a
 * green check and a `inserted: true` history row for 60.3 seconds of speech the
 * user never saw again.
 *
 *   ok && verified === true   — confirmed. The bare green check.
 *   ok && verified !== true   — typed, unconfirmed. Same green check on the
 *                               HUD; history still records `verified: null`.
 *                               A paragraph overlay over the document was not
 *                               wanted — recovery is History and ⌃⌘V.
 *   !ok                       — a real failure. Wordless red capsule; same
 *                               recovery. Helper reason is in history.
 */
function insertView(
  outcome: InsertOutcome,
  text: string,
  reasonWhenFailed: NotInsertedReason,
): HudView {
  if (!outcome.ok) {
    return { kind: 'not_inserted', text, reason: reasonWhenFailed, detail: outcome.error };
  }
  return { kind: 'inserted', text, tier: outcome.tier, verified: outcome.verified ?? null };
}

/**
 * Complete an insert: HUD, history, `lastTranscript`, then drain `pendingStart`.
 *
 * Three outcomes since the 2026-08-09 incident, not two — see `insertView`.
 * `outcome.ok` alone used to pick between a green check and a failure pill, and
 * "ok" from the Unicode tier means "posted", which is not the same claim.
 */
function finishInsert(
  snapshot: Snapshot,
  outcome: InsertOutcome,
  env: MachineEnv,
  fallbackReason: NotInsertedReason = 'insert_failed',
): Step {
  const { ctx } = snapshot;
  const reasonWhenFailed = notInsertedReason(outcome, fallbackReason);
  // The segments win over `ctx.inserting` whenever there are any. In the
  // ordinary case the two are the same string — `beginInsert` derives one from
  // the other — but a `speech_final` that arrives *after* the insert was
  // dispatched appends to `committed` only (see `reduceInserting`), and the
  // pill, the history row and ⌃⌘V should all carry the whole transcript rather
  // than the prefix that happened to be typed. An ad-hoc insert (⌃⌘V, a history
  // row) has no segments at all and falls back to the text it was handed.
  //
  // `salvage` rather than `committedText`: interim text that no final covered
  // when the turn ended is kept for the same surfaces and labelled, though it
  // was not typed — see `beginInsert`.
  const { text, unconfirmedTail } =
    ctx.committed.length > 0 ? salvage(ctx) : { text: ctx.inserting ?? '', unconfirmedTail: false };
  const effects: Effect[] = [];

  // History gets one row per *dictation*, not per insertion attempt. A
  // `Ctrl+Cmd+V` retry has no `committed` segments of its own (they were
  // cleared when the original insert completed), and appending a second row
  // for the same text would clutter the search surface that
  // relies on. The retry's outcome is still visible immediately in the HUD.
  if (ctx.committed.length > 0) {
    // Where the text actually went, which since Phase 5 is not where the turn
    // started (see `beginInsert`). The helper reports the application its
    // ladder acted on; `ctx` holds the press-time app and is the fallback for
    // a helper that declined before resolving one, or never answered at all.
    const landedIn = outcome.frontmost ?? null;
    effects.push(
      ...appendHistory(ctx, {
        text,
        durationSec: ctx.durationSec,
        frontmostBundleId: landedIn?.bundleId ?? ctx.targetBundleId,
        frontmostName: landedIn?.name ?? ctx.targetName,
        tier: outcome.tier,
        inserted: outcome.ok,
        // `inserted` alone overstated the case: it has always meant "the
        // helper accepted the request", which for the Unicode tier means
        // "posted", not "landed". The row now carries both, so History stops
        // asserting something the app was never in a position to know
        // (2026-08-09 incident, BUG-1).
        verified: outcome.verified ?? null,
        ...(unconfirmedTail ? { unconfirmedTail: true } : {}),
      }),
    );
  }

  const cleared: SessionContext = {
    ...ctx,
    lastTranscript: text.length > 0 ? text : ctx.lastTranscript,
    committed: [],
    interim: '',
    inserting: null,
    sessionId: null,
  };

  // Secure Input arrived while the insert was in flight → land in `blocked`.
  if (ctx.secureInput) {
    effects.push({ type: 'hud', view: insertView(outcome, text, reasonWhenFailed) });
    effects.push(trayBlockedEffect('blocked', ctx.secureInputHolder));
    return step('blocked', { ...cleared, pendingStart: null }, effects);
  }

  if (cleared.pendingStart !== null) {
    // Draining straight into a new recording: the transient "inserted" HUD
    // would be replaced within a frame, so it is skipped deliberately.
    const started = startSession({ ...cleared, pendingStart: null }, cleared.pendingStart, env);
    return { snapshot: started.snapshot, effects: [...effects, ...started.effects] };
  }

  effects.push({ type: 'hud', view: insertView(outcome, text, reasonWhenFailed) });
  effects.push({ type: 'tray', state: 'idle', secureInput: false });
  // The error cue stays tied to `!ok`, and an *unconfirmed* insert deliberately
  // does not get one. Verification is impossible for a whole class of ordinary
  // targets, so a cue there would fire on perfectly good dictations and train
  // the user to ignore the one sound that means something. The amber pill,
  // carrying the full transcript for twenty seconds, is the signal — see
  // `src/renderer/hud/presentation.ts`. Stated because it is a real trade: a
  // genuinely dropped insert makes no sound until the user looks.
  if (!outcome.ok) effects.push({ type: 'cue', cue: 'error' });
  return step('idle', cleared, effects);
}

/**
 * Insert text that is not the product of the turn we are in — `Ctrl+Cmd+V`, or
 * a history row.
 *
 * §6: these target wherever the user is pointing **now**, so `targetBundleId`
 * is deliberately `null` and the helper's frontmost check is disabled
 *. `committed` stays empty
 * so `finishInsert` appends no second history row for text that already has one.
 */
function adHocInsert(ctx: SessionContext, text: string, env: MachineEnv): Step {
  const insertId = env.newSessionId();
  return step(
    'inserting',
    { ...ctx, sessionId: insertId, inserting: text, targetBundleId: null, targetName: null },
    [
      {
        type: 'insert',
        sessionId: insertId,
        text,
        targetBundleId: null,
        route: env.insertMethod?.() ?? 'auto',
      },
      { type: 'tray', state: 'inserting', secureInput: ctx.secureInput },
    ],
  );
}

/**
 * End a turn that produced text: dispatch the insert.
 *
 * **The text goes wherever the user is pointing when the turn ends, not where
 * it started.** `targetBundleId` is `null`, which disables the helper's
 * frontmost check.
 *
 * This reverses , at the user's explicit direction after
 * Phase 5's HT-4: _"i want to start wherever i want and then paste it somewhere
 * i release or toggle"_. It is the natural reading of hands-free mode — begin
 * dictating, walk over to the window you actually want the text in, stop — and
 * it is the same rule ⌃⌘V has always followed (§6, : the human is
 * the failure detector).
 *
 * What it gives up is the guard §11.1.10 was written for: an accidental ⌘-Tab
 * during the ~300 ms processing window now types the transcript into whatever
 * arrived in front, instead of declining. The recovery is unchanged — the full
 * text is in the pill and in history, and ⌃⌘V re-inserts it — so the cost is a
 * stray paste to undo rather than lost words. Stated because it is a real
 * trade, not an oversight.
 *
 * `ctx.targetBundleId` still holds the app that was frontmost at press time,
 * and is still what a history row falls back to when no insertion is attempted
 * at all (Secure Input, a failed session). Where an insertion *is* attempted,
 * the helper reports the application it actually acted on and that wins.
 */
function beginInsert(ctx: SessionContext, extraFinal: string | null, env: MachineEnv): Step {
  const committed = extraFinal === null ? ctx.committed : [...ctx.committed, extraFinal];
  // **Interim text that no final covered is kept, not typed** (2026-11-27,
  // docs/analysis-2026-11-27/02-audio-truncation.md F5). When the server's
  // last `speech_final` is shorter than the preview — its VAD dropped the tail,
  // or the re-transcription differs — those words used to be cleared here and
  // appeared nowhere. They stay in `ctx.interim` until the insert completes,
  // and `finishInsert` puts them in the pill, the history row and ⌃⌘V labelled
  // `unconfirmedTail`, exactly as `salvage` does for a failed turn. §9.1 holds:
  // the insert below carries `committed` and nothing else.
  const next: SessionContext = {
    ...ctx,
    committed,
    interim: extraFinal === null ? ctx.interim : '',
  };
  const text = committedText(next);
  const effects: Effect[] = [
    {
      type: 'insert',
      sessionId: ctx.sessionId ?? '',
      text,
      targetBundleId: null,
      route: env.insertMethod?.() ?? 'auto',
    },
    { type: 'tray', state: 'inserting', secureInput: ctx.secureInput },
  ];
  const tailChars = next.interim.trim().length;
  if (tailChars > 0) {
    // A count, never the text.
    effects.push({
      type: 'log',
      level: 'warn',
      message:
        'interim text no final covered at the end of the turn — kept in history and on ⌃⌘V, but not typed',
      fields: { interim_chars_at_done: tailChars },
    });
  }
  return step('inserting', { ...next, inserting: text }, effects);
}

/**
 * A session died — the network dropped, the token expired, the server errored.
 *
 * **What already got transcribed is kept.** Until Phase 5 this cleared
 * `committed` and left `lastTranscript` alone, so a drop after a minute of
 * successful dictation threw all of it away and `Ctrl+Cmd+V` had nothing to
 * re-insert (docs/phase-3-report.md §5.2). Insertion is still never attempted —
 * the turn is incomplete and typing half a sentence into the user's editor is
 * worse than not typing it — but the text is shown in full, stored in history
 * (the recovery surface, ) and made available to ⌃⌘V.
 *
 * **Since the 2026-08-09 incident that includes the interim tail** — see
 * `salvage`, and note what it changes here: a turn that died before the server
 * confirmed anything used to fall through to the plain error pill, which was
 * right for a failure before any speech but wrong for a minute of continuous
 * dictation. The pill now appears whenever there are words of *any* kind, and
 * says which they are. The cost is that HT-5's three-character fragment gets a
 * pill instead of an error where it arrives as interim; it is labelled
 * unconfirmed and never typed, so it informs rather than misleads.
 *
 * With nothing at all — no segments, no preview — the behaviour is unchanged:
 * a plain error pill, which is right for a failure before any speech arrived.
 */
function toIdleWithError(ctx: SessionContext, error: AppError): Step {
  const effects: Effect[] = [];
  const { text: salvaged, unconfirmedTail } = salvage(ctx);
  effects.push(
    ...appendHistory(ctx, {
      text: salvaged,
      durationSec: ctx.durationSec,
      frontmostBundleId: ctx.targetBundleId,
      frontmostName: ctx.targetName,
      tier: 'none',
      inserted: false,
      unconfirmedTail,
      transcribeError: error.message,
    }),
  );
  if (ctx.sessionId !== null) {
    effects.push({ type: 'cancel_capture', sessionId: ctx.sessionId });
    effects.push({ type: 'abort_stt', sessionId: ctx.sessionId });
  }
  effects.push(...unmuteEffect(ctx));

  if (salvaged.length > 0) {
    effects.push({
      type: 'hud',
      view: {
        kind: 'not_inserted',
        text: salvaged,
        // Two reasons, because the user has to know whether the words in front
        // of them were confirmed by the server or scraped out of the live
        // preview a moment before the link died.
        reason: unconfirmedTail ? 'session_error_unconfirmed' : 'session_error',
        detail: error.hint === null ? error.message : `${error.message} ${error.hint}`,
      },
    });
  } else if (error.code === 'stt_no_speech') {
    // The watchdog's own copy has to hedge — it fires in the STT client, which
    // has never seen a microphone level. Here we have one, so the same turn
    // gets the same answer as `endTurn`'s (§19.4) rather than two different
    // explanations of one silence depending on which timer noticed it.
    const { message, hint } = noSpeechCopy(ctx.peakLevel, ctx.inputTransport);
    effects.push({ type: 'hud', view: { kind: 'error', message, hint } });
  } else {
    effects.push({
      type: 'hud',
      view: { kind: 'error', message: error.message, hint: error.hint },
    });
  }

  effects.push({ type: 'tray', state: 'idle', secureInput: ctx.secureInput });
  effects.push({ type: 'cue', cue: 'error' });
  return step(
    'idle',
    {
      ...ctx,
      sessionId: null,
      committed: [],
      interim: '',
      inserting: null,
      pendingStart: null,
      lastTranscript: salvaged.length > 0 ? salvaged : ctx.lastTranscript,
    },
    effects,
  );
}

/*
 * `SILENT_PEAK` (from `@shared/constants`): below this peak RMS, nothing
 * reached the microphone that could have been speech. A muted or permission-denied device reports exact digital silence
 * (0.0); an open microphone in a quiet room still reports room tone well above
 * this, even with Chromium's noise suppression on. −54 dBFS sits between them.
 *
 * So does a Bluetooth headset whose hands-free link never came up: macOS keeps
 * the input "running" and feeds it zeros (2026-11-12, AirPods Pro — see
 * `native/Sources/CaptureCore/InputRouting.swift`). That was the common case
 * behind this message, and the old hint sent the user to Privacy & Security.
 *
 * It is shared because the STT client's no-speech watchdog uses the same
 * threshold.
 */

/**
 * Why a turn produced no words — the one piece of this the user cannot work out
 * from the outside.
 *
 * `pipeline.rs:200-209` and the comment this replaces both stated that a denied
 * microphone grant is *indistinguishable* from not speaking, because macOS
 * returns silence rather than an error. That is true of the audio, but not of
 * this process: `LEVEL` events carry the RMS of every 100 ms of it, so the peak
 * over the turn separates the two cases exactly. The user asked for that
 * distinction by name — "then you can just search for the issue if the
 * microphone is dead or if I just didn't speak" (§19.4).
 *
 * **The Bluetooth advice depends on the device that recorded** (2026-11-27,
 * docs/analysis-2026-11-27/03-startup-usability.md §1). Since 0.6.0 records
 * from the built-in microphone even when a headset is the default input, the
 * old unconditional "reconnect it" sent the user to the one device the app had
 * deliberately not used. A Bluetooth transport keeps the headset advice; any
 * other known transport drops it; an unknown one keeps the hedge, because then
 * it could still be the headset.
 */
export function noSpeechCopy(
  peakLevel: number,
  transport: CaptureDeviceTransport | null = null,
): { message: string; hint: string } {
  if (peakLevel >= SILENT_PEAK) {
    return {
      message: 'No speech was detected.',
      hint: 'The microphone was picking up sound, but nothing recognisable was said.',
    };
  }
  const permission =
    'Grok Dictate has no Microphone permission in System Settings → Privacy & Security.';
  const message = 'The microphone sent no sound.';
  if (transport === 'bluetooth' || transport === 'bluetooth_le') {
    return {
      message,
      hint: `The Bluetooth headset did not switch to its microphone (reconnect it), it is muted, or ${permission}`,
    };
  }
  if (transport === null || transport === 'unknown') {
    return {
      message,
      hint: `It is muted, a Bluetooth headset did not switch to its microphone (reconnect it), or ${permission}`,
    };
  }
  return { message, hint: `It is muted, or ${permission}` };
}

/** The turn ended with nothing said, or with text but no more finals coming. */
function endTurn(ctx: SessionContext, durationSec: number | null, env: MachineEnv): Step {
  const withDuration: SessionContext = { ...ctx, durationSec };
  if (committedText(withDuration).length === 0) {
    const { message, hint } = noSpeechCopy(withDuration.peakLevel, withDuration.inputTransport);
    return step('idle', { ...withDuration, sessionId: null, interim: '', pendingStart: null }, [
      { type: 'hud', view: { kind: 'error', message, hint } },
      { type: 'tray', state: 'idle', secureInput: withDuration.secureInput },
      { type: 'cue', cue: 'error' },
    ]);
  }
  return beginInsert(withDuration, null, env);
}

/**
 * End a turn that Secure Input cut off, after Secure Input has cleared
 * (2026-11-27, docs/analysis-2026-11-27/04-bugs.md B4).
 *
 * The same outcome as the turn ending while still `blocked` (§8): the words go
 * to History and ⌃⌘V, the interim tail labelled (§10), nothing is typed and
 * nothing goes on screen. The user did not ask for this text to land wherever
 * focus is now; they were typing a password when it was cut off. A failure
 * keeps what there is the same way `blocked` does. A press queued while the
 * turn finished then starts, as after any insert (§5).
 */
function finishCutOffTurn(
  ctx: SessionContext,
  durationSec: number | null,
  error: AppError | null,
  env: MachineEnv,
): Step {
  const withDuration: SessionContext = { ...ctx, durationSec };
  const { text, unconfirmedTail } = salvage(withDuration);
  const effects: Effect[] = [];
  if (error !== null) {
    effects.push({
      type: 'log',
      level: 'warn',
      message: `error while finishing a turn Secure Input cut off: ${error.message}`,
    });
  }
  if (text.length > 0 || error !== null) {
    effects.push(
      ...appendHistory(withDuration, {
        text,
        durationSec,
        frontmostBundleId: ctx.targetBundleId,
        frontmostName: ctx.targetName,
        tier: 'none',
        inserted: false,
        unconfirmedTail,
        ...(error === null ? {} : { transcribeError: error.message }),
      }),
    );
  }
  const cleared: SessionContext = {
    ...withDuration,
    sessionId: null,
    committed: [],
    interim: '',
    pendingStart: null,
    cutOffBySecureInput: false,
    lastTranscript: text.length > 0 ? text : ctx.lastTranscript,
  };
  if (ctx.pendingStart !== null) {
    const started = startSession(cleared, ctx.pendingStart, env);
    return { snapshot: started.snapshot, effects: [...effects, ...started.effects] };
  }
  effects.push({ type: 'tray', state: 'idle', secureInput: false });
  return step('idle', cleared, effects);
}

/**
 * A key event while `processing` or `inserting` — the queue of §5.
 *
 * Fn+Space is three frames (§4). Its `ptt_down` queues a hold, its `toggle`
 * upgrades that queued hold to hands-free, and its `ptt_up` clears only a
 * hold: a hands-free start does not need the key held. The queue used to be a
 * boolean, the `toggle` was ignored and the `ptt_up` cleared it, so Fn+Space
 * pressed in the second after a dictation stopped recorded nothing at all
 * (docs/analysis-2026-11-27/04-bugs.md B5).
 *
 * A `toggle` with no hold queued is still ignored: it is the Space of the
 * Fn+Space that just *stopped* hands-free (§4), or the pill's ✓. A bare
 * `ptt_down` over a queued hands-free start turns it back into a hold that its
 * release then clears — Fn ends hands-free (§4), even one that has not begun.
 */
function queuePress(
  snapshot: Snapshot,
  event: Extract<PostSecureEvent, { type: 'PTT_DOWN' | 'PTT_UP' | 'TOGGLE' }>,
): Step {
  const { state, ctx } = snapshot;
  switch (event.type) {
    case 'PTT_DOWN':
      return step(state, { ...ctx, pendingStart: 'hold' }, [
        { type: 'log', level: 'debug', message: `ptt_down queued while ${state}` },
      ]);
    case 'PTT_UP':
      return step(state, ctx.pendingStart === 'hold' ? { ...ctx, pendingStart: null } : ctx, []);
    case 'TOGGLE':
      if (ctx.pendingStart !== 'hold') {
        return ignored(snapshot, `not meaningful while ${state}`, event);
      }
      return step(state, { ...ctx, pendingStart: 'toggle' }, [
        { type: 'log', level: 'debug', message: `queued press converted to hands-free (${state})` },
      ]);
  }
}

/* ------------------------------------------------------------------ *
 * The reducer
 * ------------------------------------------------------------------ */

export function reduce(snapshot: Snapshot, event: SessionEvent, env: MachineEnv): Step {
  const { state, ctx } = snapshot;

  // Secure Input wins from any state (contract §8 / IMPLEMENTATION-PLAN §3.1.2).
  if (event.type === 'SECURE_INPUT') {
    const holder = event.holder ?? null;
    const holderUnchanged = secureInputHoldersEqual(holder, ctx.secureInputHolder);
    if (event.enabled === ctx.secureInput && holderUnchanged && state !== 'blocked') {
      return { snapshot, effects: [] };
    }
    if (event.enabled) {
      // Already in the blocked regime (`blocked`, or `inserting` while an
      // insert dispatched before Secure Input arrived settles) — update the
      // holder in place rather than re-running the whole transition, which
      // would re-decide `notify` from today's already-blocked state and could
      // turn a silent block into an announced one just because the holder
      // behind it changed.
      if (ctx.secureInput) {
        if (holderUnchanged) return { snapshot, effects: [] };
        return updateBlockedHolder(snapshot, holder);
      }
      return enterBlocked(snapshot, holder);
    }
    if (state === 'blocked' && ctx.sessionId !== null) {
      // The turn Secure Input cut off has not ended yet. Going to `idle` here
      // dropped its session id, so the `TURN_ENDED` that followed was stale
      // and the transcript vanished — no row, no ⌃⌘V (04-bugs.md B4, §9.7).
      // Wait for it instead; `finishCutOffTurn` keeps it without typing it.
      return step(
        'processing',
        {
          ...ctx,
          secureInput: false,
          pendingStart: null,
          secureInputHolder: null,
          cutOffBySecureInput: true,
        },
        [
          { type: 'tray', state: 'processing', secureInput: false },
          {
            type: 'log',
            level: 'info',
            message: 'Secure Input cleared before the cut-off turn ended — waiting for it',
          },
        ],
      );
    }
    if (state === 'blocked') {
      // Nothing of ours is on screen to dismiss: Secure Input lives in the menu
      // bar only.
      const effects: Effect[] = [{ type: 'tray', state: 'idle', secureInput: false }];
      return step(
        'idle',
        {
          ...ctx,
          secureInput: false,
          pendingStart: null,
          sessionId: null,
          secureInputHolder: null,
        },
        effects,
      );
    }
    return step(state, { ...ctx, secureInput: false, secureInputHolder: null }, [
      { type: 'tray', state, secureInput: false },
    ]);
  }

  if (event.type === 'ESCAPE') return reduceEscape(snapshot, env);

  if (isStale(ctx, event)) {
    return ignored(snapshot, 'event belongs to a superseded session', event);
  }

  switch (state) {
    case 'idle':
      return reduceIdle(snapshot, event, env);
    case 'recording':
      return reduceRecording(snapshot, event, env);
    case 'processing':
      return reduceProcessing(snapshot, event, env);
    case 'inserting':
      return reduceInserting(snapshot, event, env);
    case 'blocked':
      return reduceBlocked(snapshot, event, env);
  }
}

/**
 * Escape: cancel, but ask twice in a hands-free recording.
 *
 * A hands-free take can run for minutes while the user works elsewhere, and
 * Escape is an everyday key there; one stray press threw the whole take away.
 * Hold mode keeps the single press — a finger is on Fn, the take is short, and
 * Escape is the "oh no" reflex. So does `processing`: the user has just ended
 * the take and an Escape a moment later is meant.
 */
function reduceEscape(snapshot: Snapshot, env: MachineEnv): Step {
  const { state, ctx } = snapshot;
  if (state !== 'recording' || ctx.mode !== 'toggle') {
    return reduce(snapshot, { type: 'CANCEL' }, env);
  }
  const now = env.now();
  if (ctx.escapeAt !== null && now - ctx.escapeAt <= ESCAPE_CONFIRM_MS) {
    return reduce(snapshot, { type: 'CANCEL' }, env);
  }
  // Not coalesced: the hint has to appear on this press, not on the next tick.
  const next = { ...ctx, escapeAt: now, hudFrameAt: now };
  return step('recording', next, [
    { type: 'hud', view: recordingView(next) },
    {
      type: 'log',
      level: 'info',
      message: 'escape pressed during a hands-free take — waiting for a second press to cancel',
    },
  ]);
}

function reduceIdle(snapshot: Snapshot, event: PostSecureEvent, env: MachineEnv): Step {
  const { ctx } = snapshot;
  switch (event.type) {
    case 'PTT_DOWN':
      return startSession(ctx, 'hold', env);
    case 'TOGGLE':
      return startSession(ctx, 'toggle', env);
    case 'RETRY_INSERT': {
      const text = ctx.lastTranscript;
      if (text === null || text.length === 0) {
        return step('idle', ctx, [
          {
            type: 'hud',
            view: {
              kind: 'error',
              message: 'Nothing to re-insert.',
              hint: 'Dictate something first.',
            },
          },
        ]);
      }
      return adHocInsert(ctx, text, env);
    }
    case 'INSERT_TEXT':
      return event.text.length === 0
        ? ignored(snapshot, 'there was no text to insert', event)
        : adHocInsert(ctx, event.text, env);
    case 'SESSION_ERROR':
      return toIdleWithError(ctx, event.error);
    case 'PTT_UP':
    case 'CANCEL':
    case 'TICK':
    case 'LEVEL':
    case 'FRONTMOST':
    case 'TRANSCRIPT_INTERIM':
    case 'TRANSCRIPT_FINAL':
    case 'TURN_ENDED':
    case 'INSERT_RESULT':
    case 'INSERT_TIMEOUT':
    case 'RECORDING_CAP_REACHED':
    case 'SILENCE_GATED':
    case 'CAPTURE_DEVICE':
      return ignored(snapshot, 'not meaningful while idle', event);
  }
}

function reduceRecording(snapshot: Snapshot, event: PostSecureEvent, env: MachineEnv): Step {
  const { ctx } = snapshot;
  const sessionId = ctx.sessionId ?? '';

  const stopAndProcess = (): Step =>
    step('processing', { ...ctx, level: 0 }, [
      { type: 'stop_capture', sessionId },
      ...unmuteEffect(ctx),
      { type: 'finish_stt', sessionId },
      { type: 'hud', view: processingView() },
      { type: 'tray', state: 'processing', secureInput: ctx.secureInput },
      { type: 'cue', cue: 'stop' },
    ]);

  switch (event.type) {
    case 'PTT_UP': {
      // In toggle mode this is the Fn release that follows Fn+Space (§4).
      if (ctx.mode !== 'hold') {
        return ignored(snapshot, 'toggle mode ignores the Fn release', event);
      }
      // Accidental FN brushes are ~50–150ms. Cancel from recording so we
      // never show processing and never ask STT. Mic/socket still open on
      // down — delaying start clips the first word.
      const minHoldMs = env.minPttHoldMs?.() ?? 0;
      if (minHoldMs > 0 && ctx.startedAt !== null && env.now() - ctx.startedAt < minHoldMs) {
        return step(
          'idle',
          { ...ctx, sessionId: null, committed: [], interim: '', pendingStart: null, level: 0 },
          [
            { type: 'cancel_capture', sessionId },
            { type: 'abort_stt', sessionId },
            ...unmuteEffect(ctx),
            { type: 'hud', view: { kind: 'hidden' } },
            { type: 'tray', state: 'idle', secureInput: ctx.secureInput },
            {
              type: 'log',
              level: 'debug',
              message: 'ignored a sub-threshold FN tap',
              fields: { minHoldMs },
            },
          ],
        );
      }
      return stopAndProcess();
    }

    case 'TOGGLE':
      // §4: a `toggle` during a hold converts the session to hands-free; a
      // `toggle` during hands-free stops it.
      return ctx.mode === 'hold'
        ? step('recording', { ...ctx, mode: 'toggle' }, [
            { type: 'hud', view: recordingView({ ...ctx, mode: 'toggle' }) },
            { type: 'log', level: 'info', message: 'hold converted to hands-free (Fn+Space)' },
          ])
        : stopAndProcess();

    case 'PTT_DOWN':
      // **A bare Fn also ends hands-free.** Added in Phase 5 at the user's
      // direction: _"i want to toggle not by pressing fn + space AGAIN, but
      // only pressing fn should be possible aswell"_. It is the obvious
      // gesture, and the HT-9 log caught the old behaviour turning it down —
      // `ignored PTT_DOWN: already recording`, immediately before the user
      // reached for Fn+Space instead.
      //
      // Nothing restarts on the release: the `PTT_UP` that follows arrives in
      // `processing`, where it clears `pendingStart` rather than queueing one
      // (§5). Fn+Space still works, and now stops on its Fn-down; the `toggle`
      // that follows is ignored in `processing`, so no stray space is typed.
      //
      // In hold mode a second `PTT_DOWN` is still a repeat of the key that is
      // already down.
      return ctx.mode === 'toggle'
        ? stopAndProcess()
        : ignored(snapshot, 'already recording', event);

    case 'CANCEL':
      return cancelToIdle(ctx);

    case 'FRONTMOST':
      return step(
        'recording',
        { ...ctx, targetBundleId: event.app.bundleId, targetName: event.app.name },
        [],
      );

    case 'CAPTURE_DEVICE':
      return step('recording', { ...ctx, inputTransport: event.transport }, []);

    case 'TRANSCRIPT_INTERIM': {
      const next = { ...ctx, interim: event.text };
      return step('recording', next, [{ type: 'hud', view: recordingView(next) }]);
    }

    case 'TRANSCRIPT_FINAL': {
      // §7: accumulate, do not insert. One hold produces one insertion.
      const next = { ...ctx, committed: [...ctx.committed, event.text], interim: '' };
      return step('recording', next, [{ type: 'hud', view: recordingView(next) }]);
    }

    case 'TURN_ENDED': {
      // The server ended the turn on its own — it errored, or it closed the
      // socket. The user may still be holding the key, so the device has to be
      // closed here: without this the microphone stays open and the macOS
      // orange indicator stays lit through insertion and beyond, which reads as
      // spyware — and the elapsed/cap timers keep ticking
      // because the orchestrator clears them on `stop_capture`.
      const ended = endTurn(ctx, event.durationSec, env);
      return {
        snapshot: ended.snapshot,
        effects: [{ type: 'stop_capture', sessionId }, ...unmuteEffect(ctx), ...ended.effects],
      };
    }

    case 'RECORDING_CAP_REACHED':
      return step('processing', ctx, [
        { type: 'stop_capture', sessionId },
        ...unmuteEffect(ctx),
        { type: 'finish_stt', sessionId },
        { type: 'hud', view: processingView() },
        // Without this the icon sits on `recording` through the whole
        // processing window after a capped hold, and Escape stays armed for a
        // state that is no longer recording.
        { type: 'tray', state: 'processing', secureInput: ctx.secureInput },
        { type: 'log', level: 'warn', message: 'recording cap reached; finishing the turn' },
      ]);

    // Both go through `recordingFrame`, which is what stops the two 10 Hz
    // sources from becoming twenty IPC round trips a second (BUG-7). `LEVEL`
    // carries no timestamp, so it reads the clock; `TICK` already has one.
    case 'LEVEL':
      return recordingFrame(
        { ...ctx, level: event.level, peakLevel: Math.max(ctx.peakLevel, event.level) },
        env.now(),
      );

    case 'TICK': {
      const next = {
        ...ctx,
        elapsedMs: ctx.startedAt === null ? 0 : Math.max(0, event.now - ctx.startedAt),
      };
      if (ctx.escapeAt !== null && event.now - ctx.escapeAt > ESCAPE_CONFIRM_MS) {
        // The second Escape never came: take the hint down now, uncoalesced.
        const disarmed = { ...next, escapeAt: null, hudFrameAt: event.now };
        return step('recording', disarmed, [{ type: 'hud', view: recordingView(disarmed) }]);
      }
      return recordingFrame(next, event.now);
    }

    case 'SESSION_ERROR':
      return toIdleWithError(ctx, event.error);

    case 'RETRY_INSERT':
    case 'INSERT_TEXT':
    case 'INSERT_RESULT':
    case 'INSERT_TIMEOUT':
    case 'SILENCE_GATED':
      return ignored(snapshot, 'not meaningful while recording', event);
  }
}

function reduceProcessing(snapshot: Snapshot, event: PostSecureEvent, env: MachineEnv): Step {
  const { ctx } = snapshot;
  const sessionId = ctx.sessionId ?? '';

  switch (event.type) {
    /**
     * **Accumulate. The insert waits for `transcript.done`** (2026-08-09
     * incident, BUG-4).
     *
     * This used to call `beginInsert` on the first final it saw, which is
     * wrong whenever the server owes two. A user who pauses just before
     * pressing stop leaves the endpointer holding one segment and the
     * post-`audio.done` flush holding another; both arrive after the key is
     * up, and inserting on the first typed the sentence without its ending.
     *
     * Waiting costs single-digit milliseconds — in the incident log the final
     * landed at `.065` and `transcript.done` at `.068` — and the protocol
     * guarantees `done` comes after the last final. If it never comes at all,
     * the STT client's finish timeout (`FINISH_TIMEOUT_MS`,
     * `src/main/stt/client.ts`) synthesises `onDone(null)`, and its liveness
     * watchdog fails the turn into `toIdleWithError`, which salvages rather
     * than dropping. The turn always ends.
     *
     * No `hud` effect: the `processing` capsule is a spinner and shows neither
     * the interim nor the committed text, so a frame here would be an IPC
     * round trip that changes no pixels (BUG-7).
     */
    case 'TRANSCRIPT_FINAL':
      return step(
        'processing',
        { ...ctx, committed: [...ctx.committed, event.text], interim: '' },
        [],
      );

    case 'TURN_ENDED':
      return ctx.cutOffBySecureInput
        ? finishCutOffTurn(ctx, event.durationSec, null, env)
        : endTurn(ctx, event.durationSec, env);

    case 'TRANSCRIPT_INTERIM': {
      const next = { ...ctx, interim: event.text };
      // A cut-off turn has nothing on screen and gets nothing now (§8).
      if (ctx.cutOffBySecureInput) return step('processing', next, []);
      return step('processing', next, [{ type: 'hud', view: processingView() }]);
    }

    case 'SILENCE_GATED':
      // Calm, not an error: a brushed key, not a failed dictation. The
      // orchestrator has already aborted the STT turn; abort_stt here is
      // idempotent if it has, and the only path if a test drives the event
      // through the reducer directly.
      return step(
        'idle',
        { ...ctx, sessionId: null, committed: [], interim: '', pendingStart: null, level: 0 },
        [
          { type: 'abort_stt', sessionId },
          ...unmuteEffect(ctx),
          { type: 'hud', view: { kind: 'hidden' } },
          { type: 'tray', state: 'idle', secureInput: ctx.secureInput },
          {
            type: 'log',
            level: 'info',
            message: 'silence gate dropped a short silent tap',
            fields: { sessionId },
          },
        ],
      );

    case 'CANCEL':
      return cancelToIdle(ctx);

    // §5: queue the press rather than dropping it.
    case 'PTT_DOWN':
    case 'PTT_UP':
    case 'TOGGLE':
      return queuePress(snapshot, event);

    case 'SESSION_ERROR':
      return ctx.cutOffBySecureInput
        ? finishCutOffTurn(ctx, ctx.durationSec, event.error, env)
        : toIdleWithError(ctx, event.error);

    case 'FRONTMOST':
      return step(
        'processing',
        { ...ctx, targetBundleId: event.app.bundleId, targetName: event.app.name },
        [],
      );

    case 'RETRY_INSERT':
    case 'INSERT_TEXT':
    case 'INSERT_RESULT':
    case 'INSERT_TIMEOUT':
    case 'RECORDING_CAP_REACHED':
    case 'LEVEL':
    case 'TICK':
    case 'CAPTURE_DEVICE':
      return ignored(snapshot, 'not meaningful while processing', event);
  }
}

function reduceInserting(snapshot: Snapshot, event: PostSecureEvent, env: MachineEnv): Step {
  const { ctx } = snapshot;
  switch (event.type) {
    case 'INSERT_RESULT':
      return finishInsert(snapshot, event.outcome, env);

    case 'INSERT_TIMEOUT':
      return finishInsert(
        snapshot,
        { tier: 'none', ok: false, error: 'the helper did not answer in time' },
        env,
        'helper_unavailable',
      );

    // §5 — the  resolution.
    case 'PTT_DOWN':
    case 'PTT_UP':
    case 'TOGGLE':
      return queuePress(snapshot, event);

    case 'SESSION_ERROR':
      return finishInsert(
        snapshot,
        { tier: 'none', ok: false, error: event.error.message },
        env,
        'helper_unavailable',
      );

    case 'CANCEL':
      return ignored(snapshot, 'an insert in flight cannot be recalled', event);

    /**
     * `transcript.done` lands here, not in `processing`.
     *
     * `speech_final` always arrives first (the two are in the same millisecond
     * in every captured session, `docs/spike-raw/02a-done-ep400.jsonl`), so
     * `TRANSCRIPT_FINAL` has already moved the machine into `inserting` by the
     * time the duration shows up. Phase 1 wrote this case as `ignored`, which
     * meant `ctx.durationSec` was still `null` when `finishInsert` built the
     * history row — every row in the user's real `history.json` had
     * `durationSec: null`, including the ones produced by the real STT client
     * (docs/phase-3-report.md §5.1, docs/phase-4-report.md §5.4). It is the only
     * audio-seconds figure the product has, and  wants it to
     * answer §9.1's cost question.
     */
    case 'TURN_ENDED':
      return step('inserting', { ...ctx, durationSec: event.durationSec }, []);

    /**
     * A `speech_final` that lands after the insert was dispatched.
     *
     * Until this case existed it was dropped on the floor, and with it the last
     * segment of the turn: `processing` used to insert on the *first* final it
     * saw, so a server that flushes two segments after `audio.done` — which it
     * does when the buffered tail contains a pause — lost the second one from
     * the pill, from history and from ⌃⌘V. Silent truncation, no warning
     * anywhere.
     *
     * **This is now the safety net rather than the everyday path.** BUG-4 moved
     * the insert to `TURN_ENDED`, which the protocol guarantees arrives after
     * the last final, so the two-segment case is typed in full. What can still
     * land here is a final that arrives after `transcript.done` — out of
     * contract, and observed from nobody — or after a turn the finish timeout
     * ended early. **Keep it.** It costs one branch and it is the difference
     * between truncated text and truncated text nobody knows about.
     *
     * It still is not typed: one hold produces one insertion (§7), and the
     * helper is already committed. But it is kept, so every recovery surface has
     * the whole transcript, and it is logged, because text the user said and did
     * not get is worth a line in the log.
     */
    case 'TRANSCRIPT_FINAL':
      return step('inserting', { ...ctx, committed: [...ctx.committed, event.text], interim: '' }, [
        {
          type: 'log',
          level: 'warn',
          message:
            'a speech_final arrived after the insert was dispatched — kept in history and on ⌃⌘V, but not typed',
          fields: { chars: event.text.length },
        },
      ]);

    case 'RETRY_INSERT':
    case 'INSERT_TEXT':
    case 'FRONTMOST':
    case 'TRANSCRIPT_INTERIM':
    case 'RECORDING_CAP_REACHED':
    case 'LEVEL':
    case 'TICK':
    case 'SILENCE_GATED':
    case 'CAPTURE_DEVICE':
      return ignored(snapshot, 'not meaningful while inserting', event);
  }
}

function reduceBlocked(snapshot: Snapshot, event: PostSecureEvent, env: MachineEnv): Step {
  const { ctx } = snapshot;
  // Refusing a request is audible, not visible: the error cue, with the reason
  // in the menu bar's status row. Nothing goes on screen for Secure Input.
  const refuse = (what: string): Step =>
    step('blocked', ctx, [
      { type: 'cue', cue: 'error' },
      { type: 'log', level: 'warn', message: `${what} refused: Secure Input is active` },
    ]);

  switch (event.type) {
    case 'PTT_DOWN':
      return refuse('push-to-talk');
    case 'TOGGLE':
      return refuse('hands-free toggle');
    case 'RETRY_INSERT':
      // §8: insertion is never attempted while blocked. Phase 2's HT-5 settled
      //  — Secure Input does *not* block AX writes, only event
      // taps — so this rule is a deliberate safety choice rather than a
      // technical necessity. We could type into a focused password field. We
      // do not.
      return refuse('re-insert');
    case 'INSERT_TEXT':
      return refuse('insert');

    case 'TRANSCRIPT_FINAL':
      return step(
        'blocked',
        { ...ctx, committed: [...ctx.committed, event.text], interim: '' },
        [],
      );

    case 'TRANSCRIPT_INTERIM':
      return step('blocked', { ...ctx, interim: event.text }, []);

    case 'TURN_ENDED': {
      const withDuration = { ...ctx, durationSec: event.durationSec };
      // The interim tail counts here for the same reason it counts in
      // `toIdleWithError` (BUG-3): Secure Input can arrive mid-sentence, and a
      // turn finalised from `blocked` may carry a preview the server never got
      // to confirm. Nothing is typed either way (§8), so the only question is
      // whether the words survive at all: they go to History and ⌃⌘V, and
      // nothing goes on screen.
      const { text, unconfirmedTail } = salvage(withDuration);
      if (text.length === 0) return step('blocked', { ...withDuration, sessionId: null }, []);
      return step(
        'blocked',
        {
          ...withDuration,
          sessionId: null,
          lastTranscript: text,
          committed: [],
          interim: '',
        },
        [
          ...appendHistory(withDuration, {
            text,
            durationSec: event.durationSec,
            frontmostBundleId: ctx.targetBundleId,
            frontmostName: ctx.targetName,
            tier: 'none',
            inserted: false,
            unconfirmedTail,
          }),
        ],
      );
    }

    case 'INSERT_RESULT':
      return finishInsert(snapshot, event.outcome, env);

    case 'SILENCE_GATED':
      // The orchestrator dropped the cut-off take as a silent tap and aborted
      // its turn: no `TURN_ENDED` is coming, and there are no words to keep
      // (the gate requires none). Let the session go, or clearing Secure Input
      // would wait for a turn that no longer exists.
      return step('blocked', { ...ctx, sessionId: null, committed: [], interim: '' }, [
        { type: 'log', level: 'info', message: 'silence gate dropped a short silent tap' },
      ]);

    case 'SESSION_ERROR': {
      // A turn that dies while blocked used to have everything it had produced
      // cleared with nothing but a log line — the same silent loss as BUG-3,
      // and a violation of §9.7 ("a transcript never vanishes without a
      // trace"). It is stored and made available to ⌃⌘V; the pill is *not*
      // replaced, because Secure Input is still the thing the user has to
      // clear and swapping in a transcript would hide the one message that
      // explains why the hotkey is dead (§8).
      const { text, unconfirmedTail } = salvage(ctx);
      const effects: Effect[] = [
        { type: 'log', level: 'warn', message: `error while blocked: ${event.error.message}` },
        ...appendHistory(ctx, {
          text,
          durationSec: ctx.durationSec,
          frontmostBundleId: ctx.targetBundleId,
          frontmostName: ctx.targetName,
          tier: 'none',
          inserted: false,
          unconfirmedTail,
          transcribeError: event.error.message,
        }),
      ];
      return step(
        'blocked',
        {
          ...ctx,
          sessionId: null,
          committed: [],
          interim: '',
          lastTranscript: text.length > 0 ? text : ctx.lastTranscript,
        },
        effects,
      );
    }

    case 'PTT_UP':
    case 'CANCEL':
    case 'FRONTMOST':
    case 'INSERT_TIMEOUT':
    case 'RECORDING_CAP_REACHED':
    case 'LEVEL':
    case 'TICK':
    case 'CAPTURE_DEVICE':
      return ignored(snapshot, 'not meaningful while blocked', event);
  }
}
