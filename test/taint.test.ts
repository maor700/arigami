// lib/taint.ts — "what did a restricted session ever get to write", a host-only registry that survives restarts,
// moves, symlinked paths and a damaged file (fail closed). Each case runs in a child with its own ARIGAMI_DIR.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const t = await import('./server/lib/taint.ts');
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p); };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('taint-'), ARIGAMI_PORT: '3493', HOME: tmpDir('taint-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('a recorded tree and everything under it is tainted; its parent and a sibling are not; it survives a restart', () => {
  const o = run(`
    const tree = mk(path.join(D, 'repos', 'a')); mk(path.join(tree, 'src'));
    t.record([tree], 's1', 'test');
    const before = [t.isTainted(tree), t.isTainted(path.join(tree, 'src', 'x.ts')), t.isTainted(path.join(D, 'repos')), t.isTainted(mk(path.join(D, 'repos', 'b')))];
    t._reload(); // a host restart: read again from disk
    emit({ before, after: t.isTainted(path.join(tree, 'src')) });
  `);
  expect(o.before).toEqual([true, true, false, false]);
  expect(o.after).toBe(true);
});

test('a moved/renamed tree (same inode) and a symlinked path to it stay tainted; a COPY does not (documented)', () => {
  const o = run(`
    const a = mk(path.join(D, 'repos', 'a')); fs.writeFileSync(path.join(a, 'f'), 'x');
    t.record([a], 's1', 'test');
    const moved = path.join(D, 'repos', 'renamed'); fs.renameSync(a, moved);
    const link = path.join(D, 'link'); fs.symlinkSync(moved, link);
    const copy = path.join(D, 'repos', 'copy'); execFileSync('cp', ['-r', moved, copy]);
    emit({ moved: t.isTainted(path.join(moved, 'f')), viaLink: t.isTainted(path.join(link, 'f')), copy: t.isTainted(path.join(copy, 'f')) });
  `);
  expect(o.moved).toBe(true);
  expect(o.viaLink).toBe(true);
  expect(o.copy).toBe(false);
});

test('a damaged registry: the backup is used; with no good backup every path is tainted (fail closed); a fresh install is not', () => {
  const o = run(`
    const a = mk(path.join(D, 'repos', 'a')), other = mk(path.join(D, 'elsewhere'));
    const fresh = t.isTainted(other);
    t.record([a], 's1', 'test');
    fs.writeFileSync(t.TAINT_FILE(), '{ broken'); t._reload();
    const bakUsed = [t.isTainted(a), t.isTainted(other)];
    fs.writeFileSync(t.TAINT_FILE() + '.bak', 'also broken'); t._reload();
    const lost = [t.isTainted(other), t.isTainted('/'), t.snapshot().lost];
    t.rebuild([{ path: a, by: 's1', reason: 'owner rebuilt' }]);
    emit({ fresh, bakUsed, lost, rebuilt: [t.isTainted(a), t.isTainted(other), t.snapshot().lost] });
  `);
  expect(o.fresh).toBe(false);
  expect(o.bakUsed).toEqual([true, false]);
  expect(o.lost).toEqual([true, true, true]);
  expect(o.rebuilt).toEqual([true, false, false]);
});

test('the registry is host-only: under sandbox/, never under sandbox/sessions (the part a sidecar mounts)', () => {
  const o = run(`emit({ f: t.TAINT_FILE(), D });`);
  expect(o.f.startsWith(`${o.D}/sandbox/`)).toBe(true);
  expect(o.f.includes('/sandbox/sessions/')).toBe(false);
});

test('R1, old layout: a restricted session had the owner repo\'s common .git — the owner checkout is tainted for git', () => {
  const o = run(`
    const owner = mk(path.join(D, 'repos', 'owner'));
    const g = (...a) => execFileSync('git', ['-C', owner, ...a], { encoding: 'utf8' });
    g('init', '-q'); g('config', 'user.email', 'a@b'); g('config', 'user.name', 'x'); fs.writeFileSync(path.join(owner, 'f'), 'x'); g('add', '-A'); g('commit', '-qm', 'i');
    const wt = path.join(D, 'repos', 'owner-wt'); g('worktree', 'add', '-q', wt, '-b', 'feat');
    // what an old-layout restricted launch in the worktree got read-write: the worktree and the owner's common dir
    t.record([fs.realpathSync(wt), path.join(owner, '.git')], 's1', 'old layout');
    emit({ ownerTreeItself: t.isTainted(owner), ownerForGit: t.isTreeTainted(owner), unrelated: t.isTreeTainted(mk(path.join(D, 'repos', 'x'))) });
  `);
  expect(o.ownerTreeItself).toBe(false); // the files are the owner's…
  expect(o.ownerForGit).toBe(true); // …but its git data was writable: host git there is refused/sandboxed
  expect(o.unrelated).toBe(false);
});

test('a second session given the same folder is recorded too (writersOf), across a reload', () => {
  const o = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const taint = await import('./server/lib/taint.ts');
    const j = path.join(process.env.ARIGAMI_DIR, 'area', 'job'); fs.mkdirSync(path.join(j, 'sub'), { recursive: true });
    taint.record([j], 'sess_a', 't'); taint.record([j], 'sess_b', 't'); taint.record([j], 'sess_b', 't'); taint._reload();
    emit({ writers: [...taint.writersOf(path.join(j, 'sub'))], owners: [...taint.ownersOf(j)], entries: taint.snapshot().entries.length });
  `, { ARIGAMI_DIR: tmpDir('taint-w-'), HOME: tmpDir('taint-wh-') });
  if (!o.ok) throw new Error(o.error);
  expect(o.out[0]).toEqual({ writers: ['sess_a', 'sess_b'], owners: ['sess_a'], entries: 1 });
});
