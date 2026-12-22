// A Full session's ordinary repo on a host where SOME folder is recorded as a restricted session's: what Changes, the diff, the merge
// status, a merge, the delete dialog and the MCP check answer does not depend on that record — whatever the repo lacks on disk. (A
// nested repo's missing directory once made the host's git calls fail there.)
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const git = await import('./server/git.ts'), merge = await import('./server/merge.ts'), wt = await import('./server/lib/worktree-reap.ts'), taint = await import('./server/lib/taint.ts'), wtree = await import('./server/lib/written-tree.ts'), reap = await import('./server/reap.ts'), state = await import('./server/state.ts'), api = await import('./server/api.ts'), sbx = await import('./server/lib/sandbox.ts');
  const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'protocol.file.allow=always', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); return p; };
  // a repo with a nested one, a changed file, and a branch to merge
  const build = (n) => { const r = mk(path.join(D, 'area', n)), kid = mk(path.join(r, 'kid')); g(r, 'add', 'kid'); g(r, 'commit', '-qm', 'k'); g(r, 'checkout', '-q', '-b', 'side'); fs.writeFileSync(path.join(r, 'n'), '1'); g(r, 'add', 'n'); g(r, 'commit', '-qm', 'n'); g(r, 'checkout', '-q', 'main'); return { r, kid, at: r }; };
  const KINDS = {
    plain: () => {}, changed: ({ kid }) => fs.writeFileSync(path.join(kid, 'f'), 'changed'),
    missing: ({ kid }) => fs.rmSync(kid, { recursive: true }), empty: ({ kid }) => { fs.rmSync(kid, { recursive: true }); fs.mkdirSync(kid); },
    link: ({ kid }) => { fs.rmSync(kid, { recursive: true }); fs.symlinkSync(mk(path.join(D, 'area', 'elsewhere' + Math.random())), kid); }, loop: ({ kid }) => { fs.rmSync(kid, { recursive: true }); fs.symlinkSync('kid', kid); },
    dangling: ({ kid }) => { fs.rmSync(kid, { recursive: true }); fs.symlinkSync('nowhere', kid); }, file: ({ kid }) => { fs.rmSync(kid, { recursive: true }); fs.writeFileSync(kid, 'x'); },
    unreadable: ({ kid }) => fs.chmodSync(kid, 0), noGitDir: ({ kid }) => fs.rmSync(path.join(kid, '.git'), { recursive: true }), badGitFile: ({ kid }) => { fs.rmSync(path.join(kid, '.git'), { recursive: true }); fs.writeFileSync(path.join(kid, '.git'), 'gitdir: /nowhere\\n'); },
    sparse: ({ r }) => { g(r, 'sparse-checkout', 'init', '--no-cone'); fs.writeFileSync(path.join(r, '.git', 'info', 'sparse-checkout'), '/f\\n'); g(r, 'read-tree', '-mu', 'HEAD'); },
    uninitialised: (x) => { const c = path.join(D, 'area', path.basename(x.r) + '-clone'), up = mk(path.join(D, 'area', path.basename(x.r) + '-up')); g(x.r, 'rm', '-q', '--cached', 'kid'); fs.rmSync(x.kid, { recursive: true }); g(x.r, 'submodule', 'add', '-q', up, 'kid'); g(x.r, 'commit', '-qm', 's'); g(x.r, 'branch', '-f', 'side', 'main'); execFileSync('git', ['clone', '-q', x.r, c]); g(c, 'config', 'user.email', 'a@b'); g(c, 'config', 'user.name', 'x'); g(c, 'checkout', '-q', '-b', 'side'); fs.writeFileSync(path.join(c, 'n'), '1'); g(c, 'add', 'n'); g(c, 'commit', '-qm', 'n'); g(c, 'checkout', '-q', 'main'); x.r = x.at = c; },
    worktree: (x) => { x.at = path.join(D, 'area', path.basename(x.r) + '-wt'); g(x.r, 'worktree', 'add', '-q', x.at, '-b', 'w' + path.basename(x.r)); fs.writeFileSync(path.join(x.at, 'f'), 'y'); },
    worktreeGone: (x) => { x.at = path.join(D, 'area', path.basename(x.r) + '-wt'); g(x.r, 'worktree', 'add', '-q', x.at, '-b', 'w' + path.basename(x.r)); fs.rmSync(x.at, { recursive: true }); },
    gone: (x) => fs.rmSync(x.r, { recursive: true }), noIndex: ({ r }) => fs.rmSync(path.join(r, '.git', 'index')), notARepo: ({ r }) => fs.rmSync(path.join(r, '.git'), { recursive: true }),
  };
  const ask = async (x) => { const t = async (f) => { try { return JSON.parse(JSON.stringify((await f()) ?? null)); } catch (e) { return 'THROWN ' + e.message; } };
    const s = state.createSession({ title: 't', cwd: x.at, metadata: { branch: 'side', base: 'main' } }), out = {};
    if (fs.existsSync(path.join(x.r, 'f'))) fs.writeFileSync(path.join(x.r, 'f'), 'edited');
    const p = require('node:child_process').spawnSync('git', ['-C', x.at, 'status', '--porcelain'], { encoding: 'utf8' }); out.plain = p.status === 0 ? /^ M f$/m.test(p.stdout) : /not to be a symbolic link/.test(p.stderr) ? 'refused' : 'failed'; for (const m of ['uncommitted', 'work', 'pr']) out[m] = await t(() => git.changesFor(s, m)); out.diff = await t(() => git.changeDiff(s, 'f', 'uncommitted'));
    out.status = await t(() => merge.baseStatus(x.r, 'main', 'side')); out.info = await t(() => git.worktreeInfo(s)); out.ms = await t(() => api.mergeStatus(s)); out.preview = await t(async () => (await reap.preview(s)).worktree); out.refused = await t(() => sbx.launchRefusal(s, { id: 'claude', sandbox: true })); out.cli = sbx.hostCliCwd(x.at); out.args = await t(() => wtree.hostArgs(x.at, ['status']));
    if (fs.existsSync(path.join(x.r, '.git', 'index'))) { try { g(x.r, 'checkout', '-q', '--', 'f'); } catch {} out.merge = await t(async () => { const m = await merge.mergeBranch({ repoRoot: x.r, branch: 'side', base: 'main', strategy: 'squash', message: 'm' }); return [m.ok, m.reason || '', m.files || [], (m.error || '').slice(0, 60)]; }); }
    // what differs between two builds of the same repo: names, ids, times, hashes
    const b = path.basename(x.r).replace(/-clone$/, ''); return JSON.stringify(out).replaceAll(s.id, 'ID').replaceAll(b, 'REPO').replace(/elsewhere[0-9.]+/g, 'E').replace(/\\b[0-9a-f]{7,40}\\b/g, 'H'); };
