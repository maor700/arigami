// The sections of the list on an isolated host: the first start, CRUD, moves, the order of the sections, and what every
// connected device gets.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { startHost } from './_host-port.ts';

const ROOT = path.resolve(import.meta.dir, '..');
let host: ChildProcess;
let base = '';
let dir = '';

const call = async (m: string, p: string, body?: unknown, token?: string) => {
  const r = await fetch(`${base}/__api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};
const until = async <T>(fn: () => Promise<T> | T, ms = 15_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await Bun.sleep(30)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
  }
};
const S = (id: string) => ({ type: 'session', id });
const F = (id: string) => ({ type: 'folder', id });
const sections = async () => (await call('GET', '/sections')).json.sections as any[];
const names = async () => (await sections()).map((s) => s.name || s.id);
/** What the list shows: the root items of every section, in order. */
const list = async () => {
  const secs = await sections();
  const own = secs.filter((s) => !s.system);
  const items = [
    ...(await call('GET', '/folders')).json.map((f: any) => ({ ...f, kind: 'folder' })),
    ...(await call('GET', '/sessions')).json.filter((s: any) => !s.folderId),
  ];
  const at = (x: any) => own.find((s) => s.id === x.sectionId)?.id || own[0].id;
  return Object.fromEntries(own.map((s) => [s.name || s.id, items.filter((x) => at(x) === s.id).sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9)).map((x) => x.id)]));
};

const record = (id: string, extra = {}) => ({
  id, title: `Session ${id}`, color: '#2C6BD6', status: 'In Progress', cwd: dir, archived: false, createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T10:00:00Z',
  metadata: {}, progress: null, action: null, tabs: [{ id: 't', type: 'session', title: 'Session' }], activeTabId: 't', claude: { sessionId: null, state: 'idle' }, bg: [], ...extra,
});

beforeAll(async () => {
  dir = tmpDir('arigami-sections-');
  // A list from before sections: the first start must leave these records as they are.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    colorIndex: 0, listeners: [],
    sessions: [record('b', { sortOrder: 2 }), record('a', { sortOrder: 0 }), record('new'), record('kid', { folderId: 'f1', sortOrder: 0 })],
    folders: [{ id: 'f1', name: 'Payments', collapsed: false, sortOrder: 1, controllerSessionId: null, createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T10:00:00Z' }],
  }));
  fs.mkdirSync(path.join(dir, 'home'));
  const stub = path.join(dir, 'claude-stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf %s "$ARIGAMI_TOKEN" > ${dir}/tok-$ARIGAMI_SESSION_ID\nexec sleep 3600\n`, { mode: 0o755 });
  const up = await startHost((port) => spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: path.join(dir, 'home'), ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_BIND: '127.0.0.1', ARIGAMI_AUTH: 'off', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_FUNNEL_QUIET: '1', ARIGAMI_DEFAULT_CWD: dir, DISPLAY: '' },
  }));
  host = up.host;
  base = `http://127.0.0.1:${up.port}`;
}, 60_000);
afterAll(() => { try { host?.kill('SIGKILL'); } catch { /* gone */ } });

test('the first start: one section with everything in the order it had, then Team, Archive and Queue as today', async () => {
  expect((await sections()).map((s) => [s.id, s.name, s.order, s.openBy, s.system])).toEqual([
    ['first', '', 0, 'last', undefined], ['team', '', 1, 'open', 'team'], ['archive', '', 2, 'closed', 'archive'], ['queue', '', 3, 'last', 'queue'],
  ]);
  expect(await list()).toEqual({ first: ['a', 'f1', 'b', 'new'] });
  expect(fs.existsSync(path.join(dir, 'sections.json'))).toBe(false);
});

test('a new section goes after the owner\'s last one, and can take items with it', async () => {
  const r = await call('POST', '/sections', { name: '  This\nweek ', items: [S('b'), F('f1')] });
  expect(r.status).toBe(201);
  expect(r.json.section).toMatchObject({ name: 'This week', openBy: 'last', order: 1 });
  expect(await names()).toEqual(['first', 'This week', 'team', 'archive', 'queue']);
  expect(await list()).toEqual({ first: ['a', 'new'], 'This week': ['b', 'f1'] });
});

test('a drop between sections is one write, and sortOrder stays one axis for the whole list', async () => {
  const week = (await sections())[1].id;
  await call('POST', '/rail/reorder', { sections: { first: [S('new')], [week]: [S('a'), S('b'), F('f1')] } });
  expect(await list()).toEqual({ first: ['new'], 'This week': ['a', 'b', 'f1'] });
  const order = [...(await call('GET', '/sessions')).json.filter((s: any) => !s.folderId), ...(await call('GET', '/folders')).json].sort((a, b) => a.sortOrder - b.sortOrder).map((x) => x.id);
  expect(order).toEqual(['new', 'a', 'b', 'f1']);
});

