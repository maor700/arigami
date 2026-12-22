// The linked worktree the host makes for a ticket session: a RESTRICTED session gets a repo of its own instead of working in
// it, so deleting that session must take both — and never a worktree it was not made for, or one with work in it.
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const haveDocker = () => spawnSync('docker', ['image', 'inspect', 'arigami-sandbox:latest']).status === 0;

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const { cfg } = await import('./server/lib/config.ts');
  cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
  cfg.reposDir = path.join(D, 'repos');
  const sbx = await import('./server/lib/sandbox.ts');
  const rr = await import('./server/lib/restricted-repo.ts');
  const taint = await import('./server/lib/taint.ts');
  const merge = await import('./server/merge.ts');
  const store = new Map();
  sbx.setSandboxRunDeps(() => [...store.values()], (p) => p);
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); if (p.metadata) s.metadata = { ...s.metadata, ...p.metadata }; },
    setCwd: (id, cwd) => { store.get(id).cwd = cwd; }, routeRun: (c, a, o) => sbx.routeRun(c, a, o), sidecar: false, workRoots: [], untildify: (p) => p });
  merge.setSandboxRun((c, a, o) => sbx.routeRun(c, a, o));
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  const owner = path.join(D, 'repos', 'owner'); fs.mkdirSync(owner, { recursive: true });
  g(owner, 'init', '-q', '-b', 'main'); g(owner, 'config', 'user.email', 'o@b'); g(owner, 'config', 'user.name', 'owner');
  fs.writeFileSync(path.join(owner, 'app.txt'), 'v1\\n'); g(owner, 'add', '-A'); g(owner, 'commit', '-qm', 'base');
  const sess = (id, cwd, metadata = {}) => { const s = { id, profile: { name: 'p' }, cwd, metadata }; store.set(id, s); return s; };
  const inBox = (dir, cmd) => sbx.routeRun(dir, ['sh', '-c', cmd], { timeoutMs: 120000 });
  process.env.SANDBOX_TEST_SECRET = 'HOST-SECRET';
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('rticket-'), ARIGAMI_PORT: '3508', HOME: tmpDir('rticket-home-') }, { timeout: 120_000 }); // docker runs: slow under a loaded machine
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};


test.skipIf(!haveDocker())('deleted with its session when the host made it for that session; kept when reused, changed, or another session is in it', () => {
  const o = run(`
    const reap = await import('./server/reap.ts'), state = await import('./server/state.ts');
    const list = []; const out = {};
    for (const kind of ['made', 'reused', 'changed', 'shared']) {
      const wt = path.join(D, 'repos', 'owner-' + kind); g(owner, 'worktree', 'add', '-q', wt, '-b', kind);
      const s = sess('sess_' + kind, wt, { worktree: wt, branch: kind, base: 'main', ...(kind === 'reused' ? {} : { cleanup: ['true'] }) });
      const fork = await rr.makeOwnRepo(s);
      if (kind === 'changed') fs.writeFileSync(path.join(wt, 'owner-edit.txt'), 'x');
      if (kind === 'shared') state.createSession({ title: 'o', cwd: wt });
      const r = await reap.reapSession(s, { worktree: true });
      out[kind] = { own: r.ownRepo, forkGone: !fs.existsSync(fork.path), there: fs.existsSync(wt), outcome: r.worktree?.outcome || null };
      await sbx.stopWarmExec(s.id);
    }
    out.branches = g(owner, 'branch', '--format=%(refname:short)').split('\\n');
    await sbx.stopWarmExec('_exec');
    emit(out);
  `);
  for (const k of ['made', 'reused', 'changed', 'shared']) expect([k, o[k].own, o[k].forkGone]).toEqual([k, { removed: true }, true]);
  expect([o.made.there, o.made.outcome]).toEqual([false, 'removed']);
  expect([o.reused.there, o.reused.outcome]).toEqual([true, null]);
  expect([o.changed.there, o.changed.outcome]).toEqual([true, 'kept']);
  expect([o.shared.there, o.shared.outcome]).toEqual([true, null]);
}, 150_000);
