// Platform-bugs fix: Chrome/Chromium binary lookup (server/lib/platform.ts),
// shared by lib/chrome.ts's chromeBin() (the actual launch) and
// onboarding.ts's chromeVersionSync() (the health-check probe). Before this,
// chromeBin() was a hardcoded `CHROME_BIN || 'google-chrome'` — nonexistent on
// macOS/Windows — and onboarding.ts had its own separate (Linux-only) probe
// list. Pure functions, no side effects: safe to import directly (no
// runInChild isolation needed, unlike config.js/state.js).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromeCandidates, findChromeBin, unshim } from '../server/lib/platform.ts';
import { tmpDir } from './_tmp.js';

test('chromeCandidates: CHROME_BIN then ARIGAMI_CHROME_BIN always come first, on every platform', () => {
  const env = { CHROME_BIN: '/custom/chrome', ARIGAMI_CHROME_BIN: '/other/chrome' };
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const c = chromeCandidates(env, platform);
    expect(c[0]).toBe('/custom/chrome');
    expect(c[1]).toBe('/other/chrome');
  }
});

test('chromeCandidates: linux keeps the exact pre-existing order (google-chrome before the rest)', () => {
  expect(chromeCandidates({}, 'linux')).toEqual(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
});

test('chromeCandidates: darwin tries the /Applications bundle, then falls back to PATH names', () => {
  const c = chromeCandidates({}, 'darwin');
  expect(c[0]).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  expect(c).toContain('google-chrome');
  expect(c).toContain('chromium');
});

test('chromeCandidates: win32 tries Program Files locations, then bare "chrome"/"chromium"', () => {
  const c = chromeCandidates({}, 'win32');
  expect(c).toContain('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  expect(c).toContain('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
  expect(c[c.length - 2]).toBe('chrome');
  expect(c[c.length - 1]).toBe('chromium');
});

test('findChromeBin: resolves an absolute CHROME_BIN override that exists on disk', () => {
  const dir = tmpDir('arigami-chrome-');
  const fake = path.join(dir, 'my-chrome');
  fs.writeFileSync(fake, '#!/bin/sh\n');
  expect(findChromeBin({ CHROME_BIN: fake }, 'linux')).toBe(fake);
});

test('findChromeBin: an absolute candidate that does not exist is skipped, not returned', () => {
  const missing = '/definitely/does/not/exist/chrome-binary';
  // No PATH names will match a random nonsense platform's list either, once
  // the absolute override is confirmed skipped.
  expect(findChromeBin({ CHROME_BIN: missing, PATH: '' }, 'darwin')).not.toBe(missing);
});

test('findChromeBin: falls through in order — a missing CHROME_BIN does not block ARIGAMI_CHROME_BIN', () => {
  const dir = tmpDir('arigami-chrome-');
  const fake = path.join(dir, 'fallback-chrome');
  fs.writeFileSync(fake, '#!/bin/sh\n');
  const found = findChromeBin({ CHROME_BIN: '/nope/nope/nope', ARIGAMI_CHROME_BIN: fake }, 'linux');
  expect(found).toBe(fake);
});

test('findChromeBin: returns null when nothing on the platform matches and PATH is empty', () => {
  expect(findChromeBin({ PATH: '' }, 'win32')).toBeNull();
});

test('unshim: an npm .cmd shim answers the .exe that it starts, everything else stays as it is', () => {
  const dir = tmpDir('arigami-shim-');
  const target = ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'];
  const cmd = path.join(dir, 'claude.cmd');
  const shim = (line: string) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n${line}\r\n`;
  fs.writeFileSync(cmd, shim(`"%dp0%\\${target.join('\\')}"   %*`));
  expect(unshim(cmd)).toBe(cmd); // the target is not there
  fs.mkdirSync(path.join(dir, ...target.slice(0, -1)), { recursive: true });
  fs.writeFileSync(path.join(dir, ...target), '');
  expect(unshim(cmd)).toBe(path.join(dir, ...target));
  fs.writeFileSync(cmd, shim('"%_prog%"  "%dp0%\\node_modules\\x\\cli.js" %*')); // a script that needs node
  expect(unshim(cmd)).toBe(cmd);
  expect(unshim('/usr/bin/claude')).toBe('/usr/bin/claude');
});
