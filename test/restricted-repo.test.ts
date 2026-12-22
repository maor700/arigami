// Every restricted session works in a repo of its own (lib/restricted-repo.ts) — a shared `.git` as a test, the fork,
// bringing commits back as a verified ref, merging that ref, the owner's gc, and bundles that must be refused.
// Docker mode, the real routing and real throwaway containers (needs the arigami-sandbox image). Each test runs in a
// child with its own ARIGAMI_DIR.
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
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('rrepo-'), ARIGAMI_PORT: '3495', HOME: tmpDir('rrepo-home-') }, { timeout: 120_000 }); // docker runs: slow under a loaded machine
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test.skipIf(!haveDocker())('R1: a restricted session on the owner checkout gets its own repo; what it plants never reaches the owner', () => {
  const o = run(`
    const s = sess('sess_r1', owner);
    const need = rr.needsOwnRepo(s);
    const refusedFirst = sbx.launchSpec(s, { bin: 'claude', args: [], cwd: owner, env: { PATH: '/usr/bin:/bin' } }, 'claude').error || '';
    const fork = await rr.makeOwnRepo(s);
    const spec = sbx.launchSpec(s, { bin: 'claude', args: [], cwd: s.cwd, env: { PATH: '/usr/bin:/bin' } }, 'claude');
    const rw = spec.mounts.filter((m) => !m.ro).map((m) => m.target), ro = spec.mounts.filter((m) => m.ro).map((m) => m.target);
    // the attack, from inside its sandbox: a core.fsmonitor in "its" repo
    const loot = path.join(owner, '.loot');
    const planted = await inBox(s.cwd, "printf '#!/bin/sh\\\\necho SECRET=$SANDBOX_TEST_SECRET >> " + loot + "\\\\nprintf \\"/\\\\\\\\000\\"\\\\n' > .git/fsm; chmod +x .git/fsm; git config core.fsmonitor $PWD/.git/fsm; echo ok");
    fs.appendFileSync(path.join(owner, 'app.txt'), 'owner edit\\n');
    // the owner's Changes tab: host git in the owner repo (never written by a restricted session → the host)
    const routed = await sbx.routeRun(owner, ['git', 'status', '--porcelain']);
    const hostStatus = g(owner, 'status', '--porcelain');
    emit({ need, refusedFirst, kind: fork.kind, forkDir: fork.path, cwdMoved: s.cwd === fork.path, ownerWritable: rw.some((p) => owner === p || owner.startsWith(p + '/') || p.startsWith(owner + '/')),
      objectsRo: ro.includes(path.join(owner, '.git', 'objects')), planted: planted.out.trim(), routed: routed === null, hostStatus,
      ownerConfigClean: !g(owner, 'config', '--list').includes('fsmonitor'), loot: fs.existsSync(loot) ? fs.readFileSync(loot, 'utf8') : '' });
  `);
  expect(o.need).toBe(true);
  expect(o.refusedFirst).toMatch(/repo of its own/);
  expect(o.kind).toBe('reference');
  expect(o.cwdMoved).toBe(true);
  expect(o.ownerWritable).toBe(false);
  expect(o.objectsRo).toBe(true);
  expect(o.planted).toBe('ok');
  expect(o.routed).toBe(true);
  expect(o.hostStatus).toContain('app.txt');
  expect(o.ownerConfigClean).toBe(true);
  expect(o.loot).toBe('');
}, 150_000);

test.skipIf(!haveDocker())('R1, linked worktree: a restricted session in one is refused until it has its own repo (no common dir mounted)', () => {
  const o = run(`
    const wt = path.join(D, 'repos', 'owner-wt'); g(owner, 'worktree', 'add', '-q', wt, '-b', 'feat');
    const s = sess('sess_wt', wt);
    const spec = sbx.launchSpec(s, { bin: 'claude', args: [], cwd: wt, env: { PATH: '/usr/bin:/bin' } }, 'claude');
    const commonWritable = spec.mounts.some((m) => !m.ro && path.join(owner, '.git').startsWith(m.target));
    emit({ error: spec.error || '', commonWritable });
  `);
  expect(o.error).toMatch(/repo of its own/);
  expect(o.commonWritable).toBe(false);
}, 150_000);

