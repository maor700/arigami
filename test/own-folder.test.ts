// A restricted session on a plain folder that is a work area, holds git repos, is another session's or its parent's:
// the host gives it a folder of its own (and says so); a plain folder of its own stays as before. The owner — never a
// session — can choose "use this folder anyway" per session or per profile. A child on its parent's folder starts with
// a copy of the parent's files, packed where the parent's folder's rules run and unpacked in the child's sandbox.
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
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts'), rr = await import('./server/lib/restricted-repo.ts');
  const store = new Map(), said = [];
  sbx.setSandboxRunDeps(() => [...store.values()], (p) => p);
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, patch) => { const s = store.get(id); s.metadata = { ...s.metadata, ...patch.metadata }; },
    setCwd: (id, cwd) => { store.get(id).cwd = cwd; }, routeRun: (c, a, o) => sbx.routeRun(c, a, o), sidecar: false, workRoots: [], untildify: (p) => p,
    say: (id, text) => said.push({ id, text }) });
  const ws = path.join(D, 'workspace'); fs.mkdirSync(ws, { recursive: true });
  const sess = (id, cwd, extra = {}) => { const s = { id, profile: { name: 'p', layers: [{ name: 'worker' }], parent: null }, cwd, metadata: {}, ...extra }; store.set(id, s); return s; };
  const repo = (p) => { fs.mkdirSync(p, { recursive: true }); execFileSync('git', ['-C', p, 'init', '-q']); return p; };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('ownf-'), ARIGAMI_PORT: '3503', HOME: tmpDir('ownf-home-') }, { timeout: 120_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('which plain folders a restricted session may not work in — and which stay as today', () => {
  const o = run(`
    const plain = path.join(ws, 'notes'); fs.mkdirSync(plain);
    const holder = path.join(ws, 'projects'); repo(path.join(holder, 'app'));
    const other = path.join(ws, 'others'); fs.mkdirSync(other); taint.record([other], 'sess_someone', 'test');
    const pfold = path.join(ws, 'pfold'); fs.mkdirSync(pfold);
    store.set('sess_parent', { id: 'sess_parent', cwd: pfold, metadata: {} }); // a FULL parent
    const accepted = sess('sess_acc', holder, { folderAccepted: { path: fs.realpathSync(holder) } });
    emit({
      root: rr.ownFolderReason(sess('s1', ws)),
      holder: rr.ownFolderReason(sess('s2', holder)),
      plain: rr.ownFolderReason(sess('s3', plain)),
      other: rr.ownFolderReason(sess('s4', other)),
      parent: rr.ownFolderReason(sess('s5', pfold, { profile: { name: 'p', layers: [{ name: 'worker' }], parent: 'sess_parent' } })),
      accepted: rr.ownFolderReason(accepted),
      full: rr.ownFolderReason({ id: 'sf', cwd: ws, metadata: {} }),
      byProfileBefore: rr.ownFolderReason(sess('s6', holder)),
      byProfileAfter: (rr.setProfileAnyway('worker', true, 'owner'), rr.ownFolderReason(sess('s7', holder))),
      narrowerChild: rr.ownFolderReason(sess('s8', holder, { profile: { name: 'p', layers: [{ name: 'worker' }, { name: 'leaf' }], parent: null } })),
    });
  `);
  expect(o.root).toMatch(/shared work area/);
  expect(o.holder).toMatch(/holds git repositories \(app\)/);
  expect(o.plain).toBeNull();
  expect(o.other).toMatch(/another session \(sess_someone\)/);
  expect(o.parent).toMatch(/parent session's folder/);
  expect(o.accepted).toBeNull();
  expect(o.full).toBeNull();
  expect(o.byProfileBefore).toMatch(/holds git repositories/);
  expect(o.byProfileAfter).toBeNull();
  expect(o.narrowerChild).toMatch(/holds git repositories/); // every layer must be accepted
});

test.skipIf(!haveDocker())('a session on the workspace root: its own empty folder, told in its chat; the root and the repos under it stay unwritten and unread', () => {
  const o = run(`
    repo(path.join(ws, 'app')); fs.writeFileSync(path.join(ws, 'app', 'secret.txt'), 'OWNER-PROJECT');
    const s = sess('sess_root', ws);
    const built = { bin: 'claude', args: [], cwd: ws, env: { PATH: '/usr/bin:/bin' } };
    const spec = sbx.launchSpec(s, built, 'claude');   // the launch backstop: refused, and it starts making the folder
    const r1 = rr.readiness(s.id);
    for (let i = 0; i < 200 && 'pending' in rr.readiness(s.id); i++) await new Promise((r) => setTimeout(r, 50));
    const r2 = rr.readiness(s.id);
    const own = s.metadata.ownFolder;
    const stale = sbx.launchSpec(s, built, 'claude');  // a launch still built for the old folder: refused
    const fresh = sbx.launchSpec(s, { ...built, cwd: own.path }, 'claude');
    emit({ staleError: stale.error || '', freshError: fresh.error || '', freshMountsRoot: fresh.mounts.some((m) => m.target === fs.realpathSync(ws)), pending: r1.pending || '', specError: spec.error || '', ready: !!r2.ready, moved: s.cwd === own.path, empty: fs.readdirSync(own.path).length,
      said: said.map((x) => x.text).join(' '), rootTainted: taint.isTreeTainted(ws, { recordedOnly: true }), appTainted: taint.isTreeTainted(path.join(ws, 'app'), { recordedOnly: true }),
      ownTainted: taint.isTreeTainted(own.path), reason: own.reason });
  `);
  expect(o.staleError).toMatch(/^not started yet: /);
  expect(o.freshError).toBe('');
  expect(o.freshMountsRoot).toBe(false);
  expect(o.specError).toMatch(/^not started yet: /); // that launch was built for the root; the folder is made at once
  expect(o.reason).toBe('its folder is a shared work area');
  expect(o.said).toMatch(/its folder is a shared work area/);
  expect(o.ready).toBe(true);
  expect(o.moved).toBe(true);
  expect(o.empty).toBe(0);
  expect(o.said).toMatch(/works in a folder of its own/);
  expect(o.said).toMatch(/use this folder anyway/);
  expect(o.rootTainted).toBe(false);
  expect(o.appTainted).toBe(false);
  expect(o.ownTainted).toBe(true);
}, 150_000);

test.skipIf(!haveDocker())('a child on its RESTRICTED parent\'s folder gets a copy (links stay links, never followed by the host); the parent\'s folder is not written by it', () => {
  const o = run(`
    const pf = path.join(ws, 'pjob'); fs.mkdirSync(path.join(pf, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(pf, 'a.txt'), 'A'); fs.writeFileSync(path.join(pf, 'sub', 'b.txt'), 'B');
    fs.symlinkSync('/etc/hostname', path.join(pf, 'link'));
    const parent = sess('sess_rp', pf);
    taint.record([pf], parent.id, 'its folder');
    const kid = sess('sess_kid', pf, { profile: { name: 'p', layers: [{ name: 'worker' }], parent: parent.id } });
    const rec = await rr.makeOwnFolder(kid, rr.ownFolderReason(kid));
    const own = rec.path;
    emit({ seeded: rec.seededFrom === fs.realpathSync(pf), a: fs.readFileSync(path.join(own, 'a.txt'), 'utf8'), b: fs.readFileSync(path.join(own, 'sub', 'b.txt'), 'utf8'),
      link: fs.lstatSync(path.join(own, 'link')).isSymbolicLink(), leftovers: fs.readdirSync(pf).filter((n) => n.startsWith('.arigami-seed')).length + fs.readdirSync(own).filter((n) => n.startsWith('.arigami-seed')).length,
      parentOwners: [...taint.ownersOf(pf)] });
  `);
  expect(o).toEqual({ seeded: true, a: 'A', b: 'B', link: true, leftovers: 0, parentOwners: ['sess_rp'] });
}, 150_000);

test.skipIf(!haveDocker())('a restricted child of a FULL parent on the parent\'s folder: a copy, and the Full parent\'s folder stays unwritten (its next start is not refused)', () => {
  const o = run(`
    const pf = path.join(ws, 'fulljob'); fs.mkdirSync(pf); fs.writeFileSync(path.join(pf, 'plan.md'), 'PLAN');
    store.set('sess_fp', { id: 'sess_fp', cwd: pf, metadata: {} });
    const kid = sess('sess_fkid', pf, { profile: { name: 'p', layers: [{ name: 'worker' }], parent: 'sess_fp' } });
    const rec = await rr.makeOwnFolder(kid, rr.ownFolderReason(kid));
    emit({ plan: fs.readFileSync(path.join(rec.path, 'plan.md'), 'utf8'), parentTainted: taint.isTreeTainted(pf, { recordedOnly: true }),
      fullRefused: !!sbx.launchRefusal({ cwd: pf }, { id: 'claude', sandbox: true }) });
  `);
  expect(o).toEqual({ plan: 'PLAN', parentTainted: false, fullRefused: false });
}, 150_000);

test('use this folder anyway (session): back to the folder it was given; reap removes only its own folder', () => {
  const o = run(`
    const s = sess('sess_back', ws);
    const own = path.join(D, 'repos', '.arigami-restricted', s.id, 'work'); fs.mkdirSync(own, { recursive: true }); taint.record([own], s.id, 'own folder'); // as the host makes and records it
    s.cwd = own; s.metadata.ownFolder = { path: own, origin: fs.realpathSync(ws), reason: 'x', createdAt: '' };
    s.folderAccepted = { path: fs.realpathSync(ws) };
    const r = rr.useFolderAnyway(s.id);
    const after = rr.ownFolderReason(s);
    const reaped = await rr.removeOwnRepo(s);
    emit({ ok: r.ok, path: r.path === fs.realpathSync(ws), cwd: s.cwd === fs.realpathSync(ws), after, reaped: reaped.removed, ownGone: !fs.existsSync(own), wsThere: fs.existsSync(ws) });
  `);
  expect(o).toEqual({ ok: true, path: true, cwd: true, after: null, reaped: true, ownGone: true, wsThere: true });
});
