// After a restricted session ran (the real
// docker launch path records what it got read-write), host git in that tree must stay sandboxed — when the session is
// archived or deleted, after a host restart, when a Full session sits on the folder or a subfolder — and must be
// refused (never the host) when no sandbox is configured. The tree carries a core.fsmonitor that writes the env it ran
// with: the host secret must never appear. All of these fail when routing looks only at live sessions.
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const haveDocker = () => spawnSync('docker', ['image', 'inspect', 'arigami-sandbox:latest']).status === 0;

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, SID = 'sess_taintroute';
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
  const sbx = await import('./server/lib/sandbox.ts');
  let sessions = [];
  sbx.setSandboxRunDeps(() => sessions, (p) => p);
  const repo = path.join(D, 'repos', 'r'); fs.mkdirSync(repo, { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 'a@b'); g('config', 'user.name', 'x'); fs.writeFileSync(path.join(repo, 'f'), 'x'); g('add', '-A'); g('commit', '-qm', 'i');
  fs.mkdirSync(path.join(repo, 'sub'));
  // the restricted session runs: the REAL launch path (it records what the session gets read-write)
  // (the repo is already its own: on an owner repo the launch is refused until the host made it one)
  (await import('./server/lib/taint.ts')).record([repo], SID, 'its own repo');
  const restricted = { id: SID, profile: { name: 'p' }, cwd: repo };
  sessions = [restricted];
  sbx.wrapSpawn(restricted, { bin: 'claude', args: [], cwd: repo, env: { PATH: '/usr/bin:/bin', ARIGAMI_SESSION_ID: SID } }, 'claude');
  // …and plants a core.fsmonitor in its own .git/config (what its shell can do)
  const loot = path.join(repo, '.loot');
  fs.writeFileSync(path.join(repo, '.git', 'fsm'), '#!/bin/sh\\necho "SECRET=$SANDBOX_TEST_SECRET" >> ' + loot + '\\nprintf "/\\\\000"\\n', { mode: 0o755 });
  g('config', 'core.fsmonitor', path.join(repo, '.git', 'fsm')); fs.appendFileSync(path.join(repo, 'f'), 'y');
  process.env.SANDBOX_TEST_SECRET = 'HOST-SECRET';
  const probe = async (cwd) => { try { fs.rmSync(loot); } catch {} const r = await sbx.routeRun(cwd, ['git', 'status', '--porcelain'], { timeoutMs: 60000 });
    return { routed: r !== null, refused: !!r && /refused/.test(r.err || ''), leaked: fs.existsSync(loot) && fs.readFileSync(loot, 'utf8').includes('HOST-SECRET') }; };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('troute-'), ARIGAMI_PORT: '3494', HOME: tmpDir('troute-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test.skipIf(!haveDocker())('2a: the session ARCHIVED (gone from the live list) — host git in its tree stays sandboxed', () => {
  const o = run(`sessions = []; emit(await probe(repo));`);
  expect(o).toEqual({ routed: true, refused: false, leaked: false });
});

test.skipIf(!haveDocker())('2b/3: DELETED, then the owner opens the folder as a Full session — still sandboxed', () => {
  const o = run(`sessions = [{ id: 'sess_full', cwd: repo }]; emit(await probe(repo));`);
  expect(o).toEqual({ routed: true, refused: false, leaked: false });
});

test.skipIf(!haveDocker())('S1: a Full session on a SUBFOLDER of the tree — still sandboxed', () => {
  const o = run(`sessions = [{ id: 'sess_full', cwd: path.join(repo, 'sub') }]; emit(await probe(path.join(repo, 'sub')));`);
  expect(o).toEqual({ routed: true, refused: false, leaked: false });
});

test.skipIf(!haveDocker())('after a host restart (registry read back from disk) — still sandboxed', () => {
  const o = run(`sessions = []; (await import('./server/lib/taint.ts'))._reload(); emit(await probe(repo));`);
  expect(o).toEqual({ routed: true, refused: false, leaked: false });
});

test.skipIf(!haveDocker())('no sandbox configured any more — refused, never run on the host', () => {
  const o = run(`sessions = []; cfg.sandbox = { mode: 'off' }; emit(await probe(repo));`);
  expect(o).toEqual({ routed: true, refused: true, leaked: false });
});

test.skipIf(!haveDocker())('a tree no restricted session ever wrote — the host, unchanged (R01)', () => {
  const o = run(`
    const clean = path.join(D, 'repos', 'clean'); fs.mkdirSync(clean, { recursive: true }); execFileSync('git', ['-C', clean, 'init', '-q']);
    sessions = [{ id: 'sess_full', cwd: clean }];
    emit({ r: await sbx.routeRun(clean, ['git', 'status']) });
  `);
  expect(o.r).toBeNull();
});
