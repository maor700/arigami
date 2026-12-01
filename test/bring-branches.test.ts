// What comes back from a session's own repo, branch by branch: one whose name the host does not take (`fix/#123`, `a+b`), or one too many,
// is left out and SAID; the rest come back, a merge goes on, and the repo is removed at the end unless a left-out branch holds commits
// nothing else has. A child's repo made from such a parent, and an import, take every branch.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync, spawnSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, store = new Map(), said = [];
  const { cfg } = await import('./server/lib/config.ts'); cfg.reposDir = path.join(D, 'repos');
  const rr = await import('./server/lib/restricted-repo.ts'), taint = await import('./server/lib/taint.ts');
  const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, c) => { store.get(id).cwd = c; }, say: (id, text) => said.push([id, text]),
    routeRun: async (cwd, argv) => { const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; }, sidecar: false, workRoots: [], untildify: (p) => p });
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); return p; };
  const owner = mk(path.join(D, 'repos', 'owner'));
  const sess = (id, cwd, x = {}) => { const s = { id, profile: { name: 'p', parent: null }, cwd, metadata: {}, ...x }; store.set(id, s); return s; };
  const commit = (d, branch, text) => { g(d, 'config', 'user.email', 's@b'); g(d, 'config', 'user.name', 's'); g(d, 'checkout', '-q', '-B', branch, 'main'); fs.writeFileSync(path.join(d, 'w'), text); g(d, 'add', '-A'); g(d, 'commit', '-qm', text); return g(d, 'rev-parse', 'HEAD'); };
  const landed = (id) => g(owner, 'for-each-ref', '--format=%(refname)', 'refs/remotes/restricted/' + id).split('\\n').filter(Boolean).map((r) => r.slice(('refs/remotes/restricted/' + id + '/').length));
  const ODD = ['fix/#123', 'a+b', 'x@y', 'naïve', 'q%s', '_lead', "it's"];
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('brb-'), ARIGAMI_PORT: '3534', HOME: tmpDir('brb-h-') }, { timeout: 100_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('unusual branch names: the others come back, each left-out one is named to the owner once, the session\'s own branch is merged from', () => {
  const o = run(`
    const s = sess('sess_a', owner); await rr.makeOwnRepo(s); const tip = commit(s.cwd, 'work/ok', 'ok'); for (const b of ODD) commit(s.cwd, b, b);
    const r = await rr.bringBack(s); await rr.bringBack(s); rr.afterTurn('sess_a'); await Bun.sleep(800); rr.afterTurn('sess_a'); await Bun.sleep(800);
    emit({ ok: r.ok, reason: r.reason || '', landed: landed('sess_a'), same: g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'work/ok')) === tip, skipped: ODD.map((b) => (r.skipped || []).some((x) => x.includes(b))), said: said.filter(([, t]) => /not brought back/.test(t)).length, named: ODD.every((b) => said.some(([, t]) => t.includes(b))), rec: Object.keys(s.metadata.fork.notBrought || {}).sort().join() === [...ODD].sort().join() });
  `);
  expect(o).toEqual({ ok: true, reason: '', landed: ['main', 'work/ok'], same: true, skipped: [true, true, true, true, true, true, true], said: 1, named: true, rec: true });
});

test('more than 64 branches: 64 come back, the session\'s own branch among them, the rest are said', () => {
  const o = run(`
    const s = sess('sess_m', owner); await rr.makeOwnRepo(s); g(s.cwd, 'config', 'user.email', 's@b'); g(s.cwd, 'config', 'user.name', 's'); for (let i = 0; i < 80; i++) { const b = 'b' + String(i).padStart(3, '0'); const c = execFileSync('git', ['-C', s.cwd, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', b], { encoding: 'utf8' }).trim(); g(s.cwd, 'update-ref', 'refs/heads/' + b, c); }
    const tip = commit(s.cwd, 'zz/mine', 'mine'); s.metadata.branch = 'zz/mine'; const r = await rr.bringBack(s);
    emit({ ok: r.ok, reason: r.reason || '', n: landed('sess_m').length, mine: g(owner, 'rev-parse', '--verify', '-q', rr.restrictedRef('sess_m', 'zz/mine')) === tip, skipped: (r.skipped || []).length });
  `);
  expect(o).toEqual({ ok: true, reason: '', n: 64, mine: true, skipped: 18 });
}, 60_000);

test('one branch the owner\'s repo cannot take (a name in the way): the others come back', () => {
  const o = run(`
    const s = sess('sess_d', owner); await rr.makeOwnRepo(s); commit(s.cwd, 'topic', 'one'); const a = await rr.bringBack(s); g(s.cwd, 'checkout', '-q', 'main'); g(s.cwd, 'branch', '-qD', 'topic'); const tip = commit(s.cwd, 'topic/sub', 'two'), z = commit(s.cwd, 'zeta', 'three');
    const r = await rr.bringBack(s); emit({ first: a.ok, ok: r.ok, reason: r.reason || '', zeta: g(owner, 'rev-parse', rr.restrictedRef('sess_d', 'zeta')) === z, skipped: (r.skipped || []).filter((x) => x.includes('topic/sub')).length });
  `);
  expect(o).toEqual({ first: true, ok: true, reason: '', zeta: true, skipped: 1 });
});

test('delete: a left-out branch with commits of its own keeps the repo and is named; with none, or once it is renamed, the repo goes', () => {
  const o = run(`
    const s = sess('sess_k', owner); await rr.makeOwnRepo(s); commit(s.cwd, 'ok', 'ok'); const at = s.metadata.fork.path; g(s.cwd, 'branch', 'same+tip', 'ok'); const t = sess('sess_t', owner); await rr.makeOwnRepo(t); commit(t.cwd, 'only+here', 'mine');
    const keep = await rr.removeOwnRepo(t), kept = fs.existsSync(t.metadata.fork.path); g(t.cwd, 'branch', '-m', 'only+here', 'only-here'); const after = await rr.removeOwnRepo(t);
    const r = await rr.removeOwnRepo(s); emit({ same: r.removed, gone: !fs.existsSync(at), keep: keep.removed, why: keep.reason || '', kept, after: after.removed, landed: landed('sess_t') });
  `);
  expect(o).toMatchObject({ same: true, gone: true, keep: false, kept: true, after: true, landed: ['main', 'only-here'] });
  expect(o.why).toMatch(/only\+here/);
});

test('a child\'s repo made from such a parent, and an import of it: every branch, whatever its name and however many', () => {
  const o = run(`
    const p = sess('sess_p', owner); await rr.makeOwnRepo(p); for (const b of ODD) commit(p.cwd, b, b); for (let i = 0; i < 80; i++) g(p.cwd, 'update-ref', 'refs/heads/n' + i, 'main'); g(p.cwd, 'checkout', '-q', 'fix/#123');
    const k = sess('sess_c', p.cwd, { profile: { name: 'p', parent: 'sess_p' }, metadata: { forkPending: { branch: 'child/x', base: 'main' } } }), f = await rr.makeOwnRepo(k); const h = sess('sess_h', p.cwd, { profile: { name: 'p', parent: 'sess_p' } }), f2 = await rr.makeOwnRepo(h);
    const im = await rr.importClean(p.cwd), heads = (d) => g(d, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split('\\n').filter((x) => !/HEAD$/.test(x)).length;
    emit({ kind: f.kind, n: heads(k.cwd), on: g(k.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), detached: g(h.cwd, 'rev-parse', 'HEAD') === g(p.cwd, 'rev-parse', 'fix/#123'), im: im.error || heads(im.path) });
  `);
  expect(o).toEqual({ kind: 'bundle', n: 88, on: 'child/x', detached: true, im: 88 });
}, 60_000);
