// The host's own git around a session's repo: making it, bringing it back and importing it neither
// block the host while git runs nor read a whole bundle into memory. What comes out is the same.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync, spawnSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, bin = path.join(D, 'bin'), slow = path.join(D, 'slow'), real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(bin, { recursive: true });
  // git, but the named subcommand takes 1.5 s when \`slow\` says so
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\\nif [ -f ' + slow + ' ]; then for a in "$@"; do grep -qx -- "$a" ' + slow + ' && sleep 1.5 && break; done; fi\\nexec ' + real + ' "$@"\\n', { mode: 0o755 });
  process.env.PATH = bin + ':' + process.env.PATH;
  const rr = await import('./server/lib/restricted-repo.ts'), taint = await import('./server/lib/taint.ts');
  const store = new Map(), g = (d, ...a) => execFileSync(real, ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, c) => { store.get(id).cwd = c; },
    routeRun: async (cwd, argv) => { const r = spawnSync(argv[0] === 'git' ? real : argv[0], argv.slice(1), { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' }; }, sidecar: false, workRoots: [], untildify: (p) => p });
  const mk = (p, n = 1) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), require('node:crypto').randomBytes(n)); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); return p; };
  const owner = mk(path.join(D, 'repos', 'owner'));
  const sess = (id, cwd, extra = {}) => { const s = { id, profile: { name: 'p', parent: null }, cwd, metadata: {}, ...extra }; store.set(id, s); return s; };
  const work = (d, n = 10) => { g(d, 'config', 'user.email', 's@b'); g(d, 'config', 'user.name', 's'); fs.writeFileSync(path.join(d, 'w'), require('node:crypto').randomBytes(n)); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'w'); return g(d, 'rev-parse', 'HEAD'); };
  const during = async (words, f) => { fs.writeFileSync(slow, words.join('\\n') + '\\n'); let max = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 20); const t0 = performance.now(); const r = await f(); max = Math.max(max, performance.now() - last); clearInterval(t); fs.rmSync(slow); return { r, free: max < 900, slowed: performance.now() - t0 > 1400 }; };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('bra-'), ARIGAMI_PORT: '3523', HOME: tmpDir('bra-home-') }, { timeout: 100_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('own repo (clone; from a parent\'s bundle), bring-back and import: the host answers while git is slow', () => {
  const o = run(`
    const res = {}; const s = sess('sess_a', owner);
    res.clone = await during(['clone'], () => rr.makeOwnRepo(s).then(() => 1)); const tip = work(s.cwd);
    res.fetch = await during(['fetch'], () => rr.bringBack(s)); res.landed = g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'main')) === tip;
    const kid = sess('sess_k', s.cwd, { profile: { name: 'p', parent: 'sess_a' }, metadata: { forkPending: { branch: 'k', base: 'main' } } });
    res.bundle = await during(['list-heads', 'clone'], () => rr.makeOwnRepo(kid).then((r) => r.kind));
    const src = mk(path.join(D, 'repos', 'written')); taint.record([src], 'sess_x', 't'); res.import = await during(['clone'], () => rr.importClean(src).then((r) => !!r.path));
    emit(res);
  `);
  for (const k of ['clone', 'fetch', 'bundle', 'import']) expect([k, o[k].slowed, o[k].free]).toEqual([k, true, true]);
  expect([o.landed, o.fetch.r.ok, o.bundle.r, o.import.r]).toEqual([true, true, 'bundle', true]);
}, 90_000);

test.skipIf(process.platform !== 'linux')('a 120 MB bundle is taken without being read into memory, and is whole', () => {
  const o = run(`
    const s = sess('sess_a', owner); await rr.makeOwnRepo(s); const tip = work(s.cwd, 120 << 20); Bun.gc(true);
    // the process's own peak (a synchronous read would hide from a timer)
    const hwm = () => Number(/VmHWM:\\s+(\\d+)/.exec(fs.readFileSync('/proc/self/status', 'utf8'))[1]) / 1024; fs.writeFileSync('/proc/self/clear_refs', '5'); const base = hwm();
    const r = await rr.bringBack(s);
    emit({ ok: r.ok, reason: r.reason || '', landed: g(owner, 'rev-parse', rr.restrictedRef('sess_a', 'main')) === tip, mb: Math.round(hwm() - base) });
  `);
  expect(o).toMatchObject({ ok: true, landed: true });
  expect(o.mb).toBeLessThan(90);
}, 90_000);

test('the size cap still holds while it is copied, and a bundle that grows past it is refused', () => {
  const o = run(`
    const s = sess('sess_a', owner); await rr.makeOwnRepo(s); work(s.cwd, 3 << 20); rr._setMaxBring(1 << 20); const r = await rr.bringBack(s);
    emit({ ok: r.ok, reason: r.reason, left: fs.readdirSync(path.join(D, 'sandbox', 'build')) });
  `);
  expect(o).toMatchObject({ ok: false, left: [] });
  expect(o.reason).toMatch(/too large/);
}, 60_000);

test('N13: a parent whose .git was pointed elsewhere, or whose folder leads out: nothing is put there; put back, the commits come', () => {
  const o = run(`
    const p = sess('sess_p', owner); await rr.makeOwnRepo(p); const kid = sess('sess_k', p.cwd, { profile: { name: 'p', parent: 'sess_p' }, metadata: { forkPending: { branch: 'k', base: 'main' } } }); await rr.makeOwnRepo(kid); const tip = work(kid.cwd);
    const other = mk(path.join(D, 'repos', 'other')), at = p.cwd, dot = path.join(at, '.git'), seen = new Set(), cp = fs.promises.copyFile; fs.promises.copyFile = (a, b, ...c) => { seen.add(fs.realpathSync(path.dirname(String(b)))); return cp(a, b, ...c); };
    const try1 = async () => { const r = await rr.bringBack(kid); return r.ok ? 'ok' : r.reason; }, out = {};
    fs.renameSync(dot, dot + '.was'); fs.writeFileSync(dot, 'gitdir: ' + path.join(other, '.git') + String.fromCharCode(10)); out.file = await try1(); fs.rmSync(dot);
    fs.symlinkSync(path.join(other, '.git'), dot); out.link = await try1(); fs.rmSync(dot); fs.renameSync(dot + '.was', dot);
    fs.renameSync(at, at + '.was'); fs.symlinkSync(other, at); out.folder = await try1(); fs.rmSync(at); fs.renameSync(at + '.was', at);
    out.put = [...seen].filter((x) => x.startsWith(fs.realpathSync(other))).length; out.refs = g(other, 'for-each-ref').includes('restricted'); out.back = await try1(); out.landed = g(at, 'rev-parse', rr.restrictedRef('sess_k', 'k')) === tip;
    emit(out);
  `);
  for (const k of ['file', 'link']) expect([k, o[k]]).toEqual([k, expect.stringMatching(/its origin .* is not used: its \.git leads to/)]);
  expect(o.folder).toMatch(/is not used: it leads out/);
  expect([o.put, o.refs, o.back, o.landed]).toEqual([0, false, 'ok', true]);
}, 60_000);
