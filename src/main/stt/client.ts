/**
 * The real xAI streaming STT client.
 *
 * Replaces `mocks/mock-stt.ts` behind the frozen `SttClientPort`. Everything
 * here that looks like a design decision is either ported from the Grok Rust
 * source (cited by file and line) or settled by a Phase 1 spike (cited to
 * docs/spike-results.md); nothing is invented.
 *
 * ## The five behaviours that matter
 *
 * 1. **`startTurn` is synchronous and PCM is accepted before the socket is up.**
 *    `forward_pcm` (`pipeline.rs:147-192`) buffers into a bounded queue and
 *    flushes in order once the session is live. `pipeline.rs:218-220` records
 *    that running mic-open and connect in series "clipp[ed] the first word of a
 *    hold" — and the spikes measured the handshake at **518-591 ms**, so this is
 *    over half a second of speech, every single dictation.
 *
 * 2. **Only `speech_final` produces `onFinal`.** `pipeline.rs:273-279`. Deltas
 *    drive the preview; the committed text is the server's clean one-pass
 *    re-transcription. See `frames.ts`.
 *
 * 3. **A close is benign once the turn has ended.** `streaming.rs:206-213`
 *    filters `ConnectionClosed` / `ResetWithoutClosingHandshake`; the spikes
 *    confirmed this endpoint closes with **code 1006, no closing handshake,
 *    after every turn**. Without the filter every dictation ends in a spurious
 *    error. A close *before* the turn ends is a different thing entirely — a
 *    dropped network — and is reported.
 *
 * 4. **`audio.done`, not `finalize`.** Spike 2 measured 318-344 ms either way,
 *    and `finalize` produces no `transcript.done` (so no `duration` telemetry)
 *    and never closes the socket. `useFinalize` defaults to false in the frozen
 *    config; the flag is still honoured here, with a guard timer, because it is
 *    the right primitive if the app ever holds one socket across utterances.
 *
 * 5. **429 is retried with exponential backoff and full jitter, and every
 *    rate-limit response is logged with its headers.**  is the
 *    highest-stakes open question in the project and calls this "a v1
 *    requirement, not polish". No 429 was seen across 12 spike sessions, which
 *    says nothing about daily use — these logs are how §9.1 gets answered.
 */

import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import { DEFAULT_STT_MODEL, isGrokComSttModel, resolveWireSttModel } from '@contracts/config.js';
import type {
  AuthPort,
  Bearer,
  GrokComSessionPort,
  SttClientPort,
  SttHandlers,
  SttTurn,
  SttTurnOptions,
} from '@contracts/ports.js';
import {
  BACKLOG_MAX_CHUNKS,
  BYTES_PER_SAMPLE,
  BYTES_PER_SECOND,
  CHUNK_BYTES,
  CHUNK_DURATION_MS,
  END_OF_TURN_PADDING_MS,
  GROK_COM_ORIGIN,
  GROK_COM_USER_AGENT,
  NO_SPEECH_TIMEOUT_MS,
  SAMPLE_RATE_HZ,
  SILENT_PEAK,
  STT_API_BASE,
  STT_CONNECT_TIMEOUT_MS,
  STT_READY_TIMEOUT_MS,
} from '@shared/constants.js';
import { MicBoost } from '@shared/mic-boost.js';
import { backoffDelayMs } from '@shared/backoff.js';
import type { Logger } from '@shared/logger.js';
import { appError, type AppError } from '@shared/result.js';
import { pcmPeakRms } from '@shared/silence-gate.js';
import { TranscriptAccumulator, parseServerFrame } from './frames.js';
import { errorFromSttHandshake } from './handshake.js';
import { buildSttUrl, checkTransportSecurity, selectKeyterms, sttUrlOptions } from './url.js';

/* ------------------------------------------------------------------ *
 * Tuning
 * ------------------------------------------------------------------ */

/**
 * 429 backoff. : the subscription's limits are unpublished, so a
 * retry storm is a real way to make the product unusable. Full jitter comes from
 * `src/shared/backoff.ts`, which exists for exactly these two callers.
 *
 * Three retries inside ~10 s is bounded by what a human will wait with a key
 * held down; past that, an error that says how long to wait beats a hang.
 */
const RATE_LIMIT_BASE_MS = 500;
const RATE_LIMIT_MAX_MS = 8_000;
const RATE_LIMIT_MAX_RETRIES = 3;

/**
 * Connect-phase network errors (docs/analysis-2026-11-27/03, #5).
 *
 * The first press after opening the lid typically lands while Wi-Fi is still
 * associating: DNS fails (`ENOTFOUND`, `EAI_AGAIN`) or there is no route yet
 * (`ENETUNREACH`, `EHOSTUNREACH`) about 50 ms after Fn, and the turn used to
 * end right there while the user kept talking. Before `transcript.created`
 * nothing has reached the server and the backlog keeps buffering, so a retry
 * loses no audio. These codes are retried for up to `connectRetryMs`: 5 s is
 * long enough for a network that is coming back, and short enough that a Mac
 * that really is offline is told so while the user is still looking. Then the
 * error surfaces exactly as before, and the state machine salvages the
 * captured audio for Retry.
 *
 * Full jitter from `src/shared/backoff.ts`, with a floor so an instant DNS
 * failure cannot spin the loop.
 */
const RETRYABLE_NETWORK_CODES: readonly string[] = [
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ECONNRESET',
];
const CONNECT_RETRY_BUDGET_MS = 5_000;
const NETWORK_RETRY_BASE_MS = 250;
const NETWORK_RETRY_MAX_MS = 1_000;
const NETWORK_RETRY_MIN_MS = 100;

