// Who deletes decides what goes, over HTTP with sign-in on: a person's delete takes unsaved work along, an agent's does not.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { stopHost } from './_host-port.js';

const isWin = process.platform === 'win32';
let host: ChildProcess;
let dir: string;
let base: string;
let cookie: string;
let agent: string;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
const sh = (cwd: string, cmd: string) => {
  const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
};
async function call(who: 'person' | 'agent', method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const auth: Record<string, string> = who === 'person' ? { cookie } : { authorization: `Bearer ${agent}` };
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...auth }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const dirty = (name: string) => {
  const wt = path.join(dir, name);
  sh(path.join(dir, 'main'), `git worktree add -q -b ${name} ${wt} && echo wip > ${wt}/wip.txt`);
  return wt;
};
const sessionIn = async (cwd: string, metadata?: Record<string, unknown>) => (await call('person', 'POST', '/__api/sessions', { title: path.basename(cwd), cwd, metadata })).json.id as string;

beforeAll(async () => {
  if (isWin) return;
  dir = fs.realpathSync(tmpDir('reap-person-'));
  for (const d of ['home', 'main']) fs.mkdirSync(path.join(dir, d));
  sh(path.join(dir, 'main'), 'git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init');
  const stub = path.join(dir, 'claude-stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf %s "$ARIGAMI_TOKEN" > "${dir}/agent-token"\nexec sleep 3600\n`, { mode: 0o755 });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], {
    cwd: path.resolve(import.meta.dir, '..'), stdio: 'ignore',
    env: {
      PATH: process.env.PATH, HOME: path.join(dir, 'home'), TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: path.join(dir, 'state'), ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing',
      ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'),
    },
  });
  const code = path.join(dir, 'state', 'run', 'pairing-code');
  for (let i = 0; i < 300 && !((await fetch(base + '/__health').catch(() => null)) && fs.existsSync(code)); i++) await Bun.sleep(100);
  const pair = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fs.readFileSync(code, 'utf8').trim(), email: 'owner@example.com' }) });
  cookie = String(pair.headers.get('set-cookie')).split(';')[0];
  await call('person', 'POST', '/__api/sessions', { title: 'agent', cwd: path.join(dir, 'main') });
  for (let i = 0; i < 100 && !agent; i++) {
    await Bun.sleep(100);
    if (fs.existsSync(path.join(dir, 'agent-token'))) agent = fs.readFileSync(path.join(dir, 'agent-token'), 'utf8');
  }
}, 60_000);
afterAll(async () => {
  if (!isWin) await stopHost(host, 8000);
});

test.skipIf(isWin)('a person deletes a session: its worktree goes with the unsaved work', async () => {
  const wt = dirty('mine');
  const r = await call('person', 'DELETE', `/__api/sessions/${await sessionIn(wt, { worktree: wt })}`);
  expect(r.json.cleanup.worktree.outcome).toBe('removed');
  expect(fs.existsSync(wt)).toBe(false);
}, 30_000);

test.skipIf(isWin)('an agent deletes a session: the worktree stays on the list until a person deletes it', async () => {
  const wt = dirty('agents');
  const r = await call('agent', 'DELETE', `/__api/sessions/${await sessionIn(wt, { worktree: wt })}`);
  expect(r.json.cleanup.worktree.outcome).toBe('kept');
  expect((await call('person', 'GET', '/__api/host/kept-worktrees')).json.map((k: any) => k.dir)).toEqual([wt]);

  const one = `/__api/host/kept-worktrees?dir=${encodeURIComponent(wt)}`;
  expect((await call('agent', 'DELETE', one)).status).toBe(403);
  expect(fs.existsSync(path.join(wt, 'wip.txt'))).toBe(true);
  expect((await call('person', 'DELETE', `/__api/host/kept-worktrees?dir=${encodeURIComponent(path.join(dir, 'main'))}`)).status).toBe(404);

  expect((await call('person', 'DELETE', one)).json.outcome).toBe('removed');
  expect(fs.existsSync(wt)).toBe(false);
  expect((await call('person', 'GET', '/__api/host/kept-worktrees')).json).toEqual([]);
}, 30_000);

test.skipIf(isWin)('a session that was only opened in an existing worktree never takes it along', async () => {
  const wt = dirty('theirs');
  const id = await sessionIn(wt);
  const plan = (await call('person', 'GET', `/__api/sessions/${id}/cleanup`)).json;
  expect(plan.removable).toBe(false);
  expect(plan.preview.worktree).toMatchObject({ dir: wt, action: 'keep' });

  const r = await call('person', 'DELETE', `/__api/sessions/${id}`);
  expect(r.json.cleanup.worktree.outcome).toBe('kept');
  expect(fs.existsSync(path.join(wt, 'wip.txt'))).toBe(true);
  expect((await call('person', 'GET', '/__api/host/kept-worktrees')).json).toEqual([]);
}, 30_000);

test.skipIf(isWin)('the owner of a worktree goes first: it stays for the other session, and then on the list', async () => {
  const wt = dirty('shared');
  const owner = await sessionIn(wt, { worktree: wt }), guest = await sessionIn(wt);
  expect((await call('person', 'GET', `/__api/sessions/${owner}/cleanup`)).json.preview.worktree).toMatchObject({ dir: wt, action: 'keep' });
  expect((await call('person', 'DELETE', `/__api/sessions/${owner}`)).json.cleanup.worktree.outcome).toBe('kept');

  const one = `/__api/host/kept-worktrees?dir=${encodeURIComponent(wt)}`;
  expect((await call('person', 'DELETE', one)).json.outcome).toBe('kept');
  await call('person', 'DELETE', `/__api/sessions/${guest}`);
  expect(fs.existsSync(path.join(wt, 'wip.txt'))).toBe(true);
  expect((await call('person', 'DELETE', one)).json.outcome).toBe('removed');
}, 30_000);

test.skipIf(isWin)('a ticket that reused the worktree of a person never takes it along', async () => {
  for (const [name, mark] of [['reused', { worktreeReused: true, cleanup: ['true'] }], ['reused-before-the-mark', {}]] as const) {
    const wt = dirty(name);
    const id = await sessionIn(wt, { ticket: 'ABC-1', worktree: wt, ...mark });
    expect((await call('person', 'DELETE', `/__api/sessions/${id}`)).json.cleanup.worktree.outcome).toBe('kept');
    expect(fs.existsSync(path.join(wt, 'wip.txt'))).toBe(true);
  }
}, 30_000);
