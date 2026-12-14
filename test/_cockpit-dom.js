// The whole cockpit (App + store) in happy-dom, against a fake host: `fetch` answers from `host.replies` and records
// every write, the WebSocket is driven by `host.push`. Only for a file that runs in its own process (inFreshProcess):
// the store, the prefs and React keep module state that the other files of the run would inherit.
import { test, expect } from 'bun:test';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (p) => path.join(ROOT, 'web/src', p);
const mod = (p) => path.join(ROOT, 'web/node_modules', p);

// True in the child. In the parent it registers the one test that relays the child's verdict.
export function inFreshProcess(url, name) {
  const file = fileURLToPath(url);
  if (process.env.COCKPIT_DOM_CHILD === file) return true;
  test(`${name} (runs in a fresh bun process)`, () => {
    const r = spawnSync('bun', ['test', file], { cwd: ROOT, env: { ...process.env, COCKPIT_DOM_CHILD: file }, encoding: 'utf8', timeout: 120_000 });
    if (r.status !== 0) console.error(`${r.stdout}\n${r.stderr}`);
    expect(r.status).toBe(0);
  }, 130_000);
  return false;
}

export async function cockpit() {
  const { Window } = await import(mod('happy-dom/lib/index.js'));
  const w = new Window({ url: 'http://host.test/', width: 1280, height: 800, settings: { disableIframePageLoading: true } });
  // happy-dom fires `hashchange` from pushState and replaceState. A browser does not, and the cockpit relies on that.
  const silent = new Set();
  w.addEventListener('hashchange', (e) => { if (silent.delete(e.newURL)) e.stopImmediatePropagation(); });
  for (const name of ['pushState', 'replaceState']) {
    const real = w.history[name].bind(w.history);
    w.history[name] = (...a) => { const was = w.location.hash; real(...a); if (w.location.hash !== was) silent.add(w.location.href); };
  }
  const media = { desktop: true, subs: new Set() };
  const mem = new Map();
  const host = { calls: [], replies: {}, socket: null };
  const body = (u) => {
    const key = Object.keys(host.replies).filter((k) => u.startsWith(`/__api${k}`)).sort((a, b) => b.length - a.length)[0];
    return key ? host.replies[key] : {};
  };
  const globals = {
    window: globalThis,
    document: w.document,
    navigator: { language: 'en-US', userAgent: 'test', platform: 'test' },
    location: w.location,
    history: w.history,
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) },
    sessionStorage: w.sessionStorage,
    matchMedia: (q) => ({
      get matches() { return /min-width: 768px/.test(q) ? media.desktop : false; },
      addEventListener: (_e, fn) => media.subs.add(fn),
      removeEventListener: (_e, fn) => media.subs.delete(fn),
    }),
    fetch: async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      const sent = init.body ? JSON.parse(init.body) : undefined;
      host.calls.push({ method, path: u.replace('/__api', ''), body: sent });
      const reply = body(u);
      return { ok: true, status: 200, url: u, headers: { get: () => 'application/json' }, json: async () => reply, text: async () => JSON.stringify(reply) };
    },
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      binaryType = '';
      protocol = '';
      onopen = null;
      onclose = null;
      onerror = null;
      onmessage = null;
      constructor(url) { if (/\/__ws/.test(url)) host.socket = this; }
      send() {}
      close() {}
    },
    getComputedStyle: w.getComputedStyle.bind(w),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    addEventListener: (...a) => w.addEventListener(...a),
    removeEventListener: (...a) => w.removeEventListener(...a),
    dispatchEvent: (e) => w.dispatchEvent(e),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const k of ['HTMLElement', 'HTMLIFrameElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLFormElement', 'SVGElement', 'Element', 'Node', 'NodeFilter', 'DocumentFragment', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'DOMRect', 'CSS'])
    if (w[k]) globals[k] = w[k];
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });

  // happy-dom has no layout. Every box is 100px high at the top of the page, so clientY is also the percentage that
  // the rail's drop zones are measured in.
  w.Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 200, bottom: 100, width: 200, height: 100, x: 0, y: 0 });
  host.scrolled = [];
  w.Element.prototype.scrollIntoView = function scrollIntoView() { host.scrolled.push(this); };
  w.Element.prototype.hasPointerCapture = () => false;
  w.Element.prototype.releasePointerCapture = () => {};

  const React = (await import(mod('react/index.js'))).default;
  const { act } = React;
  const { createRoot } = await import(mod('react-dom/client.js'));
  const store = await import(web('lib/store.js'));
  const prefs = await import(web('lib/prefs.js'));
  const { UiProvider } = await import(web('components/ui/direction.jsx'));
  const { default: App } = await import(web('App.jsx'));
  const side = await import(web('lib/side.js'));

  Object.assign(host.replies, {
    '/auth/me': { user: 'tester', authMode: 'off', hasAdmin: false, oidc: null },
    '/folders': [], '/agents': { agents: [] }, '/accounts': { activeId: null, accounts: [] }, '/extensions': { extensions: [] },
    '/health': { sessions: [], waiting: [] }, '/config': { effectiveDefaultEngine: 'claude' }, '/models': { models: [] }, '/skills': { skills: [] },
    '/screen/status': { available: false }, '/onboarding/wizard': { done: true }, '/sessions': [], '/usage': { available: false },
  });

  const settle = (ms = 5) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  let root = null;
  let mount = null;
  const page = {
    host,
    store,
    prefs,
    settle,
    act,
    $: (sel) => document.querySelector(sel),
    $$: (sel) => [...document.querySelectorAll(sel)],
    push: async (msg) => { await act(async () => { host.socket.onmessage({ data: JSON.stringify(msg) }); }); await settle(); },
    pushState: (state) => page.push({ type: 'state', sessions: [], folders: [], listeners: [], triggers: [], pending: [], queue: { autoplay: false, maxConcurrent: 3 }, ...state }),
    pushSession: (session) => page.push({ type: 'session-updated', session }),
    // Every write since the last `forget()`.
    writes: () => host.calls.filter((c) => c.method !== 'GET'),
    forget: () => { host.calls.length = 0; host.scrolled.length = 0; },
    async open({ hash = '', desktop = true, ...state } = {}) {
      if (root) await act(async () => root.unmount());
      mount?.remove();
      media.desktop = desktop;
      prefs.setPrefs({ language: 'en' });
      side.setSide({ open: null, sessions: {}, cards: {}, drag: null, sheet: false, asked: null, reveal: null, full: {} });
      w.history.replaceState(null, '', `/${hash}`);
      if (!host.socket) { await store.afterLogin(); host.socket.onopen?.(); }
      // A replay keeps the archived sessions it does not list, so drop the ones of the test before.
      for (const s of store.getState().sessions) await page.push({ type: 'session-deleted', id: s.id });
      await store.loadAgents();
      await store.loadHealth();
      await store.loadConfig();
      await page.pushState(state);
      mount = document.createElement('div');
      document.body.appendChild(mount);
      root = createRoot(mount);
      await act(async () => root.render(React.createElement(UiProvider, null, React.createElement(App))));
      await settle(20);
      page.forget();
    },
    async fire(el, type, init = {}) {
      const { dataTransfer, ...rest } = init;
      const Ev = /^key/.test(type) ? w.KeyboardEvent : /^pointer/.test(type) ? w.PointerEvent : /^(click|mouse|contextmenu)/.test(type) ? w.MouseEvent : w.Event;
      const e = new Ev(type, { bubbles: true, cancelable: true, button: 0, ...rest });
      for (const [k, v] of Object.entries(rest)) if (e[k] !== v) Object.defineProperty(e, k, { value: v });
      if (dataTransfer) Object.defineProperty(e, 'dataTransfer', { value: dataTransfer });
      await act(async () => { el.dispatchEvent(e); });
      await settle();
      return e;
    },
    click: (el) => page.fire(el, 'click'),
    // Radix menus open on pointerdown, not on click.
    async menu(trigger) { await page.fire(trigger, 'pointerdown', { pointerType: 'mouse', ctrlKey: false }); },
    async type(input, value) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
      });
      await settle();
    },
    async hash(h) { await act(async () => { w.history.replaceState(null, '', h); w.dispatchEvent(new w.Event('hashchange')); }); await settle(); },
    async command(type, detail) { await act(async () => { w.dispatchEvent(new w.CustomEvent(type, { detail })); }); await settle(); },
  };
  return page;
}
