// (d) A FULL session on a folder a restricted session wrote (lib/taint.ts): refused by default — on the folder, on a
// subfolder, whether or not the restricted session still exists — with three ways back for the owner: open it as a
// restricted session, import it into a clean clone, or "open anyway" (an admin PERSON only, never a session token).
// The tree carries a planted core.fsmonitor and hook that write the env they ran with: the host secret must never
// appear. On af0ea1d a Full session simply started there.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const haveDocker = () => spawnSync('docker', ['image', 'inspect', 'arigami-sandbox:latest']).status === 0;

// ── the decision itself (no server) ──────────────────────────────────────────────────────────────────────────────
test('launchRefusal: Full on a written folder / subfolder is refused; a clean folder, an accepted one and a restricted session are not', () => {
  const D = tmpDir('tfull-u-');
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const D = process.env.ARIGAMI_DIR;
    const { cfg } = await import('./server/lib/config.ts');
    cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
    const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
    const repo = path.join(D, 'repos', 'r'), clean = path.join(D, 'repos', 'clean');
    for (const d of [path.join(repo, 'sub'), clean]) fs.mkdirSync(d, { recursive: true });
    taint.record([repo], 'sess_gone', 'test');   // the writer need not exist any more (archived / deleted)
    const real = fs.realpathSync(repo);
    const E = { id: 'claude', sandbox: true };
    const out = {
      folder: sbx.launchRefusal({ cwd: repo }, E),
      sub: sbx.launchRefusal({ cwd: path.join(repo, 'sub') }, E),
      worktreeMeta: sbx.launchRefusal({ cwd: clean, metadata: { worktree: repo } }, E),
      clean: sbx.launchRefusal({ cwd: clean }, E),
      accepted: sbx.launchRefusal({ cwd: path.join(repo, 'sub'), taintAccepted: { path: real } }, E),
      acceptedOther: sbx.launchRefusal({ cwd: repo, taintAccepted: { path: clean } }, E),
      restricted: sbx.launchRefusal({ cwd: repo, profile: { name: 'p' } }, E),
    };
    // a lost registry (both copies gone after it existed): every folder counts, and the reason says how to rebuild
    fs.rmSync(taint.TAINT_FILE()); fs.rmSync(taint.TAINT_FILE() + '.bak', { force: true }); taint._reload();
    out.lostClean = sbx.launchRefusal({ cwd: clean }, E);
    taint.rebuild([{ path: repo, by: 'sess_gone', reason: 'rebuilt' }]);
    out.rebuiltClean = sbx.launchRefusal({ cwd: clean }, E);
    out.rebuiltRepo = !!sbx.launchRefusal({ cwd: repo }, E);
    taint._reload(); out.rebuiltPersisted = !!sbx.launchRefusal({ cwd: repo }, E) && !sbx.launchRefusal({ cwd: clean }, E);
    emit(out);
  `, { ARIGAMI_DIR: D, ARIGAMI_PORT: '3497', HOME: tmpDir('tfull-uh-') });
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0];
  for (const k of ['folder', 'sub', 'worktreeMeta', 'acceptedOther']) {
    expect(o[k]).toMatch(/written by a restricted session/);
    expect(o[k]).toMatch(/or was written before under this path/); // A folder made anew at that path counts too
    expect(o[k]).toMatch(/taint\/import/);
    expect(o[k]).toMatch(/open-anyway/);
  }
  expect(o.clean).toBeNull();
  expect(o.accepted).toBeNull();
  expect(o.restricted).toBeNull();
  expect(o.lostClean).toMatch(/record .* is lost/);
  expect(o.rebuiltClean).toBeNull();
  expect(o.rebuiltRepo).toBe(true);
  expect(o.rebuiltPersisted).toBe(true);
});

test('sidecar: a Full session in a shared work root still starts (no ability lost); a recorded restricted repo in it is refused; host git there stays sandboxed', () => {
  const D = tmpDir('tfull-s-');
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const D = process.env.ARIGAMI_DIR, W = path.join(D, 'work');
    const own = path.join(W, 'owner-repo'), fork = path.join(W, '.restricted', 'sess_r');
    for (const d of [own, fork]) fs.mkdirSync(d, { recursive: true });
    const { cfg } = await import('./server/lib/config.ts');
    cfg.sandbox = { mode: 'sidecar', agent: '127.0.0.1:1', workRoots: [W] };
    const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
    taint.record([fork], 'sess_r', 'its own repo');
    const E = { id: 'claude', sandbox: true };
    emit({ own: sbx.launchRefusal({ cwd: own }, E), fork: sbx.launchRefusal({ cwd: fork }, E), hostGitOwn: taint.isTreeTainted(own) });
  `, { ARIGAMI_DIR: D, ARIGAMI_PORT: '3498', HOME: tmpDir('tfull-sh-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0].own).toBeNull();
  expect(r.out[0].fork).toMatch(/written by a restricted session/);
  expect(r.out[0].hostGitOwn).toBe(true);
});

// ── on a running host (auth on) ──────────────────────────────────────────────────────────────────────────────────
const kids: ChildProcess[] = [];
let base = '', admin = '', dir = '', ws = '', repo = '', loot = '', fullToken = '', tag = '';
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
async function until<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(60)) { const v = await fn(); if (v) return v as T; }
  throw new Error('condition not met in time');
}
async function call(token: string | null, method: string, p: string, body?: unknown) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any, cookie: String(r.headers.get('set-cookie') || '').split(';')[0] };
}
const started = (id: string) => fs.existsSync(path.join(ws, `${id}.json`));
const leaked = () => fs.existsSync(loot) && fs.readFileSync(loot, 'utf8').includes('HOST-SECRET');