`;

test('every answer is the same with and without a recorded folder elsewhere', () => {
  const r = runInChild(PRE + `
    const before = {}, after = {}; let n = 0;
    for (const k of Object.keys(KINDS)) { const x = build('a' + n++ + 'x'); KINDS[k](x); before[k] = await ask(x); }
    const other = path.join(D, 'elsewhere-written'); fs.mkdirSync(other); taint.record([other], 'sess_r', 't'); n = 0;
    for (const k of Object.keys(KINDS)) { const x = build('b' + n++ + 'x'); KINDS[k](x); after[k] = await ask(x); }
    emit({ kinds: Object.keys(KINDS).length, differ: Object.keys(KINDS).filter((k) => before[k] !== after[k]).map((k) => [k, before[k].slice(0, 900), after[k].slice(0, 900)]), thrown: Object.keys(KINDS).filter((k) => after[k].includes('THROWN')), seen: ['missing', 'uninitialised', 'sparse', 'loop', 'link'].map((k) => { const a = JSON.parse(after[k]); return [k, a.plain, a.uncommitted.files.some((f) => f.path === 'f')]; }), args: JSON.parse(after.missing).args, merged: JSON.parse(after.uninitialised).merge });
    for (const p of ['a8x', 'b8x']) try { fs.chmodSync(path.join(D, 'area', p, 'kid'), 0o755); } catch {}
  `, { ARIGAMI_DIR: tmpDir('ford-'), HOME: tmpDir('ford-h-'), ARIGAMI_PORT: '3532' }, { timeout: 110_000 });
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0];
  expect(o.differ).toEqual([]);
  expect([o.thrown, o.kinds]).toEqual([[], 18]);
  // a link where a nested repo belongs: some git versions refuse `status` there, and then the list cannot have it; else it must
  for (const [k, plain, seen] of o.seen) expect([k, seen, plain === true || (['loop', 'link'].includes(k) && plain === 'refused')]).toEqual([k, plain === true, true]);
  expect([o.args, o.merged]).toEqual([['status'], [true, '', [], '']]);
}, 120_000);
