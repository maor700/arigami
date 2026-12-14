// Host-run helpers (create_session kind mutating | readonly) end-to-end against an ISOLATED host (tmp ARIGAMI_DIR, own
// port, auth off, a stub claude that only sleeps):
//   - a helper is in no folder, does not make its session a project, and shows under its session (subagents, subagentOf);
//   - a full child still joins the session's project folder, as before;
//   - one level: nobody starts a child under a helper;
//   - a helper never gets more rights than its session;
//   - the search does not find a helper; its session tasks it; it opens as a tab of its session;
//   - archiving the session stops its helpers; deleting it brings them back to the list, archived.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let host: ChildProcess;
let dir: string;
let base: string;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(base + '/__api' + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  try {
    return { status: r.status, json: JSON.parse(text) };
  } catch {
    return { status: r.status, json: { raw: text } };
  }
}
const session = async (id: string): Promise<any> => (await api('GET', `/sessions/${id}`)).json;

beforeAll(async () => {
  dir = tmpDir('arigami-subagents-host-');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  const stub = path.join(dir, 'claude-stub.sh');
  fs.writeFileSync(stub, '#!/bin/sh\nexec sleep 3600\n', { mode: 0o755 });
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: path.join(dir, 'home'),
      ARIGAMI_DIR: dir,
      ARIGAMI_PORT: String(port),
      ARIGAMI_AUTH: 'off',
      ARIGAMI_SCREEN_ENABLED: '0',
      ARIGAMI_SUPERVISOR: '0',
      ARIGAMI_CLAUDE_BIN: stub,
      ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'),
      ARIGAMI_TELEMETRY: '0',
      ARIGAMI_DEFAULT_CWD: path.join(dir, 'workspace'),
      COMPOSIO_API_KEY: '',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  host.stderr!.on('data', (d) => (err += d));
  for (const t0 = Date.now(); ; await Bun.sleep(60)) {
    if ((await fetch(base + '/__api/config').catch(() => null))?.ok) break;
    if (Date.now() - t0 > 30_000) throw new Error('host did not start: ' + err.slice(-2000));
  }
}, 40_000);

afterAll(async () => {
  const gone = new Promise((r) => host.once('exit', r));
  host?.kill('SIGTERM');
  await gone;
  fs.rmSync(dir, { recursive: true, force: true });
});

let master: string;
let helper: string;

test('a readonly helper: no folder, no project, shown under its session, rights capped', async () => {
  master = (await api('POST', '/sessions', { title: 'Main work', permissionMode: 'default' })).json.id;
  const r = await api('POST', '/sessions', { title: 'Read the tests', master, kind: 'readonly', subtask: 'read-tests', permissionMode: 'bypassPermissions' });
  expect(r.status).toBe(201);
  helper = r.json.id;
  const h = await session(helper);
  expect(h.folderId ?? null).toBeNull();
  expect(h.subagentOf).toBe(master);
  expect(h.metadata).toMatchObject({ master, kind: 'readonly' });
  expect(h.claude.permissionMode).toBe('default'); // not more than its session
  const m = await session(master);
  expect(m.folderId ?? null).toBeNull(); // starting a helper does not make the session a project
  expect(m.subagents).toEqual([expect.objectContaining({ id: helper, title: 'Read the tests', native: false, engine: 'claude' })]);
  expect((await api('GET', '/folders')).json.filter((f: any) => f.controllerSessionId === master)).toEqual([]);
});

test('a full child still joins the project folder of its session', async () => {
  const pm = (await api('POST', '/sessions', { title: 'Project lead' })).json.id;
  const c = await api('POST', '/sessions', { title: 'Part one', master: pm, kind: 'full' });
  expect(c.status).toBe(201);
  const child = await session(c.json.id);
  expect(child.folderId).toBeTruthy();
  expect(child.subagentOf).toBeUndefined();
  expect((await session(pm)).subagents).toEqual([]);
});

test('one level: no session or helper under a helper', async () => {
  const r = await api('POST', '/sessions', { title: 'Deeper', master: helper, kind: 'readonly' });
  expect(r.status).toBe(403);
  expect(r.json.error).toContain('report_to_master');
});