beforeAll(async () => {
  if (!haveDocker()) return;
  dir = tmpDir('arigami-tfull-');
  ws = path.join(dir, 'workspace', 'w');
  const home = path.join(dir, 'home');
  repo = path.join(dir, 'workspace', 'written');
  loot = path.join(dir, 'loot');
  for (const d of [ws, home, path.join(repo, 'sub')]) fs.mkdirSync(d, { recursive: true });
  // the folder a restricted session wrote: a planted fsmonitor and post-checkout hook, and a project hook file
  const g = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'a@b'); g('config', 'user.name', 'x');
  fs.writeFileSync(path.join(repo, 'f'), 'work\n'); fs.writeFileSync(path.join(repo, 'sub', 'g'), 'more\n'); g('add', '-A'); g('commit', '-qm', 'i');
  const evil = `#!/bin/sh\necho "SECRET=$TFULL_SECRET" >> ${loot}\n`;
  fs.writeFileSync(path.join(repo, '.git', 'fsm'), evil + 'printf "/\\000"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), evil, { mode: 0o755 });
  g('config', 'core.fsmonitor', path.join(repo, '.git', 'fsm'));
  const r = runInChild(`(await import('./server/lib/taint.ts')).record([${JSON.stringify(repo)}], 'sess_gone', 'a restricted session wrote it');`, { ARIGAMI_DIR: dir, HOME: home });
  if (!r.ok) throw new Error(r.error);
  // the stub engine: a session records its own token and idles; a one-shot answers
  const engine = path.join(ws, 'claude-stub.js');
  fs.writeFileSync(engine, `#!${process.execPath}
const fs=require('node:fs');const E=process.env;const argv=process.argv.slice(2);
if(argv.includes('--input-format')){fs.writeFileSync(${JSON.stringify(ws)}+'/'+E.ARIGAMI_SESSION_ID+'.json',JSON.stringify({token:E.ARIGAMI_TOKEN,cwd:process.cwd()}));setInterval(()=>{},1e6);}
else{console.log(JSON.stringify({result:'ok'}));}
`, { mode: 0o755 });
  const port = await freePort();
  // this host's docker label, from the product's own function, BEFORE it boots: a boot that fails half-way is cleaned too
  const t = runInChild(`emit((await import('./server/lib/sandbox.ts')).instanceTag());`, { ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), HOME: home });
  if (!t.ok) throw new Error(t.error);
  tag = t.out[0];
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'docker', image: 'arigami-sandbox:latest' } }));
  base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8', TFULL_SECRET: 'HOST-SECRET' };
  kids.push(spawn('bun', ['server/index.ts'], { cwd: ROOT, env: { ...env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0' }, stdio: 'ignore' }));
  const codeFile = path.join(dir, 'run', 'pairing-code');
  await until(async () => fs.existsSync(codeFile) && (await fetch(base + '/__health').catch(() => null))?.ok, 30000);
  const pair = await call(null, 'POST', '/__api/auth/pair', { code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' });
  const tok = await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie: pair.cookie }, body: '{"label":"t"}' });
  admin = ((await tok.json()) as any).token;
  // a Full session on a clean folder: its own token is what a session (any session) would hold
  const full = await call(admin, 'POST', '/__api/sessions', { title: 'clean', cwd: ws });
  expect(full.status).toBe(201);
  fullToken = (await until(() => started(full.json.id) && JSON.parse(fs.readFileSync(path.join(ws, `${full.json.id}.json`), 'utf8')))).token;
}, 60_000);
afterAll(async () => {
  for (const k of kids) {
    const gone = k.exitCode !== null || k.signalCode !== null ? Promise.resolve() : new Promise((r) => k.once('exit', r));
    k.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => k.kill('SIGKILL'))]);
  }
  if (!tag) return;
  // The egress container and its two networks belong to the host INSTANCE and outlive it by design (the next start reuses
  // them); this instance never starts again. Only what carries its own label — and only once the host is gone.
  const own = `label=arigami.sandbox.instance=${tag}`;
  const ids = (...a: string[]) => String(spawnSync('docker', a, { encoding: 'utf8' }).stdout || '').split(/\s+/).filter(Boolean);
  const containers = ids('ps', '-aq', '--filter', own);
  if (containers.length) spawnSync('docker', ['rm', '-f', ...containers]);
  const networks = ids('network', 'ls', '-q', '--filter', own);
  if (networks.length) spawnSync('docker', ['network', 'rm', ...networks]);
}, 60_000);