/**
 * How long to wait after ending the turn before giving up on `transcript.done`.
 *
 * Two cases need it. `finalize` never produces a terminal frame at all (spike
 * 2), and a stalled server would otherwise leave the state machine parked in
 * `processing` forever, with the user's transcript on screen and no way out.
 * Measured end-of-audio → `transcript.done` was 332-344 ms; 8 s is a ceiling,
 * not a target.
 */
const FINISH_TIMEOUT_MS = 8_000;

/**
 * Liveness. **Added after Phase 3's human test HT-5 failed**, and the reason it
 * failed is worth stating: switching Wi-Fi off mid-utterance produces no socket
 * error and no close event at all. Writes keep succeeding into the kernel send
 * buffer, `ws` sees nothing, and the client sat happily for the full eight
 * seconds of the finish timeout before ending the turn with the one three-
 * character fragment that had arrived before the link died — presented to the
 * user as a successful dictation. A silent failure of exactly the kind
 *  is about.
 *
 * A black-holed TCP connection can only be detected by asking it something. A
 * probe against the live endpoint (2026-08-09) confirmed the server answers
 * every WebSocket ping with a pong in 107-241 ms, and additionally emits an
 * empty `transcript.partial` roughly every 500 ms even during pure silence — so
 * *any* inbound frame is a liveness signal and the timeouts below are generous
 * by two orders of magnitude.
 *
 * The window tightens at end of turn: that is the moment the answer matters,
 * and a pong is served by the WebSocket layer regardless of how busy
 * transcription is, so a short deadline cannot false-positive on a slow final.
 */
const LIVENESS_CHECK_INTERVAL_MS = 500;
const LIVENESS_TIMEOUT_MS = 6_000;
const FINISH_LIVENESS_TIMEOUT_MS = 3_000;

/**
 * How late a liveness firing has to be before it is read as **the process not
 * running** rather than as the link being silent.
 *
 * The 2026-08-09 incident, BUG-6: `idle` is `now - lastInboundAt` measured
 * inside a `setInterval`, which quietly assumes the interval actually ran. If
 * the Mac sleeps mid-dictation, or the main process's event loop stalls past
 * the timeout under heavy GC or system pressure, the callback runs before the
 * queued WebSocket `message` events are processed. `idle` then measures **our
 * own absence**, looks enormous, and the turn is killed with "the connection
 * stopped responding" — error cue, no insert, and combined with BUG-3 the
 * interim text lost with it — on a link that is perfectly fine.
 *
 * The gap between two firings is the thing that separates the two cases: a
 * silent server still lets the interval run on time, and a sleeping laptop does
 * not. Both bounds are **chosen, not measured**. 2 s absolute is two orders of
 * magnitude above ordinary timer jitter (single-digit milliseconds) and far
 * below any sleep or stall worth calling one; the ×4 factor keeps the rule
 * proportionate if the period is ever shortened. The absolute floor is what
 * stops a short test timeout from turning normal scheduling noise into a
 * suppressed failure.
 */
const LIVENESS_STALL_MS = 2_000;
const LIVENESS_STALL_FACTOR = 4;

type TimerName = 'ready' | 'noSpeech' | 'finish' | 'retry';

/* ------------------------------------------------------------------ *
 * Client
 * ------------------------------------------------------------------ */

/**
 * Every timeout in the client, in one place.
 *
 * Overridable purely as a test seam: waiting out a real 10 s no-speech watchdog
 * in a unit test is the kind of thing that turns a suite into something nobody
 * runs. Production always uses the constants, which carry their own citations.
 */
export interface SttTimeouts {
  /** `pipeline.rs:198` — 10 s, disarmed by the first transcript; fatal only on silence. */
  readonly noSpeechMs: number;
  /** `streaming.rs:154` — 10 s waiting for `transcript.created`. */
  readonly readyMs: number;
  /** `streaming.rs:63-68` — 15 s on the WebSocket connect. */
  readonly connectMs: number;
  /** Backstop for a server that never sends a terminal frame (spike 2). */
  readonly finishMs: number;
  /** No inbound frame or pong for this long, mid-turn, means the link is gone. */
  readonly livenessMs: number;
  /** The same, tightened once the turn has ended. */
  readonly finishLivenessMs: number;
  /** How long connect-phase network errors are retried before they are reported. */
  readonly connectRetryMs: number;
}

export const DEFAULT_TIMEOUTS: SttTimeouts = {
  noSpeechMs: NO_SPEECH_TIMEOUT_MS,
  readyMs: STT_READY_TIMEOUT_MS,
  connectMs: STT_CONNECT_TIMEOUT_MS,
  finishMs: FINISH_TIMEOUT_MS,
  livenessMs: LIVENESS_TIMEOUT_MS,
  finishLivenessMs: FINISH_LIVENESS_TIMEOUT_MS,
  connectRetryMs: CONNECT_RETRY_BUDGET_MS,
};

export interface SttClientOptions {
  readonly auth: AuthPort;
  readonly logger: Logger;
  /** Cookie session for `grok-stt-2-fast`. Unused on the bearer path. */
  readonly grokCom?: GrokComSessionPort;
  /** `https://api.x.ai` in production; a loopback server under test. */
  readonly apiBase?: string;
  readonly now?: () => number;
  /** Injectable for deterministic backoff assertions. */
  readonly random?: () => number;
  readonly timeouts?: Partial<SttTimeouts>;
}

export class XaiSttClient implements SttClientPort {
  readonly #options: TurnDeps;