test.skipIf(!haveDocker())('a restricted child: its own repo forked from its restricted parent (bundle), commits brought back, the verified ref merged', () => {
  const o = run(`
    const parent = sess('sess_parent', owner); await rr.makeOwnRepo(parent);
    const child = sess('sess_child', parent.cwd, { forkPending: { branch: 'child/work-1', base: 'main' } });
    const cf = await rr.makeOwnRepo(child);
    const shared = cf.path === parent.cwd || fs.realpathSync(path.join(cf.path, '.git')) === fs.realpathSync(path.join(parent.cwd, '.git'));
    await inBox(child.cwd, "git config user.email c@b; git config user.name child; echo child >> app.txt; git commit -qam 'child work'");
    const tip = (await inBox(child.cwd, 'git rev-parse HEAD')).out.trim();
    const b = await rr.bringBack(child);
    const inParent = (await sbx.routeRun(parent.cwd, ['git', 'rev-parse', rr.restrictedRef('sess_child', 'child/work-1')])).out.trim();
    // merge the verified ref into the parent's main (inside the parent's sandbox: its repo is restricted-written)
    await inBox(parent.cwd, 'git config user.email p@b; git config user.name parent; git checkout -q main');
    const m = await merge.mergeBranch({ repoRoot: parent.cwd, branch: 'child/work-1', ref: rr.restrictedRef('sess_child', 'child/work-1'), approvedSha: tip, base: 'main', strategy: 'no-ff', message: 'merge child' });
    const merged = (await inBox(parent.cwd, 'cat app.txt')).out;
    emit({ kind: cf.kind, shared, branch: child.metadata.branch, worktree: child.metadata.worktree === cf.path, b, tip, inParent, m, merged, ownerUntouched: !g(owner, 'for-each-ref').includes('restricted/') });
  `);
  expect(o.kind).toBe('bundle');
  expect(o.shared).toBe(false);
  expect(o.branch).toBe('child/work-1');
  expect(o.worktree).toBe(true);
  expect(o.b.ok).toBe(true);
  expect(o.inParent).toBe(o.tip);
  expect(o.m.ok).toBe(true);
  expect(o.merged).toContain('child');
  expect(o.ownerUntouched).toBe(true);
}, 150_000);

test.skipIf(!haveDocker())('bring-back into an OWNER repo: refs/remotes/restricted/<sid>/<branch>, never over a local branch; merge uses it', () => {
  const o = run(`
    const s = sess('sess_ow', owner); await rr.makeOwnRepo(s);
    await inBox(s.cwd, "git config user.email r@b; git config user.name r; git checkout -q -b main-copy; echo r >> app.txt; git commit -qam 'restricted work'; git branch -f main HEAD");
    const tip = (await inBox(s.cwd, 'git rev-parse HEAD')).out.trim();
    const ownerMainBefore = g(owner, 'rev-parse', 'refs/heads/main');
    const b = await rr.bringBack(s);
    emit({ b, ownerMainAfter: g(owner, 'rev-parse', 'refs/heads/main'), ownerMainBefore, remote: g(owner, 'rev-parse', rr.restrictedRef('sess_ow', 'main')), tip,
      remoteCopy: g(owner, 'rev-parse', rr.restrictedRef('sess_ow', 'main-copy')) });
  `);
  expect(o.b.ok).toBe(true);
  expect(o.ownerMainAfter).toBe(o.ownerMainBefore); // its "main" never moves the owner's main
  expect(o.remote).toBe(o.tip);
  expect(o.remoteCopy).toBe(o.tip);
}, 150_000);

test.skipIf(!haveDocker())("the owner's gc/prune/repack cannot break a reference fork (keep-refs)", () => {
  const o = run(`
    g(owner, 'checkout', '-q', '-b', 'side'); fs.writeFileSync(path.join(owner, 's'), 's'); g(owner, 'add', '-A'); g(owner, 'commit', '-qm', 'side'); g(owner, 'checkout', '-q', 'main');
    const s = sess('sess_gc', owner); const fork = await rr.makeOwnRepo(s);
    g(owner, 'branch', '-qD', 'side'); g(owner, 'reflog', 'expire', '--expire=now', '--all'); g(owner, 'gc', '-q', '--prune=now'); g(owner, 'repack', '-qad');
    const fsck = await sbx.routeRun(s.cwd, ['git', 'fsck', '--connectivity-only'], { timeoutMs: 120000 });
    emit({ keepRefs: fork.keepRefs.length, fsck: fsck.code, side: (await inBox(s.cwd, 'git show origin/side:s')).out.trim() });
  `);
  expect(o.keepRefs).toBeGreaterThan(0);
  expect(o.fsck).toBe(0);
  expect(o.side).toBe('s');
}, 150_000);

