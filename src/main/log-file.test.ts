import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LogRecord } from '@shared/logger.js';
import { FLUSH_INTERVAL_MS, fileSink, logFilePath, LOG_MAX_BYTES } from './log-file.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grok-log-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RECORD = { ts: '', level: 'info' as const, scope: 'app', msg: 'x' };

/** A record and the line the logger would hand the sink for it. */
function entry(msg: string, ts: string, level: LogRecord['level'] = 'info'): [string, LogRecord] {
  const record: LogRecord = { ts, level, scope: 'audio', msg, fields: { text: msg } };
  return [JSON.stringify(record), record];
}

function lines(dir: string): Record<string, unknown>[] {
  if (!existsSync(logFilePath(dir))) return [];
  return readFileSync(logFilePath(dir), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('fileSink', () => {
  it('creates the logs directory and appends one line per record', () => {
    const dir = join(tempDir(), 'nested', 'logs');
    const sink = fileSink(dir);
    sink('{"msg":"one"}', { ...RECORD, msg: 'one' });
    sink('{"msg":"two"}', { ...RECORD, msg: 'two' });
    sink.flush();
    expect(readFileSync(logFilePath(dir), 'utf8')).toBe('{"msg":"one"}\n{"msg":"two"}\n');
  });

  it('rotates one generation once the file is large', () => {
    const dir = tempDir();
    writeFileSync(logFilePath(dir), 'x'.repeat(LOG_MAX_BYTES + 1));
    const sink = fileSink(dir);
    sink('{"msg":"fresh"}', RECORD);
    sink.flush();

    expect(readFileSync(logFilePath(dir), 'utf8')).toBe('{"msg":"fresh"}\n');
    // The interesting event is usually just before the user noticed, which may
    // be before the current file started — hence keeping one generation.
    expect(existsSync(`${logFilePath(dir)}.1`)).toBe(true);
  });

  it('never throws, whatever the filesystem does', () => {
    // An unwritable logs directory is not a reason to refuse to dictate.
    const sink = fileSink('/dev/null/not-a-directory');
    expect(() => sink('{"msg":"x"}', RECORD)).not.toThrow();
    expect(() => sink.flush()).not.toThrow();
  });

  it('writes exactly the line it is given, which is already redacted', () => {
    // `src/shared/logger.ts` hands sinks text that has been through
    // `serialiseRedacted`, and offers no way to see a raw record. The sink
    // must not reconstruct anything of its own.
    const dir = tempDir();
    const sink = fileSink(dir);
    sink('{"msg":"Bearer [REDACTED]"}', RECORD);
    sink.flush();
    expect(readFileSync(logFilePath(dir), 'utf8')).toBe('{"msg":"Bearer [REDACTED]"}\n');
  });
});

describe('fileSink buffering', () => {
  it('writes nothing per line, then everything at once after the flush interval', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir();
    const sink = fileSink(dir);
    sink(...entry('one', '2026-11-27T10:00:00.000Z'));
    sink(...entry('two', '2026-11-27T10:00:00.010Z'));
    expect(lines(dir)).toEqual([]);

    vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
    expect(lines(dir).map((line) => line['msg'])).toEqual(['one', 'two']);
  });

  it('writes an error at once, with everything queued before it', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = tempDir();
    const sink = fileSink(dir);
    sink(...entry('before', '2026-11-27T10:00:00.000Z'));
    sink(...entry('it broke', '2026-11-27T10:00:00.010Z', 'error'));
    expect(lines(dir).map((line) => line['msg'])).toEqual(['before', 'it broke']);
  });
});

describe('fileSink repeats', () => {
  it('counts identical consecutive lines and says so before the next different one', () => {
    const dir = tempDir();
    const sink = fileSink(dir);
    sink(...entry('spam', '2026-11-27T10:00:00.000Z'));
    sink(...entry('spam', '2026-11-27T10:00:00.200Z'));
    sink(...entry('spam', '2026-11-27T10:00:00.400Z'));
    sink(...entry('spam', '2026-11-27T10:00:00.600Z'));
    sink(...entry('different', '2026-11-27T10:00:01.000Z'));
    sink.flush();

    expect(lines(dir)).toEqual([
      expect.objectContaining({ msg: 'spam', ts: '2026-11-27T10:00:00.000Z' }),
      {
        ts: '2026-11-27T10:00:00.600Z',
        level: 'info',
        scope: 'audio',
        msg: 'previous line repeated ×3',
        fields: { times: 3, from: '2026-11-27T10:00:00.200Z' },
      },
      expect.objectContaining({ msg: 'different' }),
    ]);
  });

  it('does not merge lines whose fields differ', () => {
    const dir = tempDir();
    const sink = fileSink(dir);
    const [, a] = entry('same message', '2026-11-27T10:00:00.000Z');
    const b: LogRecord = { ...a, ts: '2026-11-27T10:00:00.100Z', fields: { text: 'other' } };
    sink(JSON.stringify(a), a);
    sink(JSON.stringify(b), b);
    sink.flush();
    expect(lines(dir)).toHaveLength(2);
  });

  it('closes a run of repeats at quit', () => {
    const dir = tempDir();
    const sink = fileSink(dir);
    sink(...entry('spam', '2026-11-27T10:00:00.000Z'));
    sink(...entry('spam', '2026-11-27T10:00:00.200Z'));
    sink.flush();
    expect(lines(dir).map((line) => line['msg'])).toEqual(['spam', 'previous line repeated ×1']);
  });

  it('summarises a long run once a minute instead of only at its end', () => {
    const dir = tempDir();
    const sink = fileSink(dir);
    const start = Date.parse('2026-11-27T10:00:00.000Z');
    // Five a second for 90 s, the rate one capture stderr message reached.
    for (let ms = 0; ms <= 90_000; ms += 200) {
      sink(...entry('spam', new Date(start + ms).toISOString()));
    }
    sink.flush();
    const written = lines(dir);
    expect(written.map((line) => line['msg'])).toEqual([
      'spam',
      'previous line repeated ×301',
      'previous line repeated ×149',
    ]);
  });
});
