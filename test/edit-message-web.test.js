// The cockpit's side of an edit (web/src/components/EditMessage.jsx, the `rewind` event in web/src/lib/store.js).
import { test, expect, beforeAll } from 'bun:test';
import path from 'node:path';
import { inFreshProcess } from './_cockpit-dom.js';

if (inFreshProcess(import.meta.url, 'editing a message in the cockpit')) {
  const ROOT = path.resolve(import.meta.dir, '..');
  const web = (p) => path.join(ROOT, 'web/src', p);
  let React, render, prefs, E, store;
  let socket = null;
  let page = null; // what GET /chat?limit answers: a function that may wait
  const h = (...a) => React.createElement(...a);

  beforeAll(async () => {
    const mem = new Map();
    globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
    globalThis.window = globalThis;
    globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '', protocol: 'http:', host: 'host.test' };
    globalThis.document = {
      documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, classList: { add() {}, remove() {} }, dir: 'ltr' },
      body: {}, querySelector: () => null, addEventListener() {}, removeEventListener() {},
    };
    globalThis.navigator = { language: 'en-US', userAgent: 'test' };
    globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    globalThis.WebSocket = class { constructor() { socket = this; } close() {} };
    globalThis.fetch = async (url) => {
      const u = String(url);
      const body = u.includes('/auth/me') ? { user: 'tester', authMode: 'off' } : u.includes('/chat?limit') ? await page() : /\/(sessions|folders|agents)\b/.test(u) ? [] : {};
      return { ok: true, status: 200, url: u, json: async () => body, text: async () => JSON.stringify(body) };
    };
    React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
    ({ renderToStaticMarkup: render } = await import(path.join(ROOT, 'web/node_modules/react-dom/server.js')));
    prefs = await import(web('lib/prefs.js'));
    E = await import(web('components/EditMessage.jsx'));
    store = await import(web('lib/store.js'));
    prefs.setPrefs({ language: 'en' });
  });

  const tick = () => new Promise((r) => setTimeout(r, 15));
  const ev = (seq, kind, text) => ({ id: `e${seq}`, seq, ts: seq, kind, text });
  const push = (event) => socket.onmessage({ data: JSON.stringify({ type: 'chat:s', event }) });
  const shown = () => store.getState().chats.s.map((e) => e.text);
  const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const nothing = { files: [], commits: [], sent: [], outside: [], sessions: [], helpers: [], processes: [], stops: [] };

  test('a rewind takes the old answers off the screen at once, reads the chat again, and keeps what arrives meanwhile', async () => {
    page = async () => ({ events: [ev(1, 'user', 'one'), ev(2, 'assistant-text', '1'), ev(3, 'user', 'two'), ev(4, 'assistant-text', '2')], hasMore: false, oldestSeq: 1 });
    await store.afterLogin();
    socket.onopen?.();
    await store.loadChat('s');
    expect(shown()).toEqual(['one', '1', 'two', '2']);

    let answer;
    page = () => new Promise((r) => { answer = r; });
    push({ ...ev(5, 'rewind'), toSeq: 2, of: 3, version: 2 });
    expect(shown()).toEqual(['one', '1']);
    push(ev(6, 'user', 'two again'));
    await tick();
    push(ev(7, 'assistant-text', 'new'));
    answer({ events: [ev(1, 'user', 'one'), ev(2, 'assistant-text', '1'), { ...ev(6, 'user', 'two again'), versions: { of: 3, version: 2, count: 2 } }], hasMore: false, oldestSeq: 1 });
    await tick();
    expect(shown()).toEqual(['one', '1', 'two again', 'new']);
    expect(store.getState().chats.s[2].versions.count).toBe(2);
  });

  test('two rewinds in a row: the last one decides, whatever answer comes first', async () => {
    const answers = [];
    page = () => new Promise((r) => answers.push(r));
    push({ ...ev(8, 'rewind'), toSeq: 4, of: 3, version: 1 });
    push({ ...ev(9, 'rewind'), toSeq: 7, of: 3, version: 2 });
    await tick();
    answers[0]({ events: [ev(1, 'user', 'one'), ev(3, 'user', 'two')], hasMore: false, oldestSeq: 1 });
    await tick();
    answers[1]({ events: [ev(1, 'user', 'one'), ev(6, 'user', 'two again')], hasMore: false, oldestSeq: 1 });
    await tick();
    expect(shown()).toEqual(['one', 'two again']);
  });

  test('the list says what was really done, what people outside see first, and that nothing was done when nothing was', () => {
    const list = (o) => text(render(h(E.Happened, { happened: { ...nothing, ...o } })));
    expect(list({})).toBe('Nothing else was done since this message.');
    const full = list({ files: ['a', 'b', 'c', 'd'], commits: ['1234567 round'], sent: ['slack to Dana'], sessions: [{ id: 'x', title: 'child' }], stops: ['npm run dev'] });
    expect(full).toMatch(/A message was sent : slack to Dana .*One commit : 1234567 round .*4 files changed : a , b , c … .*A session was started : child .*Show all .*A background command stops: npm run dev/);
    expect(full).not.toContain('helper');
  });

  test('only an edited message has the version buttons, only the owner\'s own message can be edited', () => {
    const RowAction = ({ label }) => h('button', null, label);
    const versions = (event, o) => render(h(E.Versions, { sessionId: 's', event, ...o }));
    expect(versions({ seq: 3 })).toBe('');
    const v = versions({ seq: 3, versions: { of: 3, version: 2, count: 2 } });
    expect(text(v)).toBe('2/2');
    expect(v.match(/<button[^>]*>/g).map((b) => b.includes('disabled=""'))).toEqual([false, true]);
    expect(versions({ seq: 3, versions: { of: 3, version: 1, count: 2 } }, { busy: true }).match(/disabled=""/g)).toHaveLength(2);
    const actions = (event) => text(render(h(E.MessageActions, { sessionId: 's', event, RowAction, onEdit() {} })));
    expect(actions({ seq: 3 })).toBe('Edit and continue from here New session from here');
    expect(actions({ seq: 3, notOwner: true })).toBe('');
  });

  test('both languages have every text, with the same placeholders', async () => {
    const [en, he] = await Promise.all(['en', 'he'].map(async (l) => (await import(web(`locales/${l}/chat.js`))).strings));
    const keys = Object.keys(en).filter((k) => /^chat\.(edit|version|fork)/.test(k));
    expect(keys.length).toBeGreaterThan(40);
    const holes = (s) => [...new Set(s.match(/\{\w+\}/g) || [])].sort();
    for (const k of keys) expect([k, holes(he[k] || '')]).toEqual([k, holes(en[k])]);
  });
}