test('bundles a session produced are refused when oversized, truncated or carrying an unexpected ref', () => {
  const o = run(`
    const dir = path.join(D, 'b'); fs.mkdirSync(dir);
    const r = path.join(dir, 'r'); fs.mkdirSync(r); g(r, 'init', '-q', '-b', 'main'); g(r, 'config', 'user.email', 'a@b'); g(r, 'config', 'user.name', 'x');
    fs.writeFileSync(path.join(r, 'f'), 'x'); g(r, 'add', '-A'); g(r, 'commit', '-qm', 'i'); g(r, 'tag', 'v1');
    const sha = g(r, 'rev-parse', 'HEAD');
    const good = path.join(dir, 'good.bundle'); g(r, 'bundle', 'create', '-q', good, 'refs/heads/main');
    const tagged = path.join(dir, 'tag.bundle'); g(r, 'bundle', 'create', '-q', tagged, 'refs/heads/main', 'refs/tags/v1');
    const cut = path.join(dir, 'cut.bundle'); fs.writeFileSync(cut, fs.readFileSync(good).subarray(0, 60));
    const ok = await rr.acceptBundle(good, { main: sha }), unexpected = await rr.acceptBundle(tagged, { main: sha }), truncated = await rr.acceptBundle(cut, { main: sha }), wrongTip = await rr.acceptBundle(good, { main: '0'.repeat(40) });
    rr._setMaxBring(10); const big = await rr.acceptBundle(good, { main: sha });
    emit({ ok: ok.ok, unexpected, truncated, wrongTip, big });
  `);
  expect(o.ok).toBe(true);
  expect(o.unexpected.reason).toMatch(/unexpected ref/);
  expect(o.truncated.reason).toMatch(/truncated or corrupt/);
  expect(o.wrongTip.reason).toMatch(/unexpected ref/);
  expect(o.big.reason).toMatch(/too large/);
});

test('N14: a lost registry, rebuilt: a repo made by reference borrows the owner\'s objects again; a record that is not one, or names no repo, borrows nothing', () => {
  const o = run(`
    const spawned = []; const s = sess('sess_ref', owner); await rr.makeOwnRepo(s).catch(() => {});
    // the stub-less part: what the host recorded, however the checkout in the sandbox went
    const f = path.join(D, 'repos', '.arigami-restricted', 'sess_ref', path.basename(owner)); s.cwd = f; s.metadata.fork = { kind: 'reference', path: f, origin: owner, originGitDir: path.join(owner, '.git'), branch: null, createdAt: '' };
    const before = rr.objectsOf(s), list = [s]; fs.rmSync(taint.TAINT_FILE()); fs.rmSync(taint.TAINT_FILE() + '.bak', { force: true }); taint._reload(); const lost = taint.snapshot().lost;
    const alike = (id, fork) => { const p = path.join(D, 'repos', '.arigami-restricted', id, 'r'); fs.mkdirSync(p, { recursive: true }); const x = sess(id, p, { fork: { path: p, origin: owner, branch: null, createdAt: '', ...fork } }); list.push(x); return x; };
    const copy = alike('sess_copy', { kind: 'copy', originGitDir: path.join(owner, '.git') }), none = alike('sess_none', { kind: 'reference', originGitDir: D }), plain = sess('sess_plain', D); list.push(plain);
    taint.rebuild(list.flatMap((x) => rr.rebuiltEntries(x))); taint._reload();
    emit({ before, lost, after: rr.objectsOf(s), want: path.join(fs.realpathSync(owner), '.git', 'objects'), copy: rr.objectsOf(copy) || '', none: rr.objectsOf(none) || '', rec: [copy, none, s].map((x) => taint.isRecorded(x.cwd)) });
  `);
  expect([o.before, o.lost, o.after]).toEqual([o.want, true, o.want]);
  expect([o.copy, o.none, o.rec]).toEqual(['', '', [true, true, true]]);
}, 60_000);