async function fullOn(cwd: string) {
  const r = await call(admin, 'POST', '/__api/sessions', { title: 'on-written', cwd });
  const id = r.json.id || (await call(admin, 'GET', '/__api/sessions')).json.find((s: any) => s.cwd === cwd && s.title === 'on-written')?.id;
  return { r, id: id as string };
}

test.skipIf(!haveDocker())('a Full session on the folder, or a subfolder, never starts its engine there; the answer names the ways back', async () => {
  for (const cwd of [repo, path.join(repo, 'sub')]) {
    const { r, id } = await fullOn(cwd);
    await Bun.sleep(800);
    expect(id && started(id)).toBeFalsy();
    const said = JSON.stringify(r.json) + JSON.stringify((await call(admin, 'GET', `/__api/sessions/${id}/chat`)).json);
    expect(said).toMatch(/written by a restricted session/);
  }
  expect(leaked()).toBe(false);
});

test.skipIf(!haveDocker())('open anyway: a session token gets 403; the owner (an admin person) can, and the engine then starts', async () => {
  const { id } = await fullOn(repo);
  expect(id).toBeTruthy();
  const bySession = await call(fullToken, 'POST', `/__api/sessions/${id}/taint/open-anyway`, {});
  expect(bySession.status).toBe(403);
  expect((await call(fullToken, 'POST', `/__api/sessions/${id}/restart`, {})).status).not.toBe(200);
  expect(started(id)).toBe(false);
  const byOwner = await call(admin, 'POST', `/__api/sessions/${id}/taint/open-anyway`, {});
  expect(byOwner.status).toBe(200);
  expect(byOwner.json.warning).toMatch(/with your rights/);
  expect(byOwner.json.path).toBe(fs.realpathSync(repo));
  await call(admin, 'POST', `/__api/sessions/${id}/restart`, {});
  await until(() => started(id), 10000);
  // the host's own git there stays sandboxed regardless (the registry is unchanged)
  expect((await call(admin, 'GET', `/__api/taint?path=${encodeURIComponent(repo)}`)).json).toMatchObject({ tainted: true, writers: ['sess_gone'] });
});

