// Small repairs of the screens: one check for each rule that a later change could undo without a visible sign.
import { expect, test } from 'bun:test';
import { capText } from '../web/src/lib/capText.js';
import { errText } from '../web/src/lib/errors.js';
import { hiddenInSimple } from '../web/src/lib/chatMode.js';
import { readdirSync } from 'node:fs';
import { en as coreEn } from '../web/src/locales/en.js';
import { he as coreHe } from '../web/src/locales/he.js';

async function whole(core, lang) {
  const dir = new URL(`../web/src/locales/${lang}/`, import.meta.url);
  const parts = await Promise.all(readdirSync(dir).map((f) => import(new URL(f, dir).href)));
  return Object.assign({ ...core }, ...parts.map((m) => m.strings));
}
const en = await whole(coreEn, 'en');
const he = await whole(coreHe, 'he');
const t = (key, vars = {}) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, v), en[key] ?? key);

test('a connection row never repeats the English text of the host', () => {
  const detail = 'not connected — authorize Linear once';
  expect(capText({ id: 'mcp:linear', ok: false, detail, data: {} }, t)).toBe('');
  expect(capText({ id: 'mcp:linear', ok: false, detail, data: { stale: true } }, t)).toBe(en['agent.conn.stale']);
  expect(capText({ id: 'codex', ok: false, detail, data: { cli: false } }, t)).toBe(en['agent.conn.noCli']);
  expect(capText({ id: 'identity', ok: true, detail: 'signed in as a@example.com', data: { email: 'a@example.com' } }, t)).toBe('a@example.com');
  expect(capText({ id: 'mcp:linear', ok: true, detail, data: { heldBy: 'engine', engines: ['claude'] } }, t)).toContain('claude');
});

test('a request that got no answer says so in words, in every browser', () => {
  for (const message of ['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed']) expect(errText(new TypeError(message))).not.toContain(message);
  expect(errText(new Error('Failed to fetch VAPID key'))).toBe('Failed to fetch VAPID key');
});

test('the receipt of a request to an agent stays in the Simple view', () => {
  expect(hiddenInSimple({ kind: 'delegated' })).toBe(false);
});

test('no text shows markdown stars', () => {
  for (const dict of [en, he]) for (const [key, text] of Object.entries(dict)) if (typeof text === 'string' && /\*\*[^*\s][^*]*\*\*/.test(text)) throw new Error(`${key}: ${text}`);
});