test('the helper routes: list, one helper, a stop; an unknown helper is 404', async () => {
  expect((await api('GET', `/sessions/${master}/subagents`)).json.subagents.map((x: any) => x.id)).toEqual([helper]);
  const one = await api('GET', `/sessions/${master}/subagents/${helper}`);
  expect(one.json).toMatchObject({ subagent: { id: helper }, session: helper });
  expect((await api('POST', `/sessions/${master}/subagents/${helper}/stop`)).status).toBe(200);
  expect((await api('GET', `/sessions/${master}/subagents/sess_none`)).status).toBe(404);
});

test('a helper opens as a tab of its session; a second open reuses it', async () => {
  const t = await api('POST', `/sessions/${master}/tabs`, { type: 'subagent', sub: helper, title: 'Read the tests' });
  expect(t.status).toBe(201);
  expect(t.json).toMatchObject({ type: 'subagent', sub: helper });
  const again = await api('POST', `/sessions/${master}/tabs`, { type: 'subagent', sub: helper });
  expect(again.json.id).toBe(t.json.id);
  expect((await api('POST', `/sessions/${master}/tabs`, { type: 'subagent', sub: 'sess_none' })).status).toBe(400);
});

test('its session tasks it; the search does not find it', async () => {
  expect((await api('POST', `/sessions/${helper}/task`, { text: 'Read one more file.', from: master })).status).toBe(200);
  const hits = (await api('GET', `/search?q=${encodeURIComponent('Read the tests')}`)).json;
  expect(JSON.stringify(hits)).not.toContain(helper);
});

test('archiving the session stops its helpers; deleting it brings them back to the list', async () => {
  const other = (await api('POST', '/sessions', { title: 'Check the docs', master, kind: 'readonly', subtask: 'docs' })).json.id;
  expect((await api('PATCH', `/sessions/${master}`, { archived: true })).status).toBe(200);
  expect((await session(helper)).archived).toBe(true);
  expect((await session(other)).archived).toBe(true);
  expect((await session(master)).subagents.map((x: any) => x.state)).toEqual(['stopped', 'stopped']);
  expect((await api('DELETE', `/sessions/${master}`)).status).toBe(200);
  const orphan = await session(helper);
  expect(orphan.subagentOf).toBeNull();
  expect(orphan.archived).toBe(true);
});

// Claude's own helpers through the real driver (claude.js), on the recorded engine of test/_replay-engine.ts. The turn is
// shaped like what Claude CLI 2.1 sends when it starts two Agent calls in parallel (test/fixtures/claude-stream/helpers-haiku.jsonl).
test("claude's own helpers: one agents line per helper in the chat, their steps only in their own view", async () => {
  const { engineHost } = await import('./_engine-host.js');
  const H = await engineHost();
  try {
    const id = await H.start('claude');
    await H.during('helpers', () => H.say(id, 'Start two helpers.'));
    const rows = await H.chat(id);
    const agents = rows.filter((e) => e.kind === 'agents');
    expect(agents.map((e) => e.titles)).toEqual([['Count the files'], ['Report date and kernel']]);
    // Nothing the helpers did is a row of the session's chat: no Agent call, no helper tool call, no hand-back.
    const tools = rows.filter((e) => e.kind === 'tool-use' || e.kind === 'tool-result');
    expect(tools).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain('a.txt');
    const s = await H.get(id);
    // Both can start in the same millisecond, so their order is not checked here (lib/subagents.ts sortHelpers is).
    expect(s.subagents.map((x: any) => [x.title, x.state, x.native, x.engine]).sort()).toEqual([
      ['Count the files', 'done', true, 'claude'],
      ['Report date and kernel', 'done', true, 'claude'],
    ]);
    const count = s.subagents.find((x: any) => x.title === 'Count the files');
    expect(count.now).toBe('3 entries: a.txt, b.txt, c.txt');
    const one = (await H.api('GET', `/sessions/${id}/subagents/${count.id}`)).json;
    expect(one.events.map((e: any) => e.kind)).toEqual(['task', 'tool-use', 'tool-result', 'report']);
    expect(one.events[1]).toMatchObject({ name: 'Bash', input: { command: 'ls /work/session' } });
    // The engine runs it inside the session's turn: it is stopped with the session only.
    const stop = await H.api('POST', `/sessions/${id}/subagents/${count.id}/stop`);
    expect([stop.status, stop.json.reason]).toEqual([409, 'native']);
  } finally {
    await H.stop();
  }
}, 60_000);
