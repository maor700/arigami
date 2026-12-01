// The base a restricted child's own repo starts from (create_session `base`: "Branch/ref"): a branch, `origin/main`, a branch only the
// remote has, a tag, a commit — resolved where the repo is made from, to a commit, and the same one a linked worktree would start from.
// What is not one of these is an error, not the current commit.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync, spawnSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, store = new Map(), routed = [];
  const { cfg } = await import('./server/lib/config.ts'); cfg.reposDir = path.join(D, 'repos');
  const rr = await import('./server/lib/restricted-repo.ts'), taint = await import('./server/lib/taint.ts');
  const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, c) => { store.get(id).cwd = c; },
    routeRun: async (cwd, argv) => { routed.push(argv); const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; }, sidecar: process.env.SIDE === '1', workRoots: [path.join(D, 'repos')], untildify: (p) => p });
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); return p; };
  const commit = (d, t) => { fs.writeFileSync(path.join(d, 'f'), t); g(d, 'add', '-A'); g(d, 'commit', '-qm', t); return g(d, 'rev-parse', 'HEAD'); };
  // an upstream, and a clone of it that is behind on main, has a branch, a tag and a remote-only branch
  const up = mk(path.join(D, 'up')); commit(up, '1'); g(up, 'checkout', '-q', '-b', 'remote-only'); commit(up, 'ro'); g(up, 'checkout', '-q', 'main'); const owner = path.join(D, 'repos', 'owner'); fs.mkdirSync(path.join(D, 'repos'), { recursive: true }); execFileSync('git', ['clone', '-q', up, owner]); g(owner, 'config', 'user.email', 'a@b'); g(owner, 'config', 'user.name', 'x');
  commit(up, '2'); g(owner, 'fetch', '-q'); const c1 = g(owner, 'rev-parse', 'HEAD'); g(owner, 'checkout', '-q', '-b', 'feat'); commit(owner, 'feat'); g(owner, 'checkout', '-q', '-b', 'tmp'); const tagged = commit(owner, 'tagged'); g(owner, 'tag', '-a', 'v1', '-m', 'v1'); g(owner, 'tag', 'light'); g(owner, 'checkout', '-q', 'main'); g(owner, 'branch', '-qD', 'tmp'); g(owner, 'tag', 'feat', c1); g(owner, 'branch', 'odd#1+x', 'feat~0'); commit(owner, 'local');
  const sess = (id, cwd, base, x = {}) => { const s = { id, profile: { name: 'p', parent: x.parent || null }, cwd, metadata: { forkPending: { branch: 'child/w', ...(base === undefined ? {} : { base }) } } }; store.set(id, s); return s; };
  let n = 0; const from = async (cwd, base, x) => { const s = sess('sess_' + n++, cwd, base, x); try { await rr.makeOwnRepo(s); return [g(s.cwd, 'rev-parse', 'HEAD'), g(s.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), fs.readFileSync(path.join(s.cwd, 'f'), 'utf8')]; } catch (e) { return 'ERR ' + e.message; } };
  const BASES = { 'main': 'refs/heads/main', 'feat': 'refs/heads/feat', 'origin/main': 'refs/remotes/origin/main', 'origin/remote-only': 'refs/remotes/origin/remote-only', 'remote-only': 'refs/remotes/origin/remote-only', 'v1': 'refs/tags/v1^{commit}', 'light': 'refs/tags/light', 'refs/heads/feat': 'refs/heads/feat', 'HEAD': 'HEAD', 'odd#1+x': 'refs/heads/odd#1+x' };
  const all = async (cwd, x) => { const out = {}; for (const [b, ref] of Object.entries(BASES)) { const r = await from(cwd, b, x), want = g(cwd, 'rev-parse', ref); out[b] = Array.isArray(r) && r[0] === want && r[1] === 'child/w' ? 'ok' : r; } for (const sha of [c1, tagged, c1.slice(0, 10)]) { const r = await from(cwd, sha, x); out['sha' + (sha === tagged ? ' of a tag' : sha.length)] = Array.isArray(r) && r[0].startsWith(sha) ? 'ok' : r; } return out; };
  const BAD = ['nope', 'origin/nope', '-x', '--help', 'a..b', '@{-1}', 'main~1', ':/x', 'a b', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '']; const bad = async (cwd, x) => { const out = {}; for (const b of BAD) out[b] = await from(cwd, b, x); return out; };
`;
const run = (body: string, env: Record<string, string> = {}) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('fb-'), ARIGAMI_PORT: '3535', HOME: tmpDir('fb-h-'), ...env }, { timeout: 100_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};
const oks = (o: Record<string, unknown>) => expect(Object.entries(o).filter(([, v]) => v !== 'ok')).toEqual([]);
const errs = (o: Record<string, unknown>) => { for (const [b, v] of Object.entries(o)) if (b) expect([b, v]).toEqual([b, expect.stringMatching(/^ERR base .* is not a branch, tag or commit of /)]); };

test('from an owner repo (docker: by reference)', () => { const o = run(`emit({ all: await all(owner), bad: await bad(owner), none: (await from(owner, undefined))[0] === g(owner, 'rev-parse', 'HEAD') });`); oks(o.all); errs(o.bad); expect(o.none).toBe(true); }, 110_000);
test('from an owner repo (sidecar: a copy)', () => { const o = run(`emit({ all: await all(owner), bad: await bad(owner) });`, { SIDE: '1' }); oks(o.all); errs(o.bad); }, 110_000);
test('from a restricted parent\'s repo (a bundle): the same, and what is asked there is asked in its sandbox', () => {
  const o = run(`
    const p = path.join(D, 'repos', 'parent'); execFileSync('cp', ['-a', owner, p]); taint.record([p], 'sess_p', 't'); routed.length = 0; const a = await all(p, { parent: 'sess_p' }), b = await bad(p, { parent: 'sess_p' });
    emit({ all: a, bad: b, asked: routed.some((x) => x[1] === 'rev-parse') });
  `);
  oks(o.all); errs(o.bad); expect(o.asked).toBe(true);
}, 110_000);
test('a branch as before: it tracks the repo it was made from; the owner\'s gc keeps a base no branch holds', () => {
  const o = run(`
    const s = sess('sess_x', owner, 'feat'); await rr.makeOwnRepo(s); const t = sess('sess_y', owner, 'remote-only'); await rr.makeOwnRepo(t); const sha = g(t.cwd, 'rev-parse', 'HEAD');
    emit({ track: g(s.cwd, 'rev-parse', '--abbrev-ref', 'child/w@{upstream}'), keep: t.metadata.fork.keepRefs.some((r) => r.endsWith(sha)) });
  `);
  expect(o).toEqual({ track: 'origin/feat', keep: true });
}, 60_000);
