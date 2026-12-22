// What a move in the list sends to the host (rail/moves.js), and the row layout of the prefs (lib/rowLayout.js).
import { test, expect, describe, beforeAll } from 'bun:test';
import path from 'node:path';
import { isolate } from './_isolate.js';
isolate();

const web = (p) => path.join(import.meta.dir, '..', 'web/src', p);
let L, M, R;
beforeAll(async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.document = { documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, dir: 'ltr' }, body: {}, querySelector: () => null, addEventListener() {}, removeEventListener() {} };
  globalThis.WebSocket = class { close() {} };
  globalThis.location = { origin: 'http://host.test', port: '', pathname: '/', hash: '' };
  globalThis.navigator = { language: 'en-US', userAgent: 'test' };
  L = await import(web('components/rail/layout.js'));
  M = await import(web('components/rail/moves.js'));
  R = await import(web('lib/rowLayout.js'));
});

const S = (id) => ({ type: 'session', id });
const F = (id) => ({ type: 'folder', id });
const sections = [{ id: 'first', name: '' }, { id: 'sec_b', name: 'Later' }, { id: 'team', system: 'team' }];
const layout = () => L.railLayout(
  [{ id: 'a', sortOrder: 0 }, { id: 'b', sortOrder: 1 }, { id: 'c', sectionId: 'sec_b', sortOrder: 0 }, { id: 'k1', folderId: 'f1', sortOrder: 0 }, { id: 'k2', folderId: 'f1', sortOrder: 1 }, { id: 'gone', sectionId: 'sec_deleted', sortOrder: 9 }],
  [{ id: 'f1', name: 'F', sortOrder: 2, sectionId: 'first' }],
  sections,
);

describe('the layout', () => {
  test('sections in order, items by sortOrder, an unknown section is the first', () => {
    const l = layout();
    expect(l.ownSections.map((s) => s.id)).toEqual(['first', 'sec_b']);
    expect(l.items.get('first').map((x) => x.id)).toEqual(['a', 'b', 'f1', 'gone']);
    expect(l.items.get('sec_b').map((x) => x.id)).toEqual(['c']);
    expect(L.inOrder(l).map((s) => s.id)).toEqual(['a', 'b', 'k1', 'k2', 'gone', 'c']);
  });
  test('the next session that waits goes down the list and starts again at the top', () => {
    const waiting = { sessionState: { state: 'ask' } };
    const sessions = [{ id: 'a', sortOrder: 0, ...waiting }, { id: 'b', sortOrder: 1 }, { id: 'k2', folderId: 'f1', ...waiting }, { id: 'c', sectionId: 'sec_b', ...waiting }, { id: 'home', metadata: { agentHome: true }, ...waiting }];
    const state = { sessions, folders: [{ id: 'f1', name: 'F', sortOrder: 2 }], sections };
    expect(L.nextWaiting(state, 'a').id).toBe('k2');
    expect(L.nextWaiting(state, 'k2').id).toBe('c');
    expect(L.nextWaiting(state, 'c').id).toBe('a');
    expect(L.nextWaiting({ ...state, sessions: [sessions[0]] }, 'a')).toBeNull();
    // the host says what waits, also for an open sign-in card
    expect(L.nextWaiting({ ...state, sessions: [sessions[0], { id: 'b', claude: { state: 'awaiting-input' } }, { id: 'v', sortOrder: 5, sessionState: { state: 'approve', reason: 'sign-in' } }] }, 'a').id).toBe('v');
  });
  test('the repository: a worktree says its repository, a folder of the host or of the session says nothing', () => {
    const cfg = { defaultCwd: '/work', reposDir: '/work/repos' };
    expect(L.repoOf({ cwd: '/work/repos/acme-web-wt-fix-1', metadata: {} }, cfg)).toBe('acme-web');
    expect(L.repoOf({ cwd: '/x', metadata: { repo: '/work/repos/billing-api' } }, cfg)).toBe('billing-api');
    expect(L.repoOf({ cwd: '/work', metadata: {} }, cfg)).toBe('');
    expect(L.repoOf({ id: 'sess_1', cwd: '/data/sess_1', metadata: {} }, cfg)).toBe('');
    expect(L.repoOf({ cwd: '/home/dana', metadata: {} }, cfg)).toBe('');
  });
});

