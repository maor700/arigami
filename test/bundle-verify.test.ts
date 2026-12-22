// Git does not check objects when it fetches from (or clones) a BUNDLE, whatever fetch.fsckObjects says. So every pack a
// session produced is verified first — `git index-pack --strict` into a throwaway repo — and only then transferred: bring-back
// (into an owner repo, or into a restricted parent's), a child's own repo made from a bundle, import. A refusal names the
// reason; nothing lands, and the destination's refs and objects are unchanged. Git only, no docker: routed calls run in place.
import { test, expect, describe } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib'), crypto = require('node:crypto'), { execFileSync, spawnSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, store = new Map(), routed = [];
  const rr = await import('./server/lib/restricted-repo.ts'), taint = await import('./server/lib/taint.ts');
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).trim();
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, c) => { store.get(id).cwd = c; },
    routeRun: async (cwd, argv) => { routed.push(argv); const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; }, sidecar: false, workRoots: [], untildify: (p) => p });
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x');
    fs.writeFileSync(path.join(p, 'big'), Array.from({ length: 20000 }, (_, i) => 'line ' + i).join('\\n')); fs.mkdirSync(path.join(p, 'sub')); fs.writeFileSync(path.join(p, 'sub', 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'base'); g(p, 'repack', '-adq'); return p; };
  const owner = mk(path.join(D, 'repos', 'owner'));
  const sess = (id, cwd, extra = {}) => { const s = { id, profile: { name: 'p', parent: null }, cwd, metadata: {}, ...extra }; store.set(id, s); return s; };
  // an object git itself would not write, put there as a session's own tools could (a loose object file)
  const put = (repo, type, body) => { const d = Buffer.concat([Buffer.from(type + ' ' + body.length + '\\0'), body]), h = crypto.createHash('sha1').update(d).digest('hex'), f = path.join(repo, '.git', 'objects', h.slice(0, 2), h.slice(2)); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, zlib.deflateSync(d)); return h; };
  const entry = (mode, name, sha) => Buffer.concat([Buffer.from(mode + ' ' + name + '\\0'), Buffer.from(sha, 'hex')]);
  const commit = (repo, tree, o = {}) => put(repo, 'commit', Buffer.from('tree ' + tree + '\\n' + (o.parent ? 'parent ' + o.parent + '\\n' : '') + 'author ' + (o.who || 'A <a@b> 1 +0000') + '\\ncommitter ' + (o.who || 'A <a@b> 1 +0000') + '\\n\\nm\\n'));
  const odd = (repo, branch, name, o = {}) => { const b = put(repo, 'blob', Buffer.from('x')); const inner = put(repo, 'tree', entry('100644', 'a', b)); const t = put(repo, 'tree', name === 'zeropad' ? entry('040000', 'd', inner) : name === 'quirk' ? entry('40000', 'd', inner) : entry('100644', name, b));
    const c = commit(repo, t, { parent: o.parent, who: name === 'quirk' ? 'A <a@b>1 +0000000' : undefined }); const f = path.join(repo, '.git', 'refs', 'heads', branch); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c + '\\n'); return t; };
  const state = (repo) => ({ refs: g(repo, 'for-each-ref'), objects: g(repo, 'cat-file', '--batch-all-objects', '--batch-check').split('\\n').length });
  const work = (repo, n = 1) => { fs.writeFileSync(path.join(repo, 'big'), fs.readFileSync(path.join(repo, 'big'), 'utf8').replace('line 100' + n + '\\n', 'changed ' + n + '\\n')); g(repo, '-c', 'user.email=s@b', '-c', 'user.name=s', 'commit', '-qam', 'work ' + n); return g(repo, 'rev-parse', 'HEAD'); };
  const left = () => { try { return fs.readdirSync(path.join(D, 'sandbox', 'build')); } catch { return []; } };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('bv-'), ARIGAMI_PORT: '3517', HOME: tmpDir('bv-home-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

describe('bring-back into an owner repo', () => {
  test('a normal turn\'s work — its bundle IS a thin pack — comes back', () => {
    const o = run(`
      const s = sess('sess_a', owner); await rr.makeOwnRepo(s); const tip = work(s.cwd);
      const b = path.join(D, 't.bundle'); g(s.cwd, 'bundle', 'create', '-q', b, '--branches', '--not', '--remotes=origin');
      const raw = fs.readFileSync(b), q = path.join(D, 'q'); execFileSync('git', ['init', '-q', '--bare', q]);
      const thin = spawnSync('git', ['-C', q, 'index-pack', '--stdin'], { input: raw.subarray(raw.indexOf('\\n\\n') + 2) }).status !== 0; // not complete by itself
      const r = await rr.bringBack(s);
      emit({ thin, r, landed: g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'main')) === tip, fsck: spawnSync('git', ['-C', owner, 'fsck', '--strict']).status, left: left() });
    `);
    expect(o).toMatchObject({ thin: true, landed: true, fsck: 0, left: [] });
    expect(o.r.ok).toBe(true);
  });
  for (const name of ['.git', '..', '.', 'a/b']) {
    test(`a tree holding ${JSON.stringify(name)}: refused with git's reason, nothing lands, no ref or object changes`, () => {
      const o = run(`
        const s = sess('sess_a', owner); await rr.makeOwnRepo(s); work(s.cwd);
        const bad = odd(s.cwd, 'extra', ${JSON.stringify(name)}, { parent: g(s.cwd, 'rev-parse', 'HEAD') }), before = state(owner);
        const r = await rr.bringBack(s), after = state(owner);
        emit({ ok: r.ok, reason: r.reason || '', same: JSON.stringify(before) === JSON.stringify(after), landed: spawnSync('git', ['-C', owner, 'cat-file', '-e', bad]).status === 0, brought: store.get('sess_a').metadata.fork.brought ?? null, left: left() });
      `);
      expect(o).toMatchObject({ ok: false, same: true, landed: false, brought: null, left: [] });
      expect(o.reason).toMatch(/hasDot|fullPathname/);
    });
  }
  test('a thin pack whose base the owner does not have: refused clearly, nothing lands', () => {
    const o = run(`
      const s = sess('sess_a', owner); await rr.makeOwnRepo(s); work(s.cwd, 1); g(s.cwd, 'update-ref', 'refs/remotes/origin/hidden', 'HEAD'); work(s.cwd, 2);
      const before = state(owner), r = await rr.bringBack(s);
      emit({ ok: r.ok, reason: r.reason || '', same: JSON.stringify(before) === JSON.stringify(state(owner)) });
    `);
    expect(o).toMatchObject({ ok: false, same: true });
    expect(o.reason.length).toBeGreaterThan(10);
  });
  test('old harmless quirks (a zero-padded mode, an odd date line) still come back', () => {
    const o = run(`
      const s = sess('sess_a', owner); await rr.makeOwnRepo(s); odd(s.cwd, 'z', 'zeropad', { parent: g(s.cwd, 'rev-parse', 'HEAD') }); odd(s.cwd, 'y', 'quirk', { parent: g(s.cwd, 'rev-parse', 'HEAD') });
      const r = await rr.bringBack(s); emit({ ok: r.ok, reason: r.reason || '', n: Object.keys(r.refs || {}).length });
    `);
    expect(o).toEqual({ ok: true, reason: '', n: 3 });
  });
});

describe('a restricted parent and its child', () => {
  const FAMILY = `const p = sess('sess_p', owner); await rr.makeOwnRepo(p); work(p.cwd, 1);
    const kid = () => sess('sess_k', p.cwd, { profile: { name: 'p', parent: 'sess_p' }, metadata: { forkPending: { branch: 'child/k', base: 'main' } } });`;
  test('normal: the child gets its repo from the parent\'s bundle, and its work comes back to the parent', () => {
    const o = run(FAMILY + `
      const k = kid(), rec = await rr.makeOwnRepo(k); const tip = work(k.cwd, 2); const r = await rr.bringBack(k);
      emit({ kind: rec.kind, ok: r.ok, reason: r.reason || '', landed: g(p.cwd, 'rev-parse', rr.restrictedRef('sess_k', 'child/k')) === tip, left: left(), inGit: fs.readdirSync(path.join(p.cwd, '.git')).filter((n) => /arigami|quar/.test(n)) });
    `);
    expect(o).toEqual({ kind: 'bundle', ok: true, reason: '', landed: true, left: [], inGit: [] });
  });
  test('a malformed object in the parent\'s repo: no child repo is made from it', () => {
    const o = run(FAMILY + `
      odd(p.cwd, 'extra', '.git', { parent: g(p.cwd, 'rev-parse', 'HEAD') }); const k = kid(); let err = '';
      try { await rr.makeOwnRepo(k); } catch (e) { err = e.message; }
      const at = path.join(D, 'repos', '.arigami-restricted', 'sess_k', 'owner');
      emit({ err, there: fs.existsSync(path.join(at, '.git')), cwd: k.cwd === p.cwd, left: left() });
    `);
    expect(o).toMatchObject({ there: false, cwd: true, left: [] });
    expect(o.err).toMatch(/hasDotgit/);
  });
  test('a malformed object of the child does not land in the parent\'s repo', () => {
    const o = run(FAMILY + `
      const k = kid(); await rr.makeOwnRepo(k); const bad = odd(k.cwd, 'extra', '.git', { parent: g(k.cwd, 'rev-parse', 'HEAD') }), before = state(p.cwd);
      const r = await rr.bringBack(k);
      emit({ ok: r.ok, reason: r.reason || '', same: JSON.stringify(before) === JSON.stringify(state(p.cwd)), left: left(), inGit: fs.readdirSync(path.join(p.cwd, '.git')).filter((n) => /arigami|quar/.test(n)) });
    `);
    expect(o).toMatchObject({ ok: false, same: true, left: [], inGit: [] });
    expect(o.reason).toMatch(/hasDotgit/);
  });
});

describe('import', () => {
  test('normal, and one with old harmless quirks: a clean clone; malformed: refused, no folder made', () => {
    const o = run(`
      const src = mk(path.join(D, 'repos', 'written')); taint.record([src], 'sess_x', 't');
      const a = await rr.importClean(src); fs.rmSync(a.path, { recursive: true });
      odd(src, 'z', 'zeropad', { parent: g(src, 'rev-parse', 'HEAD') }); const b = await rr.importClean(src); if (b.path) fs.rmSync(b.path, { recursive: true });
      odd(src, 'extra', '.git', { parent: g(src, 'rev-parse', 'HEAD') }); const c = await rr.importClean(src);
      emit({ a: !!a.path, b: !!b.path, c: c.error || '', made: fs.readdirSync(path.dirname(src)).filter((n) => n.startsWith('written-')), left: left() });
    `);
    expect(o).toMatchObject({ a: true, b: true, made: [], left: [] });
    expect(o.c).toMatch(/hasDotgit/);
  });
});

test('verifyBundle: a filtered (incomplete) bundle, one that is not a bundle, a cut-off one — refused with a reason', () => {
  const o = run(`
    const f = (n, d) => { const p = path.join(D, n); fs.writeFileSync(p, d); return p; };
    const full = path.join(D, 'full.bundle'); g(owner, 'bundle', 'create', '-q', full, 'main'); const raw = fs.readFileSync(full), v3 = Buffer.concat([Buffer.from('# v3 git bundle\\n@filter=blob:none\\n'), raw.subarray(raw.indexOf('\\n') + 1)]);
    const why = async (p) => { const r = await rr.verifyBundle(p); return r === true ? 'ok' : r; };
    emit({ full: await why(full), filter: await why(f('filter', v3)), text: await why(f('text', 'hello\\n\\nPACK')), cut: await why(f('cut', raw.subarray(0, raw.length - 40))), left: left() });
  `);
  expect(o).toMatchObject({ full: 'ok', left: [] });
  for (const k of ['filter', 'text', 'cut']) expect(o[k]).not.toBe('ok');
  expect(o.filter).toMatch(/filter/);
});

test.skipIf(process.platform !== 'linux')('N9: a pack is read under a memory limit: one that needs more is refused with a reason and lands nowhere; under the default it comes', () => {
  const o = run(`
    const s = sess('sess_a', owner); await rr.makeOwnRepo(s); fs.writeFileSync(path.join(s.cwd, 'large'), crypto.randomBytes(96 << 20)); g(s.cwd, 'add', '-A'); g(s.cwd, '-c', 'user.email=s@b', '-c', 'user.name=s', 'commit', '-qm', 'large'); const tip = g(s.cwd, 'rev-parse', 'HEAD'), before = state(owner);
    rr._setPackMemory(80 << 20); const small = await rr.bringBack(s), same = JSON.stringify(before) === JSON.stringify(state(owner)), clean = left().length;
    rr._setPackMemory(Math.max(2 * 1024 ** 3, Math.floor(require('node:os').totalmem() / 2))); const ok = await rr.bringBack(s);
    emit({ small: small.ok ? 'ok' : small.reason, same, clean, ok: ok.ok, landed: g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'main')) === tip });
  `);
  expect(o.small).toMatch(/holds objects git refuses: .*(out of memory|index-pack ended)/i);
  expect([o.same, o.clean, o.ok, o.landed]).toEqual([true, 0, true, true]);
}, 60_000);

test('making the repo, bringing back (also into a parent\'s) and importing start no housekeeping of git\'s in anybody\'s repo: what is in the owner\'s stays as it was', () => {
  const o = run(`
    const tr = path.join(D, 'trace'); process.env.GIT_TRACE = tr; const hk = () => { const t = fs.existsSync(tr) ? fs.readFileSync(tr, 'utf8') : ''; fs.rmSync(tr, { force: true }); return t.split('\\n').filter((l) => /(run_command|exec|built-in):.*(maintenance run|gc --auto|repack)/.test(l)).length; };
    const loose = (r) => execFileSync('sh', ['-c', 'cd ' + r + '/.git/objects && find . -type f | sort'], { encoding: 'utf8' }).trim().split('\\n').filter((f) => !/info\\/(packs|commit-graph)/.test(f)); const out = {};
    const s = sess('sess_a', owner); await rr.makeOwnRepo(s); out.make = hk(); const tip = work(s.cwd); hk(); const had = loose(owner); const r = await rr.bringBack(s); out.bring = hk(); const now = loose(owner); out.kept = had.every((f) => now.includes(f)); out.landed = r.ok && g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'main')) === tip;
    const kid = sess('sess_k', s.cwd, { profile: { name: 'p', parent: 'sess_a' }, metadata: { forkPending: { branch: 'k', base: 'main' } } }); hk(); await rr.makeOwnRepo(kid); out.kid = hk(); work(kid.cwd, 2); hk(); out.kidOk = (await rr.bringBack(kid)).ok; out.kidBring = hk();
    const src = mk(path.join(D, 'repos', 'w2')); taint.record([src], 'sess_x', 't'); hk(); out.importOk = !!(await rr.importClean(src)).path; out.import = hk();
    // the trace would show it: a plain fetch does start it
    const c = path.join(D, 'ctl'); execFileSync('git', ['clone', '-q', owner, c], { env: { ...process.env, GIT_TRACE: '' } }); hk(); g(c, 'fetch', '-q'); out.control = hk() > 0; emit(out);
  `);
  expect(o).toEqual({ make: 0, bring: 0, kept: true, landed: true, kid: 0, kidOk: true, kidBring: 0, importOk: true, import: 0, control: true });
});