test('a session leaves its folder into a section, and enters one from a section', async () => {
  const week = (await sections())[1].id;
  await call('POST', '/rail/reorder', { sections: { first: [S('kid'), S('new')] }, moves: [{ sessionId: 'kid', folderId: null }], folders: { f1: [] } });
  expect(await list()).toEqual({ first: ['kid', 'new'], 'This week': ['a', 'b', 'f1'] });
  await call('POST', '/rail/reorder', { sections: { first: [S('new')] }, moves: [{ sessionId: 'kid', folderId: 'f1' }], folders: { f1: ['kid'] } });
  expect(await list()).toEqual({ first: ['new'], 'This week': ['a', 'b', 'f1'] });
  // the older form does not know sections: the session stays where its folder is
  await call('POST', '/rail/reorder', { root: [S('new'), S('a'), S('b'), F('f1'), S('kid')], folders: { f1: [] }, moves: [{ sessionId: 'kid', folderId: null }] });
  expect((await list())['This week']).toEqual(['a', 'b', 'f1', 'kid']);
  await call('POST', '/rail/reorder', { moves: [{ sessionId: 'kid', folderId: 'f1' }] });
  expect(week).toStartWith('sec_');
});

test('the order of the sections, and every device hears about it', async () => {
  const got: any[] = [];
  const open = async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/__ws`);
    const seen: any[] = [];
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); seen.push(m); };
    got.push(seen);
    await until(() => seen.some((m) => m.type === 'state'));
    return { ws, seen };
  };
  const [one, two] = [await open(), await open()];
  expect(one.seen[0].sections.map((s: any) => s.id)).toEqual((await sections()).map((s) => s.id));
  const week = (await sections())[1].id;
  await call('POST', '/rail/reorder', { sectionOrder: ['queue', week, 'first', 'team', 'archive'] });
  expect(await names()).toEqual(['queue', 'This week', 'first', 'team', 'archive']);
  for (const d of [one, two]) await until(() => d.seen.some((m) => m.type === 'sections-updated' && m.sections[0].id === 'queue'));
  // the list reads from the top: the items of "This week" now come first on the shared axis
  const s = (await call('GET', '/sessions')).json;
  expect(s.find((x: any) => x.id === 'a').sortOrder).toBeLessThan(s.find((x: any) => x.id === 'new').sortOrder);
  one.ws.close();
  two.ws.close();
  await call('POST', '/rail/reorder', { sectionOrder: ['first', week] });
  expect(await names()).toEqual(['first', 'This week', 'queue', 'team', 'archive']);
});

test('a deleted section gives its content to the first one, and the answer is enough for an undo', async () => {
  const before = await list();
  const week = (await sections())[1];
  const gone = await call('DELETE', `/sections/${week.id}`);
  expect(gone.json.moved).toEqual([S('a'), S('b'), F('f1')]);
  expect(await list()).toEqual({ first: ['new', 'a', 'b', 'f1'] });
  expect((await call('POST', '/sections', { name: week.name, openBy: week.openBy, index: week.order, items: gone.json.moved })).status).toBe(201);
  expect(await list()).toEqual(before);
  expect(await names()).toEqual(['first', 'This week', 'queue', 'team', 'archive']);
});

test('rename and how it opens; what is refused', async () => {
  const week = (await sections())[1].id;
  expect((await call('PATCH', `/sections/${week}`, { name: 'Someday', openBy: 'closed' })).json.section).toMatchObject({ name: 'Someday', openBy: 'closed' });
  expect((await call('PATCH', '/sections/team', { name: 'Helpers' })).json.section.name).toBe('Helpers');
  expect((await call('PATCH', '/sections/team', { name: '' })).json.section.name).toBe('');
  expect((await call('PATCH', `/sections/${week}`, { name: ' ' })).status).toBe(400);
  expect((await call('PATCH', `/sections/${week}`, { openBy: 'sometimes' })).status).toBe(400);
  expect((await call('POST', '/sections', {})).status).toBe(400);
  expect((await call('DELETE', '/sections/archive')).status).toBe(400);
  expect((await call('DELETE', '/sections/nope')).status).toBe(404);
  await call('DELETE', `/sections/${week}`);
  expect((await call('DELETE', '/sections/first')).status).toBe(400);
  // nothing can be put in a section of the host
  await call('POST', '/rail/reorder', { sections: { archive: [S('a')] } });
  expect((await list()).first).toContain('a');
});

test('a folder is born where it is asked for, and a deleted folder leaves its sessions in its section', async () => {
  const later = (await call('POST', '/sections', { name: 'Later' })).json.section.id;
  const f = (await call('POST', '/folders', { name: 'Hiring', sectionId: later })).json;
  await call('POST', '/rail/reorder', { moves: [{ sessionId: 'a', folderId: f.id }], folders: { [f.id]: ['a'] } });
  await call('DELETE', `/folders/${f.id}?mode=ungroup`);
  expect((await list()).Later).toEqual(['a']);
});

test('a session cannot change the owner\'s sections', async () => {
  const id = (await call('POST', '/sessions', { cwd: dir, engine: 'claude' })).json.id;
  await call('POST', `/sessions/${id}/message`, { text: 'hi' });
  const token = await until(() => { try { return fs.readFileSync(path.join(dir, `tok-${id}`), 'utf8'); } catch { return ''; } });
  expect((await call('POST', '/sections', { name: 'x' }, token)).status).toBe(403);
  expect((await call('GET', '/sections', undefined, token)).status).toBe(200);
});
