// Changes tab view preferences and the guide layout:
//   · the split/inline diff layout and the guide/files view persist in the prefs store (localStorage), across sessions
//   · with an explanation, the file list and the detail pane regroup into one scroll: each feature's write-up, then its
//     files' diffs, then "Other files"; a file two features list renders once and the later feature links to it
//   · without an explanation the layout is the one-file-at-a-time view
// happy-dom + real react-dom/client, fetch stubbed.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolate } from './_isolate.js';
isolate();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = (p) => path.join(ROOT, 'web/src', p);

let React, act, createRoot, prefs, ChangesTab, mem;
const h = (...a) => React.createElement(...a);
let origFetch;
let diffGets = [];
const scrolled = [];

const FILES = [
  { path: 'src/a.js', status: 'M', additions: 1, deletions: 1 },
  { path: 'src/b.js', status: 'A', additions: 1, deletions: 0 },
  { path: 'src/c.js', status: 'M', additions: 1, deletions: 1 },
];
const DIFF = (p) => [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, '@@ -1,2 +1,2 @@', ' keep', `-old ${p}`, `+new ${p}`].join('\n');
const EXPL = {
  mode: 'uncommitted',
  generatedAt: '2026-12-01T10:00:00Z',
  files: [{ path: 'src/a.js', summary: 'A summary' }],
  features: [
    { title: 'Feature One', summary: 'First write-up', files: ['src/b.js', 'src/a.js'] },
    { title: 'Feature Two', summary: 'Second write-up', files: ['src/a.js'] },
  ],
};

function json(url, body) {
  return { ok: true, status: 200, url, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => 'application/json' } };
}

beforeAll(async () => {
  mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '', search: '' };
  globalThis.navigator = { language: 'en-US', userAgent: 'test' };
  globalThis.matchMedia = (q) => ({ matches: /min-width/.test(q), addEventListener() {}, removeEventListener() {} });
  globalThis.WebSocket = class { close() {} };
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url), 'http://host.test');
    if (u.pathname.endsWith('/changes/diff')) {
      diffGets.push(u.searchParams.get('path'));
      return json(String(url), { diff: DIFF(u.searchParams.get('path')) });
    }
    if (u.pathname.endsWith('/changes')) return json(String(url), { worktree: '/w', branch: 'b', files: FILES });
    return json(String(url), { error: 'n/a' });
  };
  const { Window } = await import(path.join(ROOT, 'web/node_modules/happy-dom/lib/index.js'));
  const w = new Window();
  w.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.getAttribute('data-guide-file') || `feature:${this.getAttribute('data-guide-feature')}`); };
  globalThis.document = w.document;
  globalThis.HTMLElement = w.HTMLElement;
  globalThis.HTMLIFrameElement = w.HTMLIFrameElement;
  globalThis.Node = w.Node;
  globalThis.Event = w.Event;
  globalThis.KeyboardEvent = w.KeyboardEvent;
  globalThis.CustomEvent = w.CustomEvent;
  globalThis.getComputedStyle = w.getComputedStyle.bind(w);
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.addEventListener = (...a) => w.addEventListener(...a);
  globalThis.removeEventListener = (...a) => w.removeEventListener(...a);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = (await import(path.join(ROOT, 'web/node_modules/react/index.js'))).default;
  ({ act } = await import(path.join(ROOT, 'web/node_modules/react/index.js')));
  ({ createRoot } = await import(path.join(ROOT, 'web/node_modules/react-dom/client.js')));
  prefs = await import(web('lib/prefs.js'));
  prefs.setPrefs({ language: 'en' });
  ({ default: ChangesTab } = await import(web('components/ChangesTab.jsx')));
});
afterAll(() => {
  if (origFetch) globalThis.fetch = origFetch;
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function mount(session) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(h(ChangesTab, { session, active: true })));
  await settle();
  await settle();
  return { host, unmount: () => act(async () => root.unmount()) };
}
const session = (id, withExpl) => ({ id, metadata: {}, ...(withExpl ? { changesExplanations: { uncommitted: EXPL } } : {}) });
const order = (host) =>
  [...host.querySelectorAll('[data-changes-guide] [data-guide-feature], [data-changes-guide] [data-guide-file], [data-changes-guide] [data-guide-rest]')].map((el) =>
    el.hasAttribute('data-guide-rest') ? 'rest' : el.getAttribute('data-guide-file') || `feature:${el.getAttribute('data-guide-feature')}`);
