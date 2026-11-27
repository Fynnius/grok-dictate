import { describe, expect, it } from 'vitest';
import { INITIAL_GAIN_DB, MAX_GAIN_DB, MicBoost, TARGET_DBFS } from './mic-boost.js';

/** 16-bit LE PCM of a 200 Hz sine at `dbfs` RMS, `ms` long, at 16 kHz. */
function sine(dbfs: number, ms: number): Uint8Array {
  const samples = (16_000 * ms) / 1000;
  const amplitude = Math.SQRT2 * 10 ** (dbfs / 20);
  const out = new Uint8Array(samples * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(
      i * 2,
      Math.round(amplitude * Math.sin((2 * Math.PI * 200 * i) / 16_000) * 32767),
      true,
    );
  }
  return out;
}

function rmsDb(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sum = 0;
  const n = pcm.byteLength / 2;
  for (let i = 0; i < n; i++) sum += (view.getInt16(i * 2, true) / 32768) ** 2;
  return 20 * Math.log10(Math.sqrt(sum / n));
}

function peak(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let max = 0;
  for (let i = 0; i < pcm.byteLength / 2; i++)
    max = Math.max(max, Math.abs(view.getInt16(i * 2, true)));
  return max / 32767;
}

/** Feed `pcm` in 100 ms chunks, as capture delivers it; return the last chunk out. */
function feed(boost: MicBoost, pcm: Uint8Array): Uint8Array {
  let last: Uint8Array = new Uint8Array();
  for (let offset = 0; offset < pcm.byteLength; offset += 3200) {
    last = boost.process(pcm.subarray(offset, offset + 3200));
  }
  return last;
}

describe('MicBoost', () => {
  it('brings quiet speech up towards the target', () => {
    const boost = new MicBoost();
    const out = feed(boost, sine(-40, 5_000));
    expect(rmsDb(out)).toBeGreaterThan(TARGET_DBFS - 3);
    expect(rmsDb(out)).toBeLessThan(TARGET_DBFS + 3);
  });

  it('never boosts by more than the ceiling', () => {
    const boost = new MicBoost();
    feed(boost, sine(-52, 10_000));
    expect(boost.gainDb).toBeLessThanOrEqual(MAX_GAIN_DB);
    expect(boost.gainDb).toBeCloseTo(MAX_GAIN_DB, 0);
  });

  it('never attenuates a loud microphone, and keeps it below clipping', () => {
    const boost = new MicBoost();
    const out = feed(boost, sine(-6, 3_000));
    expect(boost.gainDb).toBeGreaterThanOrEqual(0);
    expect(peak(out)).toBeLessThan(0.9);
    expect(rmsDb(out)).toBeGreaterThan(-8);
  });

  it('does not chase room tone between words', () => {
    const boost = new MicBoost();
    feed(boost, sine(-70, 5_000));
    expect(boost.gainDb).toBe(INITIAL_GAIN_DB);
  });

  it('leaves digital silence silent', () => {
    const out = new MicBoost().process(new Uint8Array(3200));
    expect(out.every((byte) => byte === 0)).toBe(true);
  });

  it('returns a buffer of the same length and does not touch the input', () => {
    const input = sine(-40, 100);
    const copy = input.slice();
    const out = new MicBoost().process(input);
    expect(out.byteLength).toBe(input.byteLength);
    expect(input).toEqual(copy);
  });

  it('handles chunks that are not whole frames', () => {
    const boost = new MicBoost();
    const pcm = sine(-40, 1_000);
    let total = 0;
    for (let offset = 0; offset < pcm.byteLength; offset += 250) {
      total += boost.process(pcm.subarray(offset, offset + 250)).byteLength;
    }
    expect(total).toBe(pcm.byteLength);
    expect(boost.gainDb).toBeGreaterThan(INITIAL_GAIN_DB);
  });

  it('starts from a carried-over gain', () => {
    expect(new MicBoost(14).gainDb).toBe(14);
    expect(new MicBoost(99).gainDb).toBe(MAX_GAIN_DB);
  });
});
