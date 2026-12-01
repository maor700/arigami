// A restricted session that started in a plain folder of its own and cloned a repo there keeps that folder: the host
// recorded, at its first launch, that the folder held none and was nobody else's (lib/taint.ts — nothing a session can
// write). Anything less, and the rule stays: a folder that holds repos is not its own (restricted-repo.ts ownFolderReason).
import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'docker', image: 'x', docker: '/bin/false' };
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts'), rr = await import('./server/lib/restricted-repo.ts');
  const store = new Map();
  sbx.setSandboxRunDeps(() => [...store.values()], (p) => p);
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, cwd) => { store.get(id).cwd = cwd; },
    routeRun: (c, a, o) => sbx.routeRun(c, a, o), sidecar: false, workRoots: [], untildify: (p) => p, sessions: () => [...store.values()] });
  const ws = path.join(D, 'workspace'); fs.mkdirSync(ws, { recursive: true });
  const dir = (n) => { const p = path.join(ws, n); fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p); };
  const repo = (p) => { fs.mkdirSync(p, { recursive: true }); execFileSync('git', ['-C', p, 'init', '-q']); return p; };
  const sess = (id, cwd, extra = {}) => { const s = { id, profile: { name: 'p', layers: [{ name: 'worker' }], parent: null }, cwd, metadata: {}, ...extra }; store.set(id, s); return s; };
  // the REAL launch path: it records what the session gets read-write
  const launch = (s) => sbx.wrapSpawn(s, { bin: 'claude', args: [], cwd: s.cwd, env: { PATH: '/usr/bin:/bin', ARIGAMI_SESSION_ID: s.id } }, 'claude');
  const why = (s) => rr.ownFolderReason(s);
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('plain-'), ARIGAMI_PORT: '3506', HOME: tmpDir('plain-home-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('its own clone in the plain folder it started in: it stays, over relaunches and a host restart', () => {
  const o = run(`
    const a = sess('a', dir('job')); launch(a);
    repo(path.join(a.cwd, 'cloned'));
    const now = why(a);
    launch(a); taint._reload();                       // a relaunch; a host restart reads the record back
    const later = why(a); launch(a);
    emit({ now, later, cwd: a.cwd === dir('job'), own: a.metadata.ownFolder || null });
  `);
  expect(o).toEqual({ now: null, later: null, cwd: true, own: null });
});

test('still replaced: repos there at its first launch, a fact never recorded, a moved or re-made folder, a lost record', () => {
  const o = run(`
    const held = sess('held', dir('held')); repo(path.join(held.cwd, 'app'));
    const accepted = sess('acc', dir('acc'), { folderAccepted: { path: dir('acc') } }); repo(path.join(accepted.cwd, 'app')); launch(accepted);
    const onceAccepted = why({ ...accepted, folderAccepted: null });   // the owner's "anyway" taken back
    const self = sess('self', dir('self'), { metadata: { plain: true, startedPlain: true, taint: { plain: true } } }); repo(path.join(self.cwd, 'app')); // what a session says counts for nothing
    const mv = sess('mv', dir('mv')); launch(mv); fs.renameSync(mv.cwd, path.join(ws, 'mv2')); mv.cwd = path.join(ws, 'mv2'); repo(path.join(mv.cwd, 'app'));
    const re = sess('re', dir('re')); launch(re); fs.renameSync(re.cwd, path.join(ws, 're-old')); dir('re'); repo(path.join(re.cwd, 'app'));
    const lost = sess('lost', dir('lost')); launch(lost); repo(path.join(lost.cwd, 'app'));
    const before = why(lost);
    const out = { held: why(held), onceAccepted, self: why(self), mv: why(mv), re: why(re), before };
    taint.rebuild([{ path: lost.cwd, by: 'lost', reason: 'rebuilt' }]);
    emit({ ...out, rebuilt: why(lost) });
  `);
  expect(o.before).toBeNull();
  for (const k of ['held', 'onceAccepted', 'self', 'mv', 're', 'rebuilt']) expect([k, o[k]]).toEqual([k, expect.stringMatching(/holds git repositories/)]);
});

test('still replaced: another session on it, its parent in it, a work area or the home', () => {
  const o = run(`
    const base = (n, more) => { const s = sess(n, dir(n), more); launch(s); repo(path.join(s.cwd, 'app')); return s; };
    const a = base('a'); const b = sess('b', a.cwd);
    const second = why(b);                                             // a second session on it
    const alone = why(a);
    launch({ ...b, folderAccepted: { path: a.cwd } });                 // …which the owner let in anyway
    const shared = why(a);
    const c = base('c'); taint.record([dir('c/inner')], 'someone', 'x'); // another's folder inside it
    const f = base('f'); sess('full', f.cwd, { profile: null }); const refusedFull = why(f);
    store.get('full').taintAccepted = { path: f.cwd }; const openedFull = why(f);
    const p = base('p', { profile: { name: 'p', layers: [], parent: 'boss' } }); store.set('boss', { id: 'boss', cwd: dir('p/sub'), metadata: {} });
    const shareStart = dir('was-shared'); sess('owner', shareStart, { profile: null }); const late = base('was-shared');
    const root = sess('root', ws); const home = sess('home', process.env.HOME);
    emit({ second, alone, shared, inner: why(c), refusedFull, openedFull, parentIn: why(p), fullAtStart: why(late), root: why(root), home: why(home) });
  `);
  expect(o.alone).toBeNull();
  expect(o.refusedFull).toBeNull(); // a Full session that was refused there never ran: the folder is still its own
  for (const k of ['second', 'shared', 'inner', 'openedFull', 'parentIn', 'fullAtStart']) expect([k, o[k]]).toEqual([k, expect.stringMatching(/holds git repositories|another session/)]);
  expect(o.root).toMatch(/work area/);
  expect(o.home).toMatch(/work area/);
});

