// (h) The warm per-session exec container (docker mode, lib/sandbox.ts): host git in a restricted tree runs by
// `docker exec` in one container per (session, mount set) instead of a throwaway `docker run` per call. Same mounts
// (only that tree), no network, reaped children, byte-exact output; gone after idle, on a timeout, with its session;
// a container removed under it is replaced, never the host.
import { test, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const haveDocker = () => spawnSync('docker', ['image', 'inspect', 'arigami-sandbox:latest']).status === 0;
const SID = `sess_warm_${crypto.randomBytes(4).toString('hex')}`;
const mine = () => String(spawnSync('docker', ['ps', '-aq', '--filter', `label=arigami.sandbox.session=${SID}`], { encoding: 'utf8' }).stdout || '').split(/\s+/).filter(Boolean);
afterAll(() => { const ids = mine(); if (ids.length) spawnSync('docker', ['rm', '-f', ...ids]); });

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, SID = ${JSON.stringify(SID)};
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
  const repo = path.join(D, 'repos', 'r'), sib = path.join(D, 'repos', 'sibling');
  for (const d of [repo, sib]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(sib, 'secret'), 'SIBLING');
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 'a@b'); g('config', 'user.name', 'x'); fs.writeFileSync(path.join(repo, 'f'), 'x'); g('add', '-A'); g('commit', '-qm', 'i');
  fs.appendFileSync(path.join(repo, 'f'), 'y');
  taint.record([repo], SID, 'test');
  sbx.setSandboxRunDeps(() => [{ id: SID, profile: { name: 'p' }, cwd: repo }], (p) => p);
  const ids = () => execFileSync('docker', ['ps', '-q', '--filter', 'label=arigami.sandbox.session=' + SID], { encoding: 'utf8' }).split(/\\s+/).filter(Boolean);
  const sh = (cmd, o = {}) => sbx.routeRun(repo, ['sh', '-c', cmd], { timeoutMs: 60000, ...o });
`;
const run = (body: string, env: Record<string, string> = {}) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('warm-'), ARIGAMI_PORT: '3501', HOME: tmpDir('warm-home-'), ...env }, { timeout: 120_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test.skipIf(!haveDocker())('calls reuse one container; output byte-exact; PID 1 reaps; only the tree is mounted; stopWarmExec removes it', () => {
  const o = run(`
    const a = await sbx.routeRun(repo, ['git', 'status', '--porcelain'], { timeoutMs: 60000 });
    const first = ids();
    const b = await sh('cat /proc/1/cmdline | tr "\\\\0" " "; echo; cat ' + JSON.stringify(path.join(sib, 'secret')) + ' 2>&1 || true');
    const second = ids();
    await sbx.stopWarmExec(SID);
    emit({ porcelain: a.out, code: a.code, first: first.length, same: first.join() === second.join(), init: b.out.split('\\n')[0], sibling: b.out.includes('SIBLING'), after: ids().length });
  `);
  expect(o.porcelain).toBe(' M f\n');
  expect(o.code).toBe(0);
  expect(o.first).toBe(1);
  expect(o.same).toBe(true);
  expect(o.init).toMatch(/^\/sbin\/docker-init|init/);
  expect(o.sibling).toBe(false);
  expect(o.after).toBe(0);
}, 150_000);

test.skipIf(!haveDocker())('idle: the container goes after ARIGAMI_SANDBOX_EXEC_IDLE_MS', () => {
  const o = run(`
    await sh('true'); const up = ids().length;
    await new Promise((r) => setTimeout(r, 4000));
    emit({ up, later: ids().length });
  `, { ARIGAMI_SANDBOX_EXEC_IDLE_MS: '1500' });
  expect(o).toEqual({ up: 1, later: 0 });
}, 150_000);

test.skipIf(!haveDocker())('a timeout takes the run AND its container; a container removed by hand is replaced; never the host', () => {
  const o = run(`
    const t = await sh('sleep 30', { timeoutMs: 2000 });
    const afterTimeout = ids().length;
    await sh('true'); const id1 = ids()[0];
    execFileSync('docker', ['rm', '-f', id1]);
    const back = await sh('echo in-box; test -f /.dockerenv && echo docker');
    emit({ tcode: t.code, afterTimeout, back: back.out, code: back.code, now: ids().length, changed: ids()[0] !== id1 });
    await sbx.stopWarmExec(SID);
  `);
  expect(o.tcode).not.toBe(0);
  expect(o.afterTimeout).toBe(0);
  expect(o.back).toBe('in-box\ndocker\n');
  expect(o.code).toBe(0);
  expect(o.changed).toBe(true);
}, 150_000);

test.skipIf(!haveDocker())('ARIGAMI_SANDBOX_EXEC_WARM=0: throwaway containers as before', () => {
  const o = run(`
    const a = await sbx.routeRun(repo, ['git', 'status', '--porcelain'], { timeoutMs: 60000 });
    emit({ porcelain: a.out, warm: ids().length });
  `, { ARIGAMI_SANDBOX_EXEC_WARM: '0' });
  expect(o).toEqual({ porcelain: ' M f\n', warm: 0 });
}, 150_000);

test.skipIf(!haveDocker())('the host exiting takes its warm containers with it; each lives at most an hour by itself (--rm)', () => {
  const o = run(`
    await sh('true');
    const id = ids()[0];
    const inspect = JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8' }))[0];
    emit({ up: ids().length, autoRemove: inspect.HostConfig.AutoRemove, cmd: inspect.Config.Cmd, network: inspect.HostConfig.NetworkMode });
  `);
  expect(o).toEqual({ up: 1, autoRemove: true, cmd: ['3600'], network: 'none' });
  expect(mine()).toEqual([]); // the child exited without stopWarmExec
}, 150_000);
