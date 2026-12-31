// A session's browser on the owner's own computer runs with no window: the picture follows its front tab, the owner
// drives it, boxes nobody can see are answered, and the idle closer still sees that nobody uses it.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { answerFor } from '../server/lib/hidden-dialogs.js';
import { webAddress } from '../server/screencast.js';

const chrome = ['google-chrome', 'chromium', 'chromium-browser'].map((b) => Bun.which(b)).find(Boolean) || process.env.CHROME_BIN;

test('boxes: an alert and a "leave this page?" are accepted, a question only when asked to', () => {
  expect(['alert', 'beforeunload', 'confirm', 'prompt'].map((t) => answerFor(t, false))).toEqual([true, true, false, false]);
  expect(answerFor('confirm', true)).toBe(true);
});

test('the address line takes web addresses only', () => {
  expect(webAddress('example.com/a')).toBe('https://example.com/a');
  expect(webAddress('localhost:3000')).toBe('http://localhost:3000/');
  expect(webAddress('http://a.test')).toBe('http://a.test/');
  for (const bad of ['', 'two words', 'file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', null]) expect(webAddress(bad)).toBeNull();
});

test.skipIf(!chrome)('a hidden browser, end to end', () => {
  const dir = tmpDir('arigami-hb-');
  // As on macOS and Windows: no virtual desktop, and config.json says so.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ screen: { enabled: false } }));
  const r = spawnSync(process.execPath, [path.join(import.meta.dir, '_hidden-browser.ts')], {
    cwd: path.join(import.meta.dir, '..'),
    env: { ...process.env, ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_WA_AUTOSTART: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_SCREEN_ENABLED: undefined, ARIGAMI_SCREEN_DRIVER: 'native-window', ARIGAMI_BROWSER_IDLE_MS: '2500', CHROME_BIN: chrome!, CHROME_NO_SANDBOX: '1', TMPDIR: '/tmp' },
    encoding: 'utf8',
    timeout: 80_000,
  });
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`no result: ${r.stdout.slice(-1500)}\n${r.stderr.slice(-1500)}`);
  const o = JSON.parse(line.slice(7));
  if (process.env.SHOW) console.log(JSON.stringify(o, null, 1));
  expect(o.error).toBeUndefined();
  expect(o.desktopOn).toBe(false);
  expect(o.shot).toBe(true);
  expect(o.args).toContain('--headless=new');
  expect(o.opened).toMatchObject({ ok: true, hidden: true });
  expect(o.state).toMatchObject({ open: true, hidden: true, windowed: false });
  expect(o.frame).toMatchObject({ width: 1280 });
  expect(o.page.title).toBe('one');
  expect(o.typed).toBe('hello'); // the owner's click and keys reach the page
  expect(o.alert.dialogs).toEqual([{ type: 'alert', message: 'hi', answer: 'accepted' }]);
  expect(o.confirmNo).toEqual({ dialogs: [{ type: 'confirm', message: 'sure?', answer: 'dismissed' }], said: false });
  expect(o.confirmYes).toEqual({ dialogs: [{ type: 'confirm', message: 'sure?', answer: 'accepted' }], said: true });
  expect(o.newTab).toBe('two'); // the picture went after the link into its new tab …
  expect(o.closedTab).toBe('one'); // … and back when that closed
  expect(o.went).toBe('three');
  expect(o.back).toBe('one');
  expect(o.idle).toEqual({ whileUsed: true, after: false, told: true, socketClosed: true });
}, 90_000);
