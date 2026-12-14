// The engine part of the composer's menu and the chat line (web/src/components/EngineSwitch.jsx).
import { test, expect, beforeAll } from 'bun:test';
import path from 'node:path';
import { isolate } from './_isolate.js';
isolate();

const ROOT = path.resolve(import.meta.dir, '..');
const web = (p) => path.join(ROOT, 'web/src', p);
let React, render, prefs, i18n, E;
const h = (...a) => React.createElement(...a);

beforeAll(async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '' };
  globalThis.document = {
    documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, classList: { add() {}, remove() {} }, dir: 'ltr' },
    body: {}, querySelector: () => null, addEventListener() {}, removeEventListener() {},
  };
  globalThis.navigator = { language: 'en-US', userAgent: 'test' };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.WebSocket = class { close() {} };
  React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
  ({ renderToStaticMarkup: render } = await import(path.join(ROOT, 'web/node_modules/react-dom/server.js')));
  prefs = await import(web('lib/prefs.js'));
  i18n = await import(web('lib/i18n.js'));
  E = await import(web('components/EngineSwitch.jsx'));
  prefs.setPrefs({ language: 'en' });
});

const session = { id: 's', engine: 'claude', bg: [] };
const info = (codex, blocked = null) => ({ lastTurns: 6, blocked, engines: [{ engine: 'claude', status: 'current' }, { engine: 'codex', ...codex }, { engine: 'gemini', status: 'not-connected', code: 'not-connected' }] });
const step = (engine, i, s = session) => render(h(E.EngineSwitchStep, { session: s, info: i, engine, onClose() {} }));
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/[⁦-⁩]/g, '').replace(/&#x27;/g, "'");

test('every engine is in the menu, and one that cannot be used now says why', () => {
  const soon = new Date(Date.now() + 2 * 3600e3 + 30e3).toISOString();
  const rows = E.engineOptionsFor(session, info({ status: 'no-quota', resetAt: soon }), i18n.t);
  expect(rows.map((r) => [r.value, r.selected])).toEqual([['claude', true], ['codex', false], ['gemini', false]]);
  expect(rows[1].desc).toMatch(/Out of quota\. Resets in 2h/);
  expect(rows[2].desc).toBe('Not connected');
  expect(E.engineOptionsFor(session, null, i18n.t).map((r) => r.value)).toEqual(['claude', 'codex', 'gemini']); // before the host answered
});

test('the confirmation says what goes over and what stays behind', () => {
  const first = text(step('codex', info({ status: 'ready' })));
  expect(first).toContain('A summary of the conversation and the last 6 messages go over');
  expect(first).toContain('Old images and the hidden reasoning');
  expect(text(step('codex', info({ status: 'ready', returns: true })))).toContain('gets only what it missed');
  expect(text(step('codex', info({ status: 'ready' }), { ...session, bg: [{ status: 'running' }, { status: 'exited' }] }))).toContain('will stop: 1.');
});

test('no engine is a dead end: connect it, move without quota, or read what to do first', () => {
  const connect = step('gemini', info({ status: 'ready' }));
  expect(connect).toContain('data-engine-connect');
  expect(connect).not.toContain('data-engine-confirm');
  const quota = step('codex', info({ status: 'no-quota', resetAt: null }));
  expect(quota).toContain('data-engine-quota');
  expect(quota).toContain('data-engine-confirm');
  const busy = step('codex', info({ status: 'ready' }, { code: 'working' }));
  expect(busy).toContain('data-engine-refused="working"');
  expect(busy).not.toContain('data-engine-confirm');
  expect(text(step('gemini', { ...info({ status: 'ready' }), engines: [{ engine: 'gemini', status: 'refused', code: 'restricted' }] }))).toContain('It stays on Claude Code');
});

test('the chat line names the engine and what went over', () => {
  const line = (e) => text(render(h(E.EngineSwitchLine, { event: { kind: 'engine-switch', from: 'claude', to: 'codex', ...e } }))).replace(/\s+/g, ' ').trim();
  expect(line({ summary: true, lastTurns: 6 })).toBe('Continuing with Codex · a summary and the last 6 messages went over');
  expect(line({ summary: false, lastTurns: 2 })).toBe('Continuing with Codex · the whole conversation went over');
  expect(line({ returns: true, lastTurns: 1 })).toBe('Continuing with Codex · what it missed was added');
  expect(line({ lastTurns: 0 })).toBe('Continuing with Codex');
});

test('both languages have every text of the menu, with the same placeholders', async () => {
  const [en, he] = await Promise.all(['en', 'he'].map(async (l) => ({ ...(await import(web(`locales/${l}/rail.js`))).strings, ...(await import(web(`locales/${l}/chat.js`))).strings })));
  const keys = Object.keys(en).filter((k) => /^(rail\.engine|chat\.engineSwitch)/.test(k));
  expect(keys.length).toBeGreaterThan(25);
  const holes = (s) => [...new Set(s.match(/\{\w+\}/g) || [])].sort();
  for (const k of keys) expect([k, holes(he[k] || '')]).toEqual([k, holes(en[k])]);
});
