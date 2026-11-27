import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '@shared/logger.js';
import {
  CHROME_CANDIDATES,
  CHROME_PROFILE_DIR_NAME,
  ChromePasskeySignIn,
  cdpCookieToRecord,
  chromeProfileDir,
  cookieBelongsToGrok,
  findChromeBinary,
} from './chrome-passkey.js';
import type { GrokComSession } from './grok-com.js';

describe('findChromeBinary', () => {
  it('returns the first candidate that exists', () => {
    const path = findChromeBinary((candidate) => candidate.includes('Brave'));
    expect(path).toBe('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  });

  it('returns null when none exist', () => {
    expect(findChromeBinary(() => false)).toBeNull();
  });

  it('lists Chrome before Edge and Brave', () => {
    expect(CHROME_CANDIDATES[0]).toContain('Google Chrome.app');
  });
});

describe('cookieBelongsToGrok', () => {
  it('accepts grok.com and x.ai, including a leading dot', () => {
    expect(cookieBelongsToGrok('grok.com')).toBe(true);
    expect(cookieBelongsToGrok('.grok.com')).toBe(true);
    expect(cookieBelongsToGrok('accounts.x.ai')).toBe(true);
    expect(cookieBelongsToGrok('x.ai')).toBe(true);
  });

  it('rejects unrelated hosts', () => {
    expect(cookieBelongsToGrok('google.com')).toBe(false);
    expect(cookieBelongsToGrok('notgrok.com')).toBe(false);
  });
});

describe('cdpCookieToRecord', () => {
  it('keeps a grok.com session cookie and drops others', () => {
    const grok = cdpCookieToRecord({
      name: 'sso-rw',
      value: 'fake',
      domain: '.grok.com',
      path: '/',
      secure: true,
      httpOnly: true,
      session: true,
      expires: -1,
    });
    expect(grok).toEqual({
      name: 'sso-rw',
      value: 'fake',
      domain: '.grok.com',
      path: '/',
      secure: true,
      httpOnly: true,
    });

    expect(
      cdpCookieToRecord({
        name: 'NID',
        value: 'nope',
        domain: '.google.com',
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        expires: 1_700_000_000,
      }),
    ).toBeNull();
  });
});

describe('chromeProfileDir — the path handed to a recursive delete', () => {
  it('is the fixed name directly inside the app data directory', () => {
    expect(chromeProfileDir('/data/app')).toBe(`/data/app/${CHROME_PROFILE_DIR_NAME}`);
    expect(chromeProfileDir('/data/app/')).toBe(`/data/app/${CHROME_PROFILE_DIR_NAME}`);
    expect(chromeProfileDir('/data/other/../app')).toBe(`/data/app/${CHROME_PROFILE_DIR_NAME}`);
  });

  it('refuses an empty, relative or root app data directory', () => {
    expect(chromeProfileDir('')).toBeNull();
    expect(chromeProfileDir('relative/app')).toBeNull();
    expect(chromeProfileDir('/')).toBeNull();
    expect(chromeProfileDir('/..')).toBeNull();
  });
});

describe('ChromePasskeySignIn.removeProfile', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function signIn(userDataDir: string): ChromePasskeySignIn {
    return new ChromePasskeySignIn({
      logger: createLogger('test'),
      grokCom: {} as GrokComSession,
      userDataDir,
    });
  }

  it('deletes the profile and nothing next to it', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'grok-passkey-'));
    dirs.push(userData);
    const profile = join(userData, CHROME_PROFILE_DIR_NAME);
    mkdirSync(join(profile, 'Default'), { recursive: true });
    writeFileSync(join(profile, 'Default', 'Cookies'), 'x');
    writeFileSync(join(userData, 'config.json'), '{}');
    mkdirSync(join(userData, 'Partitions'));

    await signIn(userData).removeProfile();

    expect(existsSync(profile)).toBe(false);
    expect(existsSync(join(userData, 'config.json'))).toBe(true);
    expect(existsSync(join(userData, 'Partitions'))).toBe(true);
  });

  it('is a quiet no-op when there is no profile', async () => {
    const userData = mkdtempSync(join(tmpdir(), 'grok-passkey-'));
    dirs.push(userData);
    await expect(signIn(userData).removeProfile()).resolves.toBeUndefined();
    expect(existsSync(userData)).toBe(true);
  });
});