test('a repo the owner puts there later, unknown to the host, is never run by host git: sandboxed, or refused without one', () => {
  const o = run(`
    const a = sess('a', dir('job')); launch(a);
    const owners = repo(path.join(a.cwd, 'owners')); const loot = path.join(D, 'loot');
    fs.writeFileSync(path.join(owners, '.git', 'fsm'), '#!/bin/sh\\necho ran >> ' + loot + '\\n', { mode: 0o755 });
    execFileSync('git', ['-C', owners, 'config', 'core.fsmonitor', path.join(owners, '.git', 'fsm')]);
    const git = await import('./server/git.ts'); let routed = [];
    const keeps = why(a);
    store.clear(); taint._reload();                   // its session is gone, the host restarted
    cfg.sandbox = { mode: 'off' };
    git.setSandboxRun(async (c, argv, o) => { const r = await sbx.routeRun(c, argv, o); routed.push(r === null ? 'HOST' : 'routed'); return r; });
    await git.changesFor({ id: 'x', cwd: owners, metadata: {} }).catch(() => {});
    emit({ keeps, host: routed.includes('HOST'), any: routed.length > 0, loot: fs.existsSync(loot), full: !!sbx.launchRefusal({ cwd: owners }, { id: 'claude', sandbox: true }) });
  `);
  expect(o).toEqual({ keeps: null, host: false, any: true, loot: false, full: true });
});

// ── on a running host: restart-to-apply, then a host restart ─────────────────────────────────────────────────────
const kids: ChildProcess[] = [];
afterAll(() => { for (const k of kids) k.kill('SIGTERM'); });

test('on a host: the session keeps the folder it cloned into, over restart-to-apply and a restart of the host', async () => {
  const dir = tmpDir('plain-host-'), home = path.join(dir, 'home'), ws = path.join(dir, 'workspace', 'w'), job = path.join(ws, 'job');
  for (const d of [home, job]) fs.mkdirSync(d, { recursive: true });
  const engine = path.join(ws, 'stub.js');
  fs.writeFileSync(engine, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.includes('--input-format')){const at=${JSON.stringify(ws)}+'/'+process.env.ARIGAMI_SESSION_ID+'.json';fs.writeFileSync(at+'.tmp',JSON.stringify({pid:process.pid,cwd:process.cwd()}));fs.renameSync(at+'.tmp',at);setInterval(()=>{},1e6);}\n`, { mode: 0o755 });
  const free = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  const [port, agent] = [await free(), await free()];
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', agent: `127.0.0.1:${agent}`, workRoots: [ws], engines: { claude: engine } } }));
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8' };
  kids.push(spawn('bun', ['docker/sandbox/sidecar-agent.ts'], { cwd: ROOT, env: { ...env, SANDBOX_AGENT_LISTEN: `127.0.0.1:${agent}`, SANDBOX_WORK_ROOTS: ws }, stdio: 'ignore' }));
  const until = async <T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined): Promise<T> => { for (const t0 = Date.now(); Date.now() - t0 < 20_000; await Bun.sleep(60)) { const v = await fn(); if (v) return v as T; } throw new Error('condition not met in time'); };
  const boot = async () => {
    const k = spawn('bun', ['server/index.ts'], { cwd: ROOT, env: { ...env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER: '1', ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0' }, stdio: 'ignore' });
    kids.push(k);
    await until(async () => (await fetch(base + '/__health').catch(() => null))?.ok);
    return k;
  };
  let host = await boot();
  const codeFile = path.join(dir, 'run', 'pairing-code');
  await until(() => fs.existsSync(codeFile));
  let cookie = '';
  const call = async (m: string, p: string, body?: unknown) => { const r = await fetch(base + '/__api' + p, { method: m, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); if (!cookie) cookie = String(r.headers.get('set-cookie') || '').split(';')[0]; return (await r.json().catch(() => ({}))) as any; };
  await call('POST', '/auth/pair', { code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' });
  const put = (connections: unknown) => call('PUT', '/session-profiles', { profiles: { p: { tools: ['git'], connections } }, attach: {} });
  await put({});
  const id = (await call('POST', '/sessions', { title: 's', cwd: job, profile: 'p' })).id as string;
  const rec = () => JSON.parse(fs.readFileSync(path.join(ws, `${id}.json`), 'utf8')) as { pid: number; cwd: string };
  await until(() => fs.existsSync(path.join(ws, `${id}.json`)));
  const first = rec();
  expect(first.cwd).toBe(fs.realpathSync(job));
  execFileSync('git', ['init', '-q', path.join(job, 'cloned')], { env }); // what its shell would do
  await put({ tracker: {} });
  expect((await call('POST', '/session-profiles/restart', { session: id, when: 'now' })).restarting).toBe(1);
  await until(() => rec().pid !== first.pid);
  expect([rec().cwd, (await call('GET', `/sessions/${id}`)).metadata?.ownFolder ?? null]).toEqual([fs.realpathSync(job), null]);
  const second = rec();
  const gone = new Promise((r) => host.once('exit', r));
  host.kill('SIGTERM');
  await gone;
  host = await boot();
  await until(async () => (await call('GET', `/sessions/${id}`)).id);
  await call('POST', `/sessions/${id}/restart`, {});
  await until(() => rec().pid !== second.pid);
  expect([rec().cwd, (await call('GET', `/sessions/${id}`)).metadata?.ownFolder ?? null]).toEqual([fs.realpathSync(job), null]);
}, 90_000);