const saved = () => JSON.parse(mem.get('arigami-prefs') || '{}');

test('prefs: the diff layout and the changes view are sanitized and persisted', () => {
  prefs.setPrefs({ changesDiffLayout: 'bogus', changesView: 'bogus' });
  expect(prefs.getPrefs()).toMatchObject({ changesDiffLayout: '', changesView: 'guide' });
  prefs.setPrefs({ changesDiffLayout: 'inline', changesView: 'files' });
  expect(saved()).toMatchObject({ changesDiffLayout: 'inline', changesView: 'files' });
  prefs.setPrefs({ changesDiffLayout: '', changesView: 'guide' });
});

test('with an explanation: one scroll of feature write-ups, each followed by its files, then the other files', async () => {
  diffGets = [];
  const { host, unmount } = await mount(session('sess_g1', true));
  expect(host.querySelector('[data-changes-guide]')).not.toBeNull();
  expect(order(host)).toEqual(['feature:0', 'src/b.js', 'src/a.js', 'feature:1', 'rest', 'src/c.js']);
  // a file two features list renders once; the later feature links to it
  const second = host.querySelector('[data-guide-feature="1"]');
  expect(second.textContent).toContain('shown under “Feature One”');
  expect(host.querySelectorAll('[data-guide-file="src/a.js"]').length).toBe(1);
  // every file's diff and its explanation render in the scroll
  for (const f of FILES) expect(host.querySelector(`[data-guide-file="${f.path}"]`).textContent).toContain(`new ${f.path}`);
  expect(host.querySelector('[data-guide-file="src/a.js"]').textContent).toContain('A summary');
  expect(diffGets.sort()).toEqual(['src/a.js', 'src/b.js', 'src/c.js']);
  // the rail nests the same grouping
  const rail = host.querySelector('[data-changes-lists="guide"]');
  expect(rail.textContent).toContain('Other files');
  // jump-to-file scrolls the guide to that file, the shared-file link scrolls to where it renders
  scrolled.length = 0;
  await act(async () => { rail.querySelector('[data-file-row="src/c.js"]').click(); });
  await act(async () => { [...second.querySelectorAll('button')].find((b) => b.textContent.includes('src/a.js')).click(); });
  expect(scrolled).toEqual(['src/c.js', 'src/a.js']);
  await unmount();
});

test('the files view and the diff layout persist and apply to another session', async () => {
  prefs.setPrefs({ changesView: 'files', changesDiffLayout: 'inline' });
  const { host, unmount } = await mount(session('sess_g2', true));
  expect(host.querySelector('[data-changes-guide]')).toBeNull();
  expect(host.querySelector('[data-file-bar]')).not.toBeNull();
  expect(host.querySelector('[data-changes-lists=""]')).not.toBeNull();
  expect(host.querySelector('.grid-cols-2')).toBeNull(); // inline, not split
  expect(host.querySelector('[data-changes-view] [data-state="active"]').textContent).toBe('Files');
  expect(host.querySelector('[data-diff-layout] [data-state="active"]').textContent).toBe('inline');
  await unmount();
  prefs.setPrefs({ changesView: 'guide', changesDiffLayout: '' });
});

test('without an explanation the one-file view stays, with no guide toggle', async () => {
  const { host, unmount } = await mount(session('sess_g3', false));
  expect(host.querySelector('[data-changes-guide]')).toBeNull();
  expect(host.querySelector('[data-changes-view]')).toBeNull();
  expect(host.querySelector('[data-changes-lists=""]')).not.toBeNull();
  expect(host.querySelector('[data-file-bar]').textContent).toContain('src/a.js');
  expect(host.querySelector('.grid-cols-2')).not.toBeNull(); // desktop default: split
  await unmount();
});

test('the guide counts only the files of a feature that are in this diff', async () => {
  const stale = { ...EXPL, features: [{ title: 'Moved away', summary: 'x', files: ['src/gone.js', 'src/also-gone.js'] }, { title: 'Here', summary: 'y', files: ['src/b.js', 'src/gone.js'] }] };
  const { host, unmount } = await mount({ id: 'sess_g4', metadata: {}, changesExplanations: { uncommitted: stale } });
  const rows = [...host.querySelectorAll('[data-changes-lists="guide"] button')].filter((b) => !b.hasAttribute('data-file-row')).map((b) => b.textContent);
  expect(rows).toEqual(['Moved away0 files', 'Here1 files']);
  await unmount();
});