  constructor(options: SttClientOptions) {
    this.#options = {
      ...options,
      micBoostGain: { db: new MicBoost().gainDb },
      apiBase: options.apiBase ?? STT_API_BASE,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      timeouts: { ...DEFAULT_TIMEOUTS, ...options.timeouts },
    };
  }

  /** Synchronous by contract — see the note at the top of `contracts/ports.ts`. */
  startTurn(options: SttTurnOptions, handlers: SttHandlers): SttTurn {
    return new SttTurnImpl(options, handlers, this.#options);
  }
}

/* ------------------------------------------------------------------ *
 * A single turn
 * ------------------------------------------------------------------ */

interface TurnDeps {
  readonly auth: AuthPort;
  readonly grokCom?: GrokComSessionPort;
  readonly logger: Logger;
  readonly apiBase: string;
  readonly now: () => number;
  readonly random: () => number;
  readonly timeouts: SttTimeouts;
  /**
   * Where the mic boost left off, carried from one turn to the next: a
   * microphone's level barely changes between takes, and starting each take
   * from scratch would leave its first words quiet. Shared by every turn of
   * this client; turns never overlap.
   */
  readonly micBoostGain: { db: number };
}

/**
 * The transport as the user knows it, in error copy. "The xAI speech service"
 * was wrong on the grok.com path, where most dictation happens (03 #9).
 */
interface ServiceName {
  /** Starts a sentence. */
  readonly subject: string;
  /** Inside one. */
  readonly object: string;
}

const GROK_COM_SERVICE: ServiceName = { subject: 'grok.com', object: 'grok.com' };
const XAI_API_SERVICE: ServiceName = { subject: 'The xAI API', object: 'the xAI API' };

type SttConnectAuth =
  | { readonly kind: 'bearer'; readonly bearer: Bearer }
  | { readonly kind: 'grok-com'; readonly cookieHeader: string };

class SttTurnImpl implements SttTurn {
  readonly #options: SttTurnOptions;
  readonly #handlers: SttHandlers;
  readonly #deps: TurnDeps;
  readonly #log: Logger;
  readonly #accumulator = new TranscriptAccumulator();
  readonly #timers = new Map<TimerName, NodeJS.Timeout>();
  readonly #startedAt: number;
  /** Who the user is talking to, for error copy (03 #9): grok.com or the xAI API. */
  readonly #service: ServiceName;

  #socket: WebSocket | null = null;
  /** PCM captured before `transcript.created`. */
  #backlog: Uint8Array[] = [];
  #backlogDropped = 0;
  #ready = false;
  #finishRequested = false;
  /** No further handler calls once set. Set by success, failure and abort alike. */
  #terminal = false;
  #doneEmitted = false;
  #detectedLanguage: string | null = null;
  #attempt = 0;
  /** Kept so a connect-phase network retry can reconnect without asking again. */
  #auth: SttConnectAuth | null = null;
  #networkRetries = 0;
  /** When this turn's first connect-phase network error arrived. */
  #networkFailedAt: number | null = null;
  /** Captured audio sent. The end-of-turn padding is counted apart from it. */
  #bytesSent = 0;
  #paddingBytesSent = 0;
  #finalCount = 0;
  #wordCount = 0;
  /** Words in the preview of the segment that no `speech_final` has covered yet. */
  #interimWords = 0;
  /**
   * Loudest 100 ms chunk RMS so far: the measure the state machine keeps as
   * `peakLevel`, so both sides call the same take silent. The sample peak and
   * the RMS of the whole take are for the log.
   */
  #peakLevel = 0;
  #peakSample = 0;
  #sumSquares = 0;
  #samples = 0;
  #openedAt: number | null = null;
  /** `null` when the turn sends raw PCM. Applied after `#measure`, so levels stay raw. */
  readonly #boost: MicBoost | null;
  /** Any inbound frame — message or pong. The liveness clock. */
  #lastInboundAt = 0;
  #livenessTimer: NodeJS.Timeout | null = null;
  #livenessTimeoutMs: number;

