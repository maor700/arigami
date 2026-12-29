import { afterAll, beforeEach, expect, test } from 'bun:test';
import { addLayer, onLayerEntry } from '../web/src/lib/backLayer.js';

const realWindow = globalThis.window;
afterAll(() => { globalThis.window = realWindow; });

let entries; let at; let pop; const open = new Set();
const page = () => entries[at].hash;
const wait = () => new Promise((r) => setTimeout(r, 15));
const moveTo = (n) => setTimeout(() => { at = n; pop?.(); }, 1);
const back = async () => { moveTo(at - 1); await wait(); };
function show(name) {
  const remove = addLayer(() => hide());
  const hide = () => { if (open.delete(name)) remove(); };
  open.add(name);
  return hide;
}
/** What App.jsx does when another page opens. */
const go = (hash) => {
  if (!onLayerEntry()) at += 1;
  entries = [...entries.slice(0, at), { hash, state: null }];
};

beforeEach(async () => {
  await wait();
  open.clear();
  entries = [{ hash: '#/session/old', state: null }, { hash: '#/session/one', state: null }];
  at = 1;
  globalThis.window = {
    addEventListener: (_e, fn) => { pop = fn; },
    removeEventListener() {},
    location: { get hash() { return page(); } },
    history: {
      get state() { return entries[at].state; },
      pushState: (state, _t, hash = page()) => { entries = [...entries.slice(0, at + 1), { hash, state }]; at += 1; },
      replaceState: (state, _t, hash = page()) => { entries[at] = { hash, state }; },
      go: (n) => moveTo(at + n),
    },
  };
});

test('Back closes the layer on top, one at a time, and only then leaves the page', async () => {
  show('drawer'); await wait();
  show('dialog'); await wait();
  await back();
  expect([...open]).toEqual(['drawer']);
  await back();
  expect([...open]).toEqual([]);
  expect(page()).toBe('#/session/one');
  await back();
  expect(page()).toBe('#/session/old');
});

test('a layer closed on the screen leaves no extra step', async () => {
  const hide = show('drawer'); await wait();
  hide(); await wait();
  expect(at).toBe(1);
  await back();
  expect(page()).toBe('#/session/old');
});

test('a page opened from a layer comes right after the page below it', async () => {
  const hide = show('drawer'); await wait();
  go('#/session/two'); hide(); await wait();
  expect(entries.map((e) => e.hash)).toEqual(['#/session/old', '#/session/one', '#/session/two']);
  await back();
  expect(page()).toBe('#/session/one');
});

test('one layer that replaces another still closes with one Back', async () => {
  const hide = show('drawer'); await wait();
  hide(); show('dialog'); await wait();
  await back();
  expect([...open]).toEqual([]);
  expect(page()).toBe('#/session/one');
});

test('a tab opened from inside the layer stays open after the layer closes', async () => {
  const hide = show('sheet'); await wait();
  window.history.replaceState(window.history.state, '', '#/session/one/tab/x');
  hide(); await wait();
  expect(at).toBe(1);
  expect(page()).toBe('#/session/one/tab/x');
});
