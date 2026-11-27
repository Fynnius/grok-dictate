/**
 * Automatic gain for the audio sent to the speech server: a small cousin of
 * Chromium's `autoGainControl`.
 *
 * Why: native capture sends the raw built-in microphone, and the analysed
 * takes sat at about −37 to −41 dBFS of speech — 10–15 dB below what an AGC'd
 * browser stream delivers. The grok.com transport uses the website's
 * `vad_threshold` of 0.3, a value tuned for that browser stream, so quiet words
 * are the first the server's gate drops
 * (docs/analysis-2026-11-27/02-audio-truncation.md F3).
 *
 * What it does, per 10 ms frame of 16-bit mono PCM:
 *
 * - Frames louder than `SPEECH_FLOOR_DBFS` update a smoothed speech level.
 *   Quieter frames — room tone, pauses — never move the gain, so silence is
 *   not pumped up between words.
 * - The gain heads for `TARGET_DBFS − speechLevel`, clamped to
 *   `0 … MAX_GAIN_DB`. It never attenuates: a loud microphone passes through.
 * - It rises slowly and falls fast, and a frame whose peak would clip gets
 *   less gain on the spot, so loud syllables are not distorted.
 * - The gain is interpolated across each frame, so steps are inaudible.
 *
 * The level bars, the silence gate, the no-speech check and the saved
 * recording all keep the raw signal; only the bytes on the wire are boosted.
 *
 * **Chosen, not measured:** the target, floor, ceiling and rates are ordinary
 * AGC values, not tuned against the server. `scripts/probe-stt.ts --mic-boost`
 * replays saved takes with this applied, for the A/B.
 */

/** 10 ms at 16 kHz. */
const FRAME_SAMPLES = 160;
const FRAME_SEC = FRAME_SAMPLES / 16_000;

/** Where a typical AGC'd speech stream sits. */
export const TARGET_DBFS = -22;
/** Raw frames below this are not speech for the level estimate. */
export const SPEECH_FLOOR_DBFS = -55;
/** The most boost ever applied. Also bounds how far room tone rises. */
export const MAX_GAIN_DB = 20;
/** Where a fresh app starts, before it has heard any speech. */
export const INITIAL_GAIN_DB = 10;

/** Smoothing of the speech level: about half a second of speech. */
const LEVEL_TAU_SEC = 0.5;
const RISE_DB_PER_SEC = 10;
const FALL_DB_PER_SEC = 40;
/** Leave headroom below full scale. */
const PEAK_CEILING = 0.89; // −1 dBFS

const LEVEL_ALPHA = 1 - Math.exp(-FRAME_SEC / LEVEL_TAU_SEC);

const dbToLinear = (db: number): number => 10 ** (db / 20);
const linearToDb = (value: number): number => 20 * Math.log10(Math.max(value, 1e-9));

export class MicBoost {
  #gainDb: number;
  #speechDb: number | null = null;
  /** Linear gain at the end of the last frame, so the next one ramps from it. */
  #appliedLinear: number;
  /** Samples of an incomplete frame, carried to the next chunk. */
  #carry: number[] = [];

  constructor(initialGainDb = INITIAL_GAIN_DB) {
    this.#gainDb = Math.min(Math.max(initialGainDb, 0), MAX_GAIN_DB);
    this.#appliedLinear = dbToLinear(this.#gainDb);
  }

  /** The gain the next frame heads for, in dB. Carried across turns by the caller. */
  get gainDb(): number {
    return this.#gainDb;
  }

  /**
   * Boost one chunk of 16-bit little-endian mono PCM. Returns a new buffer of
   * the same length; the input is not modified.
   *
   * Frames are 10 ms, and a chunk that is not a whole number of frames carries
   * its tail into the decision for the next one — but every sample of *this*
   * chunk is still returned now, at the current gain, so nothing is delayed.
   */
  process(pcm: Uint8Array): Uint8Array {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = Math.floor(pcm.byteLength / 2);
    const out = new Uint8Array(pcm.byteLength);
    const outView = new DataView(out.buffer);

    let index = 0;
    while (index < count) {
      const take = Math.min(FRAME_SAMPLES - this.#carry.length, count - index);
      const frame: number[] = [];
      for (let i = 0; i < take; i++) frame.push(view.getInt16((index + i) * 2, true) / 32768);

      const decided = [...this.#carry, ...frame];
      const whole = decided.length === FRAME_SAMPLES;
      const end = whole ? this.#decide(decided) : this.#appliedLinear;
      // Rise gradually across the frame, but drop at once: a falling gain is
      // either the limiter or a loud stretch, and ramping down from the old,
      // higher gain is exactly what would clip its first samples.
      const start = Math.min(this.#appliedLinear, end);

      for (let i = 0; i < take; i++) {
        const gain = start + ((end - start) * (i + 1)) / take;
        const sample = Math.max(-1, Math.min(1, frame[i]! * gain));
        outView.setInt16((index + i) * 2, Math.round(sample * 32767), true);
      }
      this.#appliedLinear = end;
      this.#carry = whole ? [] : decided;
      index += take;
    }
    // An odd trailing byte cannot be a sample; pass it through untouched.
    if (pcm.byteLength % 2 === 1) out[pcm.byteLength - 1] = pcm[pcm.byteLength - 1]!;
    return out;
  }

  /** Update the level and gain from one whole frame; return the linear gain to end it on. */
  #decide(frame: readonly number[]): number {
    let sumSquares = 0;
    let peak = 0;
    for (const sample of frame) {
      sumSquares += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    const frameDb = linearToDb(Math.sqrt(sumSquares / frame.length));

    if (frameDb > SPEECH_FLOOR_DBFS) {
      this.#speechDb =
        this.#speechDb === null
          ? frameDb
          : this.#speechDb + LEVEL_ALPHA * (frameDb - this.#speechDb);
      const wanted = Math.min(Math.max(TARGET_DBFS - this.#speechDb, 0), MAX_GAIN_DB);
      const step =
        wanted > this.#gainDb ? RISE_DB_PER_SEC * FRAME_SEC : FALL_DB_PER_SEC * FRAME_SEC;
      this.#gainDb += Math.max(-step, Math.min(step, wanted - this.#gainDb));
    }

    // A syllable that would clip gets less gain now, and the gain remembers it.
    let linear = dbToLinear(this.#gainDb);
    if (peak * linear > PEAK_CEILING) {
      linear = PEAK_CEILING / peak;
      this.#gainDb = Math.max(0, linearToDb(linear));
    }
    return linear;
  }
}
