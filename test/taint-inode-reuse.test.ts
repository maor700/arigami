// The registry follows a written folder by device + inode (a rename, a bind mount) — and an inode is reused once its
// folder is deleted, so a brand-new folder could look written: a Full session refused on it, a restricted one moved off it.
// A match by inode also needs the birth time recorded with it. Where there is none, the safe side: it still matches.
import { test, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, t = await import('./server/lib/taint.ts');
  const mk = (n) => { const p = path.join(D, 'area', n); fs.mkdirSync(p, { recursive: true }); return fs.realpathSync(p); };
  // the registry as if \`p\` had the inode of a written folder that is gone: the entry's own path does not exist any more
  const asReused = (p, over) => { const s = fs.statSync(p); fs.mkdirSync(path.dirname(t.TAINT_FILE()), { recursive: true });
    fs.writeFileSync(t.TAINT_FILE(), JSON.stringify({ v: 1, entries: [{ path: path.join(D, 'gone'), dev: s.dev, ino: s.ino, by: 'sess_old', reason: 't', at: new Date().toISOString(), ...over }] })); t._reload(); };
  const birth = (p) => fs.statSync(p, { bigint: true }).birthtimeNs;
  const view = (p) => ({ tainted: t.isTainted(p), tree: t.isTreeTainted(p), owners: [...t.ownersOf(p)], writers: [...t.writersOf(p)] });
`;
const CLEAN = { tainted: false, tree: false, owners: [], writers: [] }, OLD = { tainted: true, tree: true, owners: ['sess_old'], writers: ['sess_old'] };
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('reuse-'), ARIGAMI_PORT: '3516', HOME: tmpDir('reuse-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};
const linux = process.platform === 'linux';

test.skipIf(!linux)('a new folder that got a deleted written folder\'s inode is not tainted, and no session owns it', () => {
  const o = run(`const p = mk('new'); asReused(p, { btimeNs: String(birth(p) - 5_000_000n) }); emit({ v: view(p), sub: t.isTainted(path.join(p, 'x')) });`);
  expect(o).toEqual({ v: CLEAN, sub: false });
});

test.skipIf(!linux)('for real: record, delete, create until the inode comes back (or this filesystem never reuses one)', () => {
  const o = run(`
    const sbx = await import('./server/lib/sandbox.ts'), rr = await import('./server/lib/restricted-repo.ts');
    const a = mk('written'); t.record([a], 'sess_old', 't'); const ino = fs.statSync(a).ino; fs.rmSync(a, { recursive: true });
    let hit = null; for (let i = 0; i < 300 && !hit; i++) { const p = mk('n' + i); if (fs.statSync(p).ino === ino) hit = p; }
    emit(hit ? { v: view(hit), full: sbx.launchRefusal({ cwd: hit }, { id: 'claude', sandbox: true }), moved: rr.ownFolderReason({ id: 'sess_new', profile: { name: 'p' }, cwd: hit, metadata: {} }) } : { none: true });
  `);
  if (!o.none) expect(o).toEqual({ v: CLEAN, full: null, moved: null });
});

test('a rename, a chmod and new files in it keep the match; the path of a deleted written folder stays tainted', () => {
  const o = run(`
    const a = mk('a'); t.record([a], 'sess_old', 't');
    await Bun.sleep(30); fs.chmodSync(a, 0o700); fs.writeFileSync(path.join(a, 'f'), 'x'); fs.utimesSync(a, new Date(), new Date());
    const b = path.join(D, 'area', 'b'); fs.renameSync(a, b); t._reload();
    const moved = view(b); fs.mkdirSync(a); // someone recreates the recorded path (a session that can write its parent could)
    emit({ moved, recreated: t.isTainted(a) });
  `);
  expect(o).toEqual({ moved: OLD, recreated: true });
});

test('recording again after such a reuse follows the NEW folder too, wherever it is moved', () => {
  const o = run(`
    const p = mk('p'); asReused(p, { path: p, btimeNs: String(birth(p) - 5_000_000n) }); // same path, same inode, an earlier folder
    t.record([p], 'sess_new', 't'); t.record([p], 'sess_new', 't'); t._reload();
    const q = path.join(D, 'area', 'q'); fs.renameSync(p, q);
    emit({ v: view(q), entries: t.snapshot().entries.length });
  `);
  expect(o).toEqual({ v: { tainted: true, tree: true, owners: ['sess_new'], writers: ['sess_new'] }, entries: 2 });
});

test.skipIf(!linux)('no birth time recorded (entries from before): matched, unless the folder was born well after the entry was written', () => {
  const o = run(`
    const p = mk('p'); const at = (ms) => new Date(Number(birth(p) / 1_000_000n) + ms).toISOString(), H = 3600e3, r = {};
    asReused(p, { at: at(1000) }); r.recordedAfterBirth = view(p);
    asReused(p, { at: at(-60_000) }); r.withinTheHour = view(p);        // clocks may differ a little (a network disk)
    asReused(p, { at: at(-2 * H) }); r.bornLongAfter = view(p);
    asReused(p, { at: 'garbage' }); r.noTime = view(p);
    asReused(p, { btimeNs: '0', at: at(1000) }); r.recordedZero = view(p);
    emit(r);
  `);
  expect(o).toEqual({ recordedAfterBirth: OLD, withinTheHour: OLD, bornLongAfter: CLEAN, noTime: OLD, recordedZero: OLD });
});

test('the safe side: an earlier birth time than recorded, or a filesystem that has none, still matches', () => {
  const o = run(`
    const p = mk('p'); asReused(p, { btimeNs: String(birth(p) + 5_000_000n) }); const earlier = view(p);
    // a filesystem without birth times: the stat answers 0
    asReused(p, { btimeNs: '1' }); const st = fs.statSync;
    fs.statSync = (f, o) => { const s = st(f, o); if (o && o.bigint) Object.defineProperty(s, 'birthtimeNs', { value: 0n }); return s; };
    emit({ earlier, none: view(p) });
  `);
  expect(o).toEqual({ earlier: OLD, none: OLD });
});

const canBind = linux && spawnSync('unshare', ['-rm', 'sh', '-c', 'd=$(mktemp -d) && mount --bind / $d'], { stdio: 'ignore' }).status === 0;
test.skipIf(!canBind)('a bind mount of a written folder stays tainted', () => {
  const env = { ARIGAMI_DIR: tmpDir('reuse-b-'), HOME: tmpDir('reuse-bh-') };
  const body = (s: string) => `process.env.ARIGAMI_DIR=${JSON.stringify(env.ARIGAMI_DIR)};const fs=require('node:fs'),path=require('node:path');const t=await import('./server/lib/taint.ts');const D=${JSON.stringify(env.ARIGAMI_DIR)};${s}`;
  const r = runInChild(body(`for (const n of ['w','m']) fs.mkdirSync(path.join(D,n)); t.record([path.join(D,'w')],'sess_old','t'); emit(1);`), env);
  if (!r.ok) throw new Error(r.error);
  const p = spawnSync('unshare', ['-rm', 'sh', '-c', `mount --bind "$ARIGAMI_DIR/w" "$ARIGAMI_DIR/m" && exec ${process.execPath} --no-env-file -e ${JSON.stringify(`const t=await import('./server/lib/taint.ts');console.log(t.isTainted(process.env.ARIGAMI_DIR+'/m'))`)}`], { cwd: require('node:path').resolve(import.meta.dir, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });
  expect(p.stdout.trim()).toBe('true');
});

test('"it started here on a plain folder" (F5) is a grant: only the very folder — an earlier or later birth time is another one', () => {
  const o = run(`
    const p = mk('p'); t.record([p], 'sess_old', 't', { plain: p }); const own = [t.startedPlain(p, 'sess_old'), t.isRecorded(p)];
    const as = (d) => { asReused(p, { path: p, plain: true, btimeNs: String(birth(p) + d) }); return t.startedPlain(p, 'sess_old'); };
    emit({ own, same: as(0n), later: as(-5_000_000n), earlier: as(5_000_000n), taintedStill: t.isTainted(p) });
  `);
  expect(o).toEqual({ own: [true, true], same: true, later: !linux, earlier: !linux, taintedStill: true });
});

// ── paths that reach a written folder without being in it by name
test('a path that does not exist yet, below a link into a written folder, is tainted; below an ordinary link it is not', () => {
  const o = run(`
    const w = mk('w'), c = mk('c'); t.record([w], 'sess_old', 't'); fs.symlinkSync(w, path.join(D, 'lw')); fs.symlinkSync(c, path.join(D, 'lc'));
    emit({ w: t.isTainted(path.join(D, 'lw', 'new', 'deep')), tree: t.isTreeTainted(path.join(D, 'lw', 'new')), owners: [...t.ownersOf(path.join(D, 'lw', 'new'))], c: t.isTainted(path.join(D, 'lc', 'new', 'deep')), root: t.rootOf(path.join(D, 'lw', 'new')) === w });
  `);
  expect(o).toEqual({ w: true, tree: true, owners: ['sess_old'], c: false, root: true });
});

test('a .git that is a link into a written tree (git follows it): the tree is tainted for git; a link to an ordinary one is not', () => {
  const o = run(`
    const { locateRepo } = await import('./server/lib/git-locate.ts');
    const w = mk('w'), c = mk('c'); for (const d of [w, c]) execFileSync('git', ['-C', d, 'init', '-q']); t.record([w], 'sess_old', 't');
    const a = mk('a'), b = mk('b'), f = mk('f'); fs.symlinkSync(path.join(w, '.git'), path.join(a, '.git')); fs.symlinkSync(path.join(c, '.git'), path.join(b, '.git'));
    fs.writeFileSync(path.join(D, 'ptr'), 'gitdir: ' + path.join(w, '.git') + '\\n'); fs.symlinkSync(path.join(D, 'ptr'), path.join(f, '.git'));
    const top = (d) => execFileSync('git', ['-C', d, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], { encoding: 'utf8' }).trim().split('\\n');
    const same = (d) => { const r = locateRepo(d), g = top(d); return r && r.top === g[0] && fs.realpathSync(g[1]) === r.gitDir; };
    emit({ a: t.isTreeTainted(a), b: t.isTreeTainted(b), f: t.isTreeTainted(f), same: [same(a), same(b), same(f)], dangling: (fs.symlinkSync('/nowhere/x', path.join(mk('d'), '.git')), locateRepo(path.join(D, 'area', 'd'))) });
  `);
  expect(o).toEqual({ a: true, b: false, f: true, same: [true, true, true], dangling: null });
});