  constructor(options: SttTurnOptions, handlers: SttHandlers, deps: TurnDeps) {
    this.#options = options;
    this.#handlers = handlers;
    this.#deps = deps;
    this.#log = deps.logger.child('stt');
    this.#startedAt = deps.now();
    this.#livenessTimeoutMs = deps.timeouts.livenessMs;
    this.#boost = options.micBoost === true ? new MicBoost(deps.micBoostGain.db) : null;
    this.#service = isGrokComSttModel(resolveWireSttModel(options.model ?? DEFAULT_STT_MODEL))
      ? GROK_COM_SERVICE
      : XAI_API_SERVICE;

    // `pipeline.rs:198-209` — 10 s, disarmed by the first transcript. It exists
    // because "macOS may return silence instead of an error" when microphone
    // permission is denied. That silence is digital zeros, which the level of
    // the audio tells apart from a user who has not started talking yet.
    this.#arm('noSpeech', deps.timeouts.noSpeechMs, () => {
      this.#onNoSpeechTimeout();
    });

    void this.#begin();
  }

  /* ---------------- SttTurn ---------------- */

  sendPcm(raw: Uint8Array): void {
    if (this.#terminal) return;
    this.#measure(raw);
    let pcm = raw;
    if (this.#boost !== null) {
      pcm = this.#boost.process(raw);
      this.#deps.micBoostGain.db = this.#boost.gainDb;
    }

    if (!this.#ready) {
      // Bounded exactly as `pipeline.rs:145` bounds it (`BACKLOG_MAX_CHUNKS`):
      // drop the oldest rather than growing without limit. In practice the
      // connect timeout fires long before 1024 chunks (~102 s) accumulate, so
      // this only guards a pathological hang.
      if (this.#backlog.length >= BACKLOG_MAX_CHUNKS) {
        this.#backlog.shift();
        this.#backlogDropped++;
      }
      this.#backlog.push(pcm);
      return;
    }

    const socket = this.#socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    socket.send(pcm);
    this.#bytesSent += pcm.byteLength;
  }

  finish(): void {
    if (this.#terminal || this.#finishRequested) return;
    this.#finishRequested = true;
    this.#clear('noSpeech');

    // Guard against a server that never produces a terminal frame — which is
    // exactly what `finalize` does (spike 2).
    this.#arm('finish', this.#deps.timeouts.finishMs, () => {
      if (!this.#ready) {
        // Still connecting, or still retrying a network error: nothing was
        // transcribed because nothing reached the server. Say that, rather
        // than ending the turn as if the user had said nothing.
        this.#failUnreachable(null);
        return;
      }
      this.#log.warn('no transcript.done within the finish timeout; ending the turn anyway', {
        timeoutMs: this.#deps.timeouts.finishMs,
        useFinalize: this.#options.useFinalize,
      });
      this.#emitDone(null);
    });

    // End of turn is the moment "is this connection still there?" matters, so
    // ask straight away and shorten the deadline. HT-5: without this the client
    // waits out the whole finish timeout on a link that died minutes ago.
    this.#livenessTimeoutMs = this.#deps.timeouts.finishLivenessMs;
    this.#pingNow();
    if (this.#livenessTimer !== null) this.#startLiveness();

    if (this.#ready) this.#sendEndOfTurn();
    // Otherwise `#onCreated` sends it as soon as the session exists, after the
    // backlog has been flushed — order matters, or the server ends the turn
    // before it has the audio.
  }

  abort(): void {
    if (this.#terminal) return;
    this.#terminal = true;
    this.#clearAll();
    this.#backlog = [];
    this.#log.debug('turn aborted', { sessionId: this.#options.sessionId });
    this.#closeSocket();
  }

  /* ---------------- no-speech watchdog ---------------- */

  /** Per chunk, so the loudest chunk matches the machine's `LEVEL` peak. */
  #measure(pcm: Uint8Array): void {
    const { peak, rms } = pcmPeakRms(pcm);
    const samples = Math.floor(pcm.byteLength / BYTES_PER_SAMPLE);
    if (rms > this.#peakLevel) this.#peakLevel = rms;
    if (peak > this.#peakSample) this.#peakSample = peak;
    this.#sumSquares += rms * rms * samples;
    this.#samples += samples;
  }

  /** Counts only. Rounded so a log line stays readable. */
  #levelFields(): Record<string, number> {
    const round = (value: number): number => Number(value.toFixed(4));
    return {
      peakLevel: round(this.#peakLevel),
      peak: round(this.#peakSample),
      rms: round(this.#samples === 0 ? 0 : Math.sqrt(this.#sumSquares / this.#samples)),
      capturedSec: Number((this.#samples / SAMPLE_RATE_HZ).toFixed(2)),
    };
  }

  /**
   * No transcript yet, `noSpeechMs` into the turn. Fatal only when the
   * microphone has delivered silence, the dead-microphone case the watchdog
   * exists for. With sound on the line the server is still deciding, or the
   * user has not started yet, and ending the turn there threw away real
   * hands-free dictations (docs/analysis-2026-11-27/02, F2). A dead link is
   * still caught by the liveness check, and an unanswered end of turn by the
   * finish timeout.
   */
  #onNoSpeechTimeout(): void {
    const fields = { sessionId: this.#options.sessionId, ...this.#levelFields() };
    if (this.#peakLevel >= SILENT_PEAK) {
      this.#log.info('no transcript yet, but the microphone has sound; keeping the turn', fields);
      return;
    }
    this.#log.warn('no transcript and the microphone sent no sound', fields);
    this.#fail(
      appError(
        'stt_no_speech',
        `The microphone sent no sound for ${String(Math.round(this.#deps.timeouts.noSpeechMs / 1000))} seconds.`,
        'Check that the right input device is selected and not muted, and that Grok Dictate has Microphone access in System Settings → Privacy & Security → Microphone.',
      ),
    );
  }

  /* ---------------- connect ---------------- */

  async #begin(): Promise<void> {
    const wireModel = resolveWireSttModel(this.#options.model ?? DEFAULT_STT_MODEL);
    if (isGrokComSttModel(wireModel)) {
      const cookieHeader = await this.#deps.grokCom?.getCookieHeader();
      if (this.#terminal) return;
      if (cookieHeader === undefined || cookieHeader === null || cookieHeader.length === 0) {
        this.#fail(
          appError(
            'auth_missing',
            'Sign in to grok.com to use STT 2 Fast.',
            'Settings → Account → grok.com.',
          ),
        );
        return;
      }
      this.#connect({ kind: 'grok-com', cookieHeader });
      return;
    }

    const bearer = await this.#deps.auth.getBearer();
    if (this.#terminal) return;
    if (!bearer.ok) {
      this.#fail(bearer.error);
      return;
    }
    this.#connect({ kind: 'bearer', bearer: bearer.value });
  }

  #connect(auth: SttConnectAuth): void {
    if (this.#terminal) return;
    this.#auth = auth;

    const url = buildSttUrl(sttUrlOptions(this.#deps.apiBase, this.#options));

    // `config.rs:100-119`: "Refusing to send the bearer token over a plaintext
    // connection." Ported, with a loopback exemption for the test harness.
    const secure = checkTransportSecurity(url);
    if (!secure.ok) {
      this.#fail(
        appError(
          'stt_connect',
          `Grok Dictate ${secure.reason}.`,
          'This is a bug in Grok Dictate — the speech endpoint must be wss://.',
        ),
      );
      return;
    }

    const dropped = selectKeyterms(this.#options.keyterms).dropped;
    if (dropped.length > 0) {
      this.#log.warn('some keyterms were not sent', { dropped });
    }
    if (this.#options.useFinalize) {
      // Spike 2 measured no benefit and two costs. Say so, loudly, once a turn.
      this.#log.warn(
        'useFinalize is on: no transcript.done and no server close (docs/spike-results.md §2)',
      );
    }

    this.#log.info('connecting', {
      sessionId: this.#options.sessionId,
      // No token, no cookie: credentials travel in headers. The URL carries
      // only tuning parameters and keyterms.
      url,
      attempt: this.#attempt,
      model: resolveWireSttModel(this.#options.model ?? DEFAULT_STT_MODEL),
      auth: auth.kind,
    });

    const headers =
      auth.kind === 'grok-com'
        ? grokComConnectHeaders(auth.cookieHeader)
        : bearerConnectHeaders(auth.bearer);

    const socket = new WebSocket(url, {
      headers,
      handshakeTimeout: this.#deps.timeouts.connectMs, // `streaming.rs:63-68` — 15 s
    });
    this.#socket = socket;

    const isCurrent = (): boolean => this.#socket === socket && !this.#terminal;

    socket.on('unexpected-response', (request: ClientRequest, response: IncomingMessage) => {
      if (!isCurrent()) return;
      this.#onUnexpectedResponse(auth, request, response);
    });

    socket.on('open', () => {
      if (!isCurrent()) return;
      this.#openedAt = this.#deps.now();
      this.#log.debug('socket open', { handshakeMs: this.#openedAt - this.#startedAt });
      // `streaming.rs:154` — 10 s waiting for `transcript.created`.
      this.#arm('ready', this.#deps.timeouts.readyMs, () => {
        this.#fail(
          appError(
            'stt_protocol',
            `${this.#service.subject} accepted the connection but never started a transcript.`,
            'Try again. If it keeps happening, the streaming API may have changed.',
          ),
        );
      });
    });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (!isCurrent()) return;
      this.#lastInboundAt = this.#deps.now();
      this.#onMessage(data, isBinary);
    });

    socket.on('pong', () => {
      if (!isCurrent()) return;
      this.#lastInboundAt = this.#deps.now();
    });

    socket.on('error', (error: Error) => {
      if (!isCurrent()) return;
      this.#onSocketError(error);
    });

    socket.on('close', (code: number, reason: Buffer) => {
      if (this.#socket !== socket) return;
      this.#onClose(code, reason.toString('utf8'));
    });
  }

  /**
   * A non-101 handshake response. `ws` only skips its own abort when a listener
   * is present, which is the whole reason to have one: it is the only place the
   * status code and the rate-limit headers are visible.
   */
  #onUnexpectedResponse(
    auth: SttConnectAuth,
    request: ClientRequest,
    response: IncomingMessage,
  ): void {
    const status = response.statusCode ?? 0;
    const headers = response.headers;

    if (status === 429) {
      // We own the cleanup now that `ws` has deferred to us.
      response.resume();
      request.destroy();
      this.#socket = null;
      // §9.1: "log every rate-limit response with its headers". This is the only
      // instrumentation that can ever answer what the subscription's limits are.
      this.#log.warn('rate limited by the xAI speech service (HTTP 429)', {
        attempt: this.#attempt,
        headers: { ...headers },
      });
      this.#retryAfterRateLimit(auth, headers);
      return;
    }

    if (status === 401 || status === 403) {
      response.resume();
      request.destroy();
      this.#socket = null;
      if (auth.kind === 'grok-com') {
        this.#log.warn('grok.com rejected the session', { status });
        this.#fail(errorFromSttHandshake(status, '', 'grok-com'));
        return;
      }
      this.#log.warn('the xAI speech service rejected the token', { status });
      this.#fail(
        appError(
          'auth_expired',
          `${this.#service.subject} rejected the login (HTTP ${String(status)}).`,
          'Open the Sign in window and paste a fresh xAI API key, or run `grok` in a terminal.',
        ),
      );
      return;
    }

    void this.#failUnknownHandshake(auth, request, response, status, headers);
  }

  /**
   * Drain the JSON body (the 404 for `grok-stt-2-fast` is 94 bytes) so the HUD
   * can say the model is missing instead of a generic refused-connection.
   */
  async #failUnknownHandshake(
    auth: SttConnectAuth,
    request: ClientRequest,
    response: IncomingMessage,
    status: number,
    headers: IncomingHttpHeaders,
  ): Promise<void> {
    const body = await readHttpBody(response);
    request.destroy();
    this.#socket = null;
    if (this.#terminal) return;

    this.#log.warn('unexpected handshake response', {
      status,
      headers: { ...headers },
      body,
    });
    this.#fail(errorFromSttHandshake(status, body, auth.kind));
  }

  #retryAfterRateLimit(auth: SttConnectAuth, headers: IncomingHttpHeaders): void {
    const retryAfter = parseRetryAfterMs(headers['retry-after'], this.#deps.now());

    if (this.#attempt >= RATE_LIMIT_MAX_RETRIES) {
      this.#fail(
        appError(
          'stt_rate_limited',
          `${this.#service.subject} is rate limiting this account.`,
          retryAfter === null
            ? 'Wait a few seconds and try again.'
            : `Wait about ${String(Math.ceil(retryAfter / 1000))} seconds and try again.`,
        ),
      );
      return;
    }

    // Full jitter (`src/shared/backoff.ts`), floored by any `Retry-After` the
    // server gave us — ignoring an explicit instruction is how a client earns a
    // longer ban.
    const backoff = backoffDelayMs(this.#attempt, {
      baseMs: RATE_LIMIT_BASE_MS,
      maxMs: RATE_LIMIT_MAX_MS,
      random: this.#deps.random,
    });
    const delay = Math.max(backoff, retryAfter ?? 0);

    if (delay > RATE_LIMIT_MAX_MS) {
      // Telling the user how long to wait beats holding a dead session open.
      this.#fail(
        appError(
          'stt_rate_limited',
          `${this.#service.subject} is rate limiting this account.`,
          `It asked us to wait ${String(Math.ceil(delay / 1000))} seconds. Try again after that.`,
        ),
      );
      return;
    }

    this.#attempt++;
    this.#log.info('retrying after rate limit', { attempt: this.#attempt, delayMs: delay });
    this.#arm('retry', delay, () => {
      this.#connect(auth);
    });
  }

  /* ---------------- frames ---------------- */

  #onMessage(data: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.#log.debug('ignoring a binary frame from the server');
      return;
    }

    const frame = parseServerFrame(rawToString(data));
    switch (frame.kind) {
      case 'created':
        this.#onCreated();
        return;

      case 'partial': {
        if (frame.language !== null && frame.language !== this.#detectedLanguage) {
          // Spike 1: real acoustic detection, reported on every partial and on
          // the `speech_final` frame. This is the entirety of the app's language
          // detection —  do not exist.
          this.#detectedLanguage = frame.language;
          this.#handlers.onLanguageDetected(frame.language);
        }

        const update = this.#accumulator.accept(frame);
        if (update.kind === 'none') return;
        // The first real text disarms the watchdog. Empty partials arrive first
        // (docs/spike-results.md) and deliberately do not count.
        this.#clear('noSpeech');
        if (update.kind === 'interim') {
          this.#interimWords = countWords(update.text);
          this.#handlers.onInterim(update.text);
          return;
        }
        this.#finalCount++;
        this.#onFinalDiagnostics(update.text, frame.startSec, frame.durationSec);
        this.#handlers.onFinal(update.text);
        return;
      }

      case 'done':
        this.#emitDone(frame.durationSec);
        return;

      case 'error':
        this.#fail(
          appError(
            'stt_protocol',
            `${this.#service.subject} reported an error: ${frame.message}`,
            'Try again. The audio just recorded is still in memory.',
          ),
        );
        return;

      case 'unknown':
        // `stt/types.rs` has an `Unknown` catch-all for the same reason: a new
        // frame type must not break dictation. Logged so it is not invisible —
        // spike 1 exists because the CLI's silence about unknown *fields* hid
        // the language field for the entire life of the crate.
        this.#log.debug('unmodelled server frame', { type: frame.type });
        return;

      case 'unparseable':
        this.#log.warn('unparseable server frame', { reason: frame.reason });
        return;
    }
  }

  /**
   * Counts and timings only, never text (docs/analysis-2026-11-27/02, plan
   * step 1). Words per final against the server's segment timing is how a
   * dropped stretch of speech shows up in a log, and the preview's word count
   * just before the final shows whether the re-transcription came back
   * shorter than what the user saw.
   */
  #onFinalDiagnostics(text: string, startSec: number | null, durationSec: number | null): void {
    const words = countWords(text);
    this.#wordCount += words;
    this.#log.info('final', {
      sessionId: this.#options.sessionId,
      index: this.#finalCount,
      words,
      interimWords: this.#interimWords,
      startSec,
      durationSec,
    });
    this.#interimWords = 0;
  }

  #onCreated(): void {
    if (this.#ready) return;
    this.#clear('ready');
    this.#ready = true;

    const socket = this.#socket;
    const backlog = this.#backlog;
    this.#backlog = [];
    if (socket !== null && socket.readyState === WebSocket.OPEN) {
      for (const chunk of backlog) {
        socket.send(chunk);
        this.#bytesSent += chunk.byteLength;
      }
    }

    this.#log.debug('session created; backlog flushed', {
      chunks: backlog.length,
      bufferedMs: Math.round(
        (backlog.reduce((n, c) => n + c.byteLength, 0) / BYTES_PER_SECOND) * 1000,
      ),
      dropped: this.#backlogDropped,
      readyMs: this.#deps.now() - this.#startedAt,
    });
    if (this.#backlogDropped > 0) {
      this.#log.warn('dropped pre-connect audio chunks', { dropped: this.#backlogDropped });
    }

    this.#startLiveness();
    this.#handlers.onReady();
    // A hold short enough to end during the handshake: send the end-of-turn now
    // that the audio is on its way.
    if (this.#finishRequested) this.#sendEndOfTurn();
  }

  /* ---------------- liveness ---------------- */

  /**
   * Watch for the connection disappearing without saying so.
   *
   * Armed only once the session exists: before that the handshake timeout and
   * the ready timeout cover the same ground, and pinging a socket that has not
   * finished negotiating is meaningless.
   */
  #startLiveness(): void {
    this.#lastInboundAt = this.#deps.now();
    if (this.#livenessTimer !== null) clearInterval(this.#livenessTimer);

    // Everything derives from the current timeout so that shortening it at end
    // of turn — or in a test — stays self-consistent: probe at a third of the
    // budget, and sample often enough that the deadline is not overshot.
    const timeout = this.#livenessTimeoutMs;
    const period = Math.max(20, Math.min(LIVENESS_CHECK_INTERVAL_MS, Math.floor(timeout / 4)));
    const pingAfter = Math.floor(timeout / 3);
    const stallThreshold = Math.max(LIVENESS_STALL_MS, period * LIVENESS_STALL_FACTOR);
    let lastTickAt = this.#deps.now();

    const timer = setInterval(() => {
      if (this.#terminal) return;
      const now = this.#deps.now();
      const sinceTick = now - lastTickAt;
      lastTickAt = now;

      // The process was not running (BUG-6). Everything the socket delivered
      // during the gap is still sitting in the event queue behind us, so `idle`
      // measures our absence rather than the link's silence. Re-arm and ask the
      // connection directly: the turn can only die after a full timeout of
      // silence *from here*, during which at least one explicit ping goes
      // unanswered, so a genuinely dead link is still caught one window later.
      if (sinceTick >= stallThreshold) {
        this.#log.warn('the liveness check fired late; re-arming rather than blaming the link', {
          sinceTickMs: sinceTick,
          periodMs: period,
          finished: this.#finishRequested,
        });
        this.#lastInboundAt = now;
        this.#pingNow();
        return;
      }

      const idle = now - this.#lastInboundAt;
      if (idle >= this.#livenessTimeoutMs) {
        this.#log.warn('no response from the xAI speech service; treating the link as dead', {
          idleMs: idle,
          timeoutMs: this.#livenessTimeoutMs,
          finished: this.#finishRequested,
        });
        this.#fail(
          appError(
            'stt_connect',
            `The connection to ${this.#service.object} stopped responding.`,
            'Check your network connection and try again — nothing was typed.',
          ),
        );
        return;
      }
      if (idle >= pingAfter) this.#pingNow();
    }, period);
    // `unref()` does nothing in the Electron main process, which stays alive on
    // its own — but it is not decoration either: this client also runs under
    // Vitest and in `scripts/probe-stt.ts`, both short-lived Node processes
    // where a live interval on a leaked turn would keep the process from
    // exiting. Kept for those, harmless in the app. Same for `#arm` below.
    timer.unref?.();
    this.#livenessTimer = timer;
  }

  #pingNow(): void {
    const socket = this.#socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.ping();
    } catch {
      // A socket torn down between the check and the call; the liveness timer
      // will conclude the same thing a moment later.
    }
  }

  #sendEndOfTurn(): void {
    const socket = this.#socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) return;
    // F7: give the server's VAD and decoder silence to settle the last word
    // on. Whole zero chunks, sent here and nowhere else, so the captured audio
    // and `#bytesSent` stay exactly what the microphone delivered.
    for (let i = 0; i < END_OF_TURN_PADDING_MS / CHUNK_DURATION_MS; i++) {
      socket.send(new Uint8Array(CHUNK_BYTES));
      this.#paddingBytesSent += CHUNK_BYTES;
    }
    // Spike 2 chose `audio.done`: same latency, and it is the only one that
    // yields `transcript.done` and lets the server close.
    const message = this.#options.useFinalize ? '{"type":"finalize"}' : '{"type":"audio.done"}';
    socket.send(message);
    this.#log.debug('end of turn sent', {
      message,
      audioSec: Number((this.#bytesSent / BYTES_PER_SECOND).toFixed(2)),
      paddingSec: this.#paddingSec(),
    });
  }

  #paddingSec(): number {
    return Number((this.#paddingBytesSent / BYTES_PER_SECOND).toFixed(2));
  }

  /* ---------------- termination ---------------- */

  #emitDone(durationSec: number | null): void {
    if (this.#doneEmitted || this.#terminal) return;
    this.#doneEmitted = true;
    this.#terminal = true;
    this.#clearAll();

    // : `transcript.done.duration` is free telemetry the
    // Grok CLI parses and discards. It is audio-seconds for the whole session
    // (spike 4), which is the honest number to compare against billing, and the
    // only instrumentation that can answer §9.1's cost question.
    //
    // It counts our end-of-turn padding too. The log keeps the server's figure
    // with `paddingSec` beside it (so `durationSec = sentSec + paddingSec` on a
    // lossless stream); history and stats get the user's audio only.
    const paddingSec = this.#paddingSec();
    this.#log.info('turn complete', {
      sessionId: this.#options.sessionId,
      durationSec,
      paddingSec,
      finals: this.#finalCount,
      words: this.#wordCount,
      // Preview words after the last final: text the user saw that no final
      // covers, which the state machine drops on a successful turn (F5).
      uncoveredInterimWords: this.#interimWords,
      sentSec: Number((this.#bytesSent / BYTES_PER_SECOND).toFixed(2)),
      ...(this.#boost === null ? {} : { micBoostDb: Number(this.#boost.gainDb.toFixed(1)) }),
      language: this.#detectedLanguage,
      wallMs: this.#deps.now() - this.#startedAt,
    });

    this.#handlers.onDone(
      durationSec === null ? null : Math.max(0, Number((durationSec - paddingSec).toFixed(3))),
    );
    this.#closeSocket();
  }

  #onClose(code: number, reason: string): void {
    if (this.#terminal) return;

    // `streaming.rs:206-213` treats `ConnectionClosed` and
    // `ResetWithoutClosingHandshake` as a normal end of turn. Spike 2 confirmed
    // this endpoint always closes 1006 — an abrupt reset with no handshake —
    // after `transcript.done`. Without this branch, *every* dictation would end
    // in an error toast.
    if (this.#finishRequested) {
      this.#log.debug('socket closed after end of turn (benign)', { code, reason });
      // If `transcript.done` never arrived, the turn still has to end or the
      // state machine parks in `processing` with the transcript on screen.
      this.#emitDone(null);
      return;
    }

    // Closing *before* the user let go is a different event: the network went
    // away mid-utterance. That is the one the user needs to be told about.
    this.#fail(
      appError(
        'stt_connect',
        `The connection to ${this.#service.object} dropped mid-sentence.`,
        'Check your network connection and try again — nothing was typed.',
        { code, reason },
      ),
    );
  }

  #onSocketError(error: Error): void {
    const message = error.message;
    if (/handshake has timed out/i.test(message)) {
      this.#fail(
        appError(
          'stt_connect',
          `Connecting to ${this.#service.object} timed out after ${String(Math.round(this.#deps.timeouts.connectMs / 1000))} seconds.`,
          'Check your network connection and try again.',
          error,
        ),
      );
      return;
    }
    const code = networkErrorCode(error);
    if (code !== null) {
      if (!this.#ready && this.#retryAfterNetworkError(code)) return;
      this.#failUnreachable(error);
      return;
    }
    this.#fail(
      appError(
        'stt_connect',
        `The connection to ${this.#service.object} failed.`,
        'Try again. If it keeps happening, check your network connection.',
        error,
      ),
    );
  }

  /**
   * A connect-phase network error, before the session exists: retry it while
   * the budget lasts (see `CONNECT_RETRY_BUDGET_MS`). Returns false once the
   * budget is spent, and the caller reports the error.
   */
  #retryAfterNetworkError(code: string): boolean {
    const auth = this.#auth;
    if (auth === null) return false;
    const now = this.#deps.now();
    this.#networkFailedAt ??= now;
    const delay = Math.max(
      NETWORK_RETRY_MIN_MS,
      backoffDelayMs(this.#networkRetries, {
        baseMs: NETWORK_RETRY_BASE_MS,
        maxMs: NETWORK_RETRY_MAX_MS,
        random: this.#deps.random,
      }),
    );
    if (now - this.#networkFailedAt + delay > this.#deps.timeouts.connectRetryMs) return false;

    this.#networkRetries++;
    this.#clear('ready');
    // Detach first, so the close that follows the error is not read as a drop.
    this.#closeSocket();
    this.#log.info('network error while connecting; retrying', {
      sessionId: this.#options.sessionId,
      code,
      retry: this.#networkRetries,
      delayMs: delay,
      bufferedChunks: this.#backlog.length,
    });
    this.#arm('retry', delay, () => {
      this.#connect(auth);
    });
    return true;
  }

  #failUnreachable(cause: Error | null): void {
    this.#fail(
      appError(
        'stt_connect',
        `Grok Dictate could not reach ${this.#service.object}.`,
        'Check your network connection and try again — nothing was typed.',
        cause ?? undefined,
      ),
    );
  }

  #fail(error: AppError): void {
    if (this.#terminal) return;
    this.#terminal = true;
    this.#clearAll();
    this.#backlog = [];
    this.#log.warn('turn failed', {
      sessionId: this.#options.sessionId,
      code: error.code,
      sentSec: Number((this.#bytesSent / BYTES_PER_SECOND).toFixed(2)),
      ...(this.#networkRetries > 0 ? { networkRetries: this.#networkRetries } : {}),
    });
    this.#closeSocket();
    this.#handlers.onError(error);
  }

  #closeSocket(): void {
    const socket = this.#socket;
    this.#socket = null;
    if (socket === null) return;
    try {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1000);
        // A server that ignores the close handshake would otherwise keep the
        // handle alive; the spikes show this one resets without one anyway.
        setTimeout(() => {
          socket.terminate();
        }, 1000).unref();
      }
    } catch {
      socket.terminate();
    }
  }

  /* ---------------- timers ---------------- */

  #arm(name: TimerName, ms: number, fn: () => void): void {
    this.#clear(name);
    const timer = setTimeout(() => {
      this.#timers.delete(name);
      fn();
    }, ms);
    timer.unref?.();
    this.#timers.set(name, timer);
  }

  #clear(name: TimerName): void {
    const timer = this.#timers.get(name);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(name);
    }
  }

  #clearAll(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    if (this.#livenessTimer !== null) {
      clearInterval(this.#livenessTimer);
      this.#livenessTimer = null;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function bearerConnectHeaders(bearer: Bearer): Record<string, string> {
  return {
    Authorization: `Bearer ${bearer.token}`,
    // Attribution only; the connection is fully authorised without these
    // (`streaming.rs:49-55`).
    'x-grok-client-identifier': 'grok-dictate',
    'User-Agent': 'grok-dictate/0.1',
  };
}

