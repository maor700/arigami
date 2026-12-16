// Settings › Accounts, the Codex (and Gemini) browser sign-in card: the sign-in page opens ONCE per sign-in,
// even when the address arrives only on a later poll, and the card does not show a fake address as a value.
// happy-dom + real react-dom/client, fetch stubbed.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolate } from './_isolate.js';
isolate();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (p) => path.join(ROOT, 'web/src', p);
const AUTH_URL = 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=s1';

let React, act, createRoot, Accounts, prefs;
const h = (...a) => React.createElement(...a);
const roots = [];
const opened = [];
let reply = () => ({});

beforeAll(async () => {
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '', search: '' };
  globalThis.navigator = { language: 'en-US', userAgent: 'test' };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.WebSocket = class { close() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  globalThis.open = (url) => { opened.push(url); return null; };
  globalThis.fetch = async (url, init = {}) => {
    const body = reply(String(url).replace(/^.*\/__api/, ''), init.method || 'GET', init.body ? JSON.parse(init.body) : null);
    return { ok: true, status: 200, url: String(url), json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => 'application/json' } };
  };
  const { Window } = await import(path.join(ROOT, 'web/node_modules/happy-dom/lib/index.js'));
  const w = new Window();
  for (const k of ['document', 'HTMLElement', 'HTMLIFrameElement', 'Node', 'Event', 'KeyboardEvent', 'CustomEvent']) globalThis[k] = k === 'document' ? w.document : w[k];
  globalThis.getComputedStyle = w.getComputedStyle.bind(w);
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.addEventListener = (...a) => w.addEventListener(...a);
  globalThis.removeEventListener = (...a) => w.removeEventListener(...a);
  globalThis.dispatchEvent = (e) => w.dispatchEvent(e);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
  ({ act } = await import(path.join(ROOT, 'web/node_modules/react/index.js')));
  ({ createRoot } = await import(path.join(ROOT, 'web/node_modules/react-dom/client.js')));
  prefs = await import(web('lib/prefs.js'));
  prefs.setPrefs({ language: 'en' });
  ({ default: Accounts } = await import(web('components/settings/Accounts.jsx')));
});
afterAll(async () => {
  for (const root of roots) { try { await act(async () => root.unmount()); } catch {} }
});

const wait = (ms) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function mount() {
  // A card left by a failed test would keep polling into this one.
  while (roots.length) { const r = roots.pop(); await act(async () => r.unmount()); }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(h(Accounts, { initialAdd: true, footer: false })));
  host.unmount = () => act(async () => root.unmount());
  return host;
}
const click = (el) => act(async () => { el.click(); await new Promise((r) => setTimeout(r, 20)); });

test('codex: the sign-in page opens once, when its address arrives on a later poll', async () => {
  opened.length = 0;
  // The host answers the start before codex printed the address (an older host, or the CLI still installing).
  reply = (p, m) => {
    if (p === '/accounts/login/start' && m === 'POST') return { id: 'cdx_1', provider: 'codex', state: 'starting', url: null };
    if (p.startsWith('/accounts/login/status')) return { id: 'cdx_1', provider: 'codex', state: 'awaiting', url: AUTH_URL, needsCode: true };
    if (p === '/accounts') return { accounts: [] };
    return {};
  };
  const host = await mount();
  await click(host.querySelector('[data-provider-choice="codex"]'));
  await click(host.querySelector('[data-auth-browser]'));
  // three poll ticks (one every 2 s)
  await wait(4600);
  expect(host.querySelector('[data-login-flow="codex"]')?.getAttribute('data-state')).toBe('awaiting');
  expect(opened).toEqual([AUTH_URL]);
  // the field is empty, and its placeholder is not an address someone could take for a value
  const field = host.querySelector('[data-codex-callback]');
  expect(field.value).toBe('');
  expect(field.getAttribute('placeholder')).not.toMatch(/^https?:/);
  await host.unmount();
}, 15_000);

test('codex: an address in the start answer opens at once, and the polls do not open it again', async () => {
  opened.length = 0;
  reply = (p, m) => {
    if (p === '/accounts/login/start' && m === 'POST') return { id: 'cdx_2', provider: 'codex', state: 'awaiting', url: AUTH_URL };
    if (p.startsWith('/accounts/login/status')) return { id: 'cdx_2', provider: 'codex', state: 'awaiting', url: AUTH_URL, needsCode: true };
    if (p === '/accounts') return { accounts: [] };
    return {};
  };
  const host = await mount();
  await click(host.querySelector('[data-provider-choice="codex"]'));
  await click(host.querySelector('[data-auth-browser]'));
  await wait(4600);
  expect(opened).toEqual([AUTH_URL]);
  await host.unmount();
}, 15_000);