describe('moves', () => {
  test('beside an item, into another section, into and out of a folder: only what changed is sent', () => {
    expect(M.placeBeside(layout(), S('c'), S('a'), 'after')).toEqual({ sections: { first: [S('a'), S('c'), S('b'), F('f1'), S('gone')], sec_b: [] }, folders: {}, moves: [] });
    expect(M.placeInSection(layout(), F('f1'), 'sec_b', 'start')).toEqual({ sections: { first: [S('a'), S('b'), S('gone')], sec_b: [F('f1'), S('c')] }, folders: {}, moves: [] });
    expect(M.placeInFolder(layout(), 'a', 'f1', 'k1', 'before')).toEqual({ sections: { first: [S('b'), F('f1'), S('gone')] }, folders: { f1: ['a', 'k1', 'k2'] }, moves: [{ sessionId: 'a', folderId: 'f1' }] });
    expect(M.placeInSection(layout(), S('k2'), 'sec_b')).toEqual({ sections: { sec_b: [S('c'), S('k2')] }, folders: { f1: ['k1'] }, moves: [{ sessionId: 'k2', folderId: null }] });
    expect(M.placeBeside(layout(), S('a'), S('nope'), 'after')).toBeNull();
    expect(M.placeBeside(layout(), S('b'), S('a'), 'after')).toBeNull(); // already there
  });
  test('a step goes over the edge of a section, and stays inside a folder', () => {
    expect(M.step(layout(), S('a'), -1)).toBeNull();
    expect(M.step(layout(), S('gone'), 1)).toEqual({ sections: { first: [S('a'), S('b'), F('f1')], sec_b: [S('gone'), S('c')] }, folders: {}, moves: [] });
    expect(M.step(layout(), S('c'), -1).sections.first.at(-1)).toEqual(S('c'));
    expect(M.step(layout(), S('k1'), 1)).toEqual({ sections: {}, folders: { f1: ['k2', 'k1'] }, moves: [] });
    expect(M.step(layout(), S('k1'), -1)).toBeNull();
  });
  test('sections: beside another, a step passes over one that is not shown', () => {
    expect(M.placeSection(layout(), 'team', 'first', 'before')).toEqual({ sectionOrder: ['team', 'first', 'sec_b'] });
    expect(M.placeSection(layout(), 'first', 'sec_b', 'before')).toBeNull();
    expect(M.stepSection(layout(), 'first', 1, ['first', 'team'])).toEqual({ sectionOrder: ['sec_b', 'team', 'first'] });
    expect(M.stepSection(layout(), 'first', -1, ['first', 'team'])).toBeNull();
  });
});

describe('the row layout', () => {
  test('the first one, as approved: source, state; name; now, agents, pull request, engine; branch and ticket hidden', () => {
    const l = R.defaultLayout();
    const ids = (line) => l[line].map((x) => x.id);
    expect([ids('top'), ids('middle'), ids('bottom'), ids('hidden')]).toEqual([['source', 'space', 'state'], ['title'], ['now', 'space', 'agents', 'pr', 'engine'], ['branch', 'ticket']]);
    expect(R.isDefaultLayout(l)).toBe(true);
    expect(R.sanitizeLayout(l)).toBe(l);
  });
  test('the name never hides, a hidden space goes away, every item is there once, and a saved one keeps its keys', () => {
    let l = R.defaultLayout();
    expect(R.moveToken(l, 'title', 'hidden', 0)).toBe(l);
    l = R.moveToken(l, 'space-1', 'hidden', 0);
    expect(l.top.map((x) => x.id)).toEqual(['source', 'state']);
    const odd = R.sanitizeLayout({ top: [{ id: 'state' }, { id: 'state' }, { id: 'nope' }, { id: 'space', key: 'space-7' }], middle: [], bottom: [], hidden: [{ id: 'title' }] });
    expect(odd.top.map((x) => x.key)).toEqual(['state', 'space-7']);
    expect(odd.middle.map((x) => x.id)).toEqual(['title']);
    expect(odd.hidden.map((x) => x.id).sort()).toEqual(['agents', 'branch', 'engine', 'now', 'pr', 'source', 'ticket']);
    expect(R.setForm(R.defaultLayout(), 'title', 'one').middle[0].form).toBe('one');
    expect(R.sanitizeLayout({ top: [{ id: 'title', form: 'wide' }], middle: [], bottom: [], hidden: [] }).top[0].form).toBe('wrap');
  });
});