function grokComConnectHeaders(cookieHeader: string): Record<string, string> {
  return {
    Cookie: `${cookieHeader}`,
    Origin: GROK_COM_ORIGIN,
    Referer: `${GROK_COM_ORIGIN}/`,
    'User-Agent': GROK_COM_USER_AGENT,
  };
}

/**
 * The retryable network code behind a socket error, or null. `ws` re-emits the
 * request's own error, so `code` is usually set; a reset mid-handshake reads
 * "socket hang up" and carries `ECONNRESET` only there.
 */
function networkErrorCode(error: Error): string | null {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined && RETRYABLE_NETWORK_CODES.includes(code)) return code;
  return RETRYABLE_NETWORK_CODES.find((known) => error.message.includes(known)) ?? null;
}

/** Whitespace-separated words. A count for the log; the text itself never is. */
function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

const HANDSHAKE_BODY_MAX_BYTES = 4_096;
const HANDSHAKE_BODY_TIMEOUT_MS = 500;

function readHttpBody(response: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, HANDSHAKE_BODY_TIMEOUT_MS);
    timer.unref?.();
    response.on('data', (chunk: Buffer) => {
      if (size >= HANDSHAKE_BODY_MAX_BYTES) return;
      const take = chunk.subarray(0, HANDSHAKE_BODY_MAX_BYTES - size);
      chunks.push(take);
      size += take.length;
    });
    response.on('end', finish);
    response.on('error', finish);
    response.resume();
  });
}

/** `Retry-After` is either delta-seconds or an HTTP-date (RFC 9110 §10.2.3). */
export function parseRetryAfterMs(
  value: string | string[] | undefined,
  nowMs: number,
): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined || raw.trim().length === 0) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}
