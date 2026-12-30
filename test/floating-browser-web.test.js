// The small live view of an agent's browser over the chat: when it is shown, where it sits, and that a hidden browser
// is always visible somewhere in the cockpit.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { cornerAt, floats, siteOf } from '../web/src/lib/floatBrowser.js';

const read = (f) => fs.readFileSync(path.join(import.meta.dir, '..', 'web/src', f), 'utf8');

test('it is shown while the browser is open, once', () => {
  const browser = { open: true, hidden: true, windowed: false, at: 1 };
  expect(floats({ on: true, browser })).toBe(true);
  expect(floats({ on: true, browser: { ...browser, hidden: false } })).toBe(true); // on the session's own desktop
  expect(floats({ on: true, browser: { ...browser, hidden: false, windowed: true } })).toBe(false); // on the owner's screen already
  expect(floats({ on: true, browser: { ...browser, open: false } })).toBe(false);
  expect(floats({ on: true, browser: undefined })).toBe(false);
  expect(floats({ on: true, browser, closed: true })).toBe(false);
  expect(floats({ on: true, browser, elsewhere: true })).toBe(false);
  expect(floats({ on: false, browser })).toBe(false);
});

test('it goes to the nearest corner, in either direction of the page', () => {
  const area = { width: 1000, height: 800 };
  expect(cornerAt({ ...area, x: 900, y: 700, rtl: false })).toBe('bottom-end');
  expect(cornerAt({ ...area, x: 900, y: 700, rtl: true })).toBe('bottom-start');
  expect(cornerAt({ ...area, x: 100, y: 100, rtl: true })).toBe('top-end');
  expect(cornerAt({ ...area, x: 100, y: 100, rtl: false })).toBe('top-start');
});

test('its name is the site', () => {
  expect(siteOf('https://www.example.com/a?b')).toBe('example.com');
  expect(siteOf('about:blank')).toBe('');
  expect(siteOf(undefined)).toBe('');
});

test('a hidden browser has a machine card too, and a take-over has the browser buttons it lacks', () => {
  expect(read('components/side/cards.jsx')).toContain('!!browser?.open');
  expect(read('components/ScreenModal.jsx')).toContain('<BrowserBar');
});