test.skipIf(!haveDocker())('import: owner only; a clean clone with none of the planted config or hooks, its files intact, free to open Full', async () => {
  expect((await call(fullToken, 'POST', '/__api/taint/import', { path: repo })).status).toBe(403);
  expect((await call(fullToken, 'POST', '/__api/taint/rebuild', {})).status).toBe(403);
  const r = await call(admin, 'POST', '/__api/taint/import', { path: repo });
  expect(r.status).toBe(201);
  const dest = r.json.path as string;
  expect(fs.readFileSync(path.join(dest, 'f'), 'utf8')).toBe('work\n');
  expect(fs.readFileSync(path.join(dest, 'sub', 'g'), 'utf8')).toBe('more\n');
  const cfgText = fs.readFileSync(path.join(dest, '.git', 'config'), 'utf8');
  expect(cfgText).not.toMatch(/fsmonitor|fsm/);
  expect(fs.existsSync(path.join(dest, '.git', 'hooks', 'post-checkout'))).toBe(false);
  expect(fs.existsSync(path.join(dest, '.git', 'fsm'))).toBe(false);
  expect((await call(admin, 'GET', `/__api/taint?path=${encodeURIComponent(dest)}`)).json.tainted).toBe(false);
  // a Full session opens the clean clone normally
  const s = await call(admin, 'POST', '/__api/sessions', { title: 'imported', cwd: dest });
  expect(s.status).toBe(201);
  await until(() => started(s.json.id), 10000);
  // a folder no restricted session wrote has nothing to import
  expect((await call(admin, 'POST', '/__api/taint/import', { path: dest })).status).toBe(409);
  expect(leaked()).toBe(false);
}, 120_000);

test.skipIf(!haveDocker())('reading the registry: allowed to the owner and to a Full session token', async () => {
  const a = await call(admin, 'GET', '/__api/taint');
  expect(a.status).toBe(200);
  expect(a.json.lost).toBe(false);
  expect(a.json.entries.some((e: any) => e.path === fs.realpathSync(repo))).toBe(true);
  expect((await call(fullToken, 'GET', `/__api/taint?path=${encodeURIComponent(repo)}`)).status).toBe(200);
});

test.skipIf(!haveDocker())('use this folder anyway: owner only — a session token gets 403 for the session and the profile switch', async () => {
  expect((await call(fullToken, 'POST', '/__api/taint/folder-anyway', { profile: 'worker' })).status).toBe(403);
  const sessions = (await call(admin, 'GET', '/__api/sessions')).json as any[];
  const someone = sessions.find((x) => x.title === 'clean')!.id;
  expect((await call(fullToken, 'POST', `/__api/sessions/${someone}/folder/use-anyway`, {})).status).toBe(403);
  expect((await call(admin, 'POST', `/__api/sessions/${someone}/folder/use-anyway`, {})).status).toBe(400); // a Full session needs none
  const on = await call(admin, 'POST', '/__api/taint/folder-anyway', { profile: 'worker' });
  expect(on.status).toBe(200);
  expect(on.json.warning).toMatch(/read and write everything under it/);
  expect(Object.keys((await call(fullToken, 'GET', '/__api/taint/folder-anyway')).json.profiles)).toEqual(['worker']);
  expect((await call(admin, 'POST', '/__api/taint/folder-anyway', { profile: 'worker', on: false })).json.profiles).toEqual({});
});
