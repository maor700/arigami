// The container that runs host git or an install in a written tree gets the folder the host
// recorded, whole, and nothing the tree's own pointers name — plain or odd `commondir`, a `.git` file, a tree that was moved,
// a written git dir of a checkout that is not. The pointers are read exactly as git reads them, so host and container agree.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, log = path.join(D, 'calls'), stub = path.join(D, 'docker');
  fs.writeFileSync(stub, '#!' + process.execPath + '\\nrequire("fs").appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(process.argv.slice(2)) + "\\\\n");', { mode: 0o755 });
  const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts'), { locateRepo } = await import('./server/lib/git-locate.ts');
  sbx.setSandboxRunDeps(() => [], (p) => p); fs.mkdirSync(sbx.egressDir(), { recursive: true });
  const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const repo = (...p) => { const d = mk(...p); execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']); return d; };
  const secret = repo(D, 'repos', 'secret'), home = mk(D, 'repos', 'private'), tree = repo(D, 'repos', 'tree'), git = path.join(tree, '.git');
  // what a routed git call (warm) and an install (throwaway) mounted, as host paths
  const mounts = async (cwd) => { fs.rmSync(log, { force: true }); await sbx.routeRun(cwd, ['git', 'status']); process.env.ARIGAMI_SANDBOX_EXEC_WARM = '0'; await sbx.routeRun(cwd, ['git', 'status']); delete process.env.ARIGAMI_SANDBOX_EXEC_WARM; await sbx.routeRun(cwd, ['bun', 'install'], { needsNet: true });
    const runs = fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)).filter((a) => a[0] === 'run' && a.includes('--mount') && !a.join(' ').includes('role=egress')); await sbx.stopWarmExec('_exec');
    return runs.map((a) => a.filter((x) => /^type=bind/.test(x)).map((x) => /source=([^,]*)/.exec(x)[1])); };
  const foreign = (ms, ok) => ms.length < 3 ? 'too few runs' : ms.flat().filter((m) => m !== ok && !(m + '/').startsWith(ok + '/'));
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('xm-'), ARIGAMI_PORT: '3521', HOME: tmpDir('xm-home-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('a recorded tree whose pointers name another repo or a private folder: only the tree is mounted', async () => {
  const o = run(`
    taint.record([tree], 'sess_r', 't'); const res = {};
    for (const [k, v] of Object.entries({ plain: path.join(secret, '.git'), nl: path.join(secret, '.git') + '\\n', space: ' ' + path.join(secret, '.git'), tab: '\\t' + path.join(secret, '.git'), home })) { fs.writeFileSync(path.join(git, 'commondir'), v); res[k] = foreign(await mounts(tree), tree); }
    fs.rmSync(git, { recursive: true }); for (const [k, v] of Object.entries({ file: 'gitdir: ' + path.join(secret, '.git') + '\\n', fileHome: 'gitdir: ' + home })) { fs.writeFileSync(git, v); res[k] = foreign(await mounts(tree), tree); }
    emit(res);
  `);
  for (const [k, v] of Object.entries(o)) expect([k, v]).toEqual([k, []]);
}, 60_000);

test('the same after the tree was MOVED (the registry knows it by its inode), and in a subfolder of it', async () => {
  const o = run(`
    taint.record([tree], 'sess_r', 't'); const to = path.join(D, 'repos', 'elsewhere'); fs.renameSync(tree, to); mk(to, 'sub'); fs.writeFileSync(path.join(to, '.git', 'commondir'), path.join(secret, '.git'));
    emit({ top: foreign(await mounts(to), to), sub: foreign(await mounts(path.join(to, 'sub')), to), root: taint.rootOf(path.join(to, 'sub')) === to });
  `);
  expect(o).toEqual({ top: [], sub: [], root: true });
}, 60_000);

test('a checkout nobody wrote whose git dir was written: its commondir is that session\'s word too', async () => {
  const o = run(`
    taint.record([git], 'sess_r', 't'); const plain = foreign(await mounts(tree), tree); fs.writeFileSync(path.join(git, 'commondir'), path.join(secret, '.git'));
    emit({ plain, pointed: foreign(await mounts(tree), tree) });
  `);
  expect(o).toEqual({ plain: [], pointed: [] });
}, 60_000);

test('pointers are read as git reads them: only the end of line is cut', () => {
  const o = run(`
    const w = path.join(D, 'w'); mk(w); const sp = mk(tree, ' sp'), at = (body) => { fs.rmSync(path.join(w, '.git'), { recursive: true, force: true }); fs.writeFileSync(path.join(w, '.git'), body); const r = locateRepo(w); return r && r.top === fs.realpathSync(w) ? r.gitDir : null; };
    const cd = (body) => { fs.writeFileSync(path.join(git, 'commondir'), body); return locateRepo(tree).commonDir; };
    emit({ nl: at('gitdir: ' + git + '\\r\\n') === git, two: at('gitdir:  ' + git) === path.join(fs.realpathSync(w), ' ' + git), later: at('x\\ngitdir: ' + git), nospace: at('gitdir:' + git), trail: at('gitdir: ' + git + ' ') === git + ' ',
      cnl: cd('../../secret/.git\\n\\r\\n') === path.join(secret, '.git'), cspace: cd(' sp') === path.join(git, ' sp'), ctrail: cd('../../secret/.git ') === path.resolve(git, '../../secret/.git ') });
  `);
  expect(o).toEqual({ nl: true, two: true, later: null, nospace: null, trail: true, cnl: true, cspace: true, ctrail: true });
});

test('N6: a live session that swapped its folder for a link (to an owner repo, to another session\'s): nothing runs, nothing is mounted; that repo itself is asked as before', () => {
  const o = run(`
    const kids = [], ask = async (cwd) => { fs.rmSync(log, { force: true }); const r = await sbx.routeRun(cwd, ['git', 'status']); const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter((l) => l.includes('--mount')).length : 0; return r === null ? 'host' : (r.unavailable || 'ran') + (n ? ' MOUNTED' : ''); };
    sbx.setSandboxRunDeps(() => kids, (p) => p); process.env.ARIGAMI_SANDBOX_EXEC_WARM = '0';
    const fork = repo(D, 'repos', 'mine'), other = repo(D, 'repos', 'theirs'); taint.record([fork], 'sess_l', 't'); taint.record([other], 'sess_o', 't');
    const at = (n) => { const d = path.join(fork, n); fs.mkdirSync(d); kids.push({ id: 'sess_l', profile: { name: 'p' }, cwd: d, metadata: {} }); return d; };
    const a = at('a'), b = at('b'), c = at('c'), d = at('d'); const before = await ask(a);
    const swap = (p, to) => { fs.rmdirSync(p); fs.symlinkSync(to, p); }; swap(a, secret); swap(b, other); swap(c, path.join(fork, 'd'));
    emit({ before, owner: await ask(a), inside: await ask(path.join(a, '.git')), others: await ask(b), inner: await ask(c), ownerRepo: await ask(secret), theirs: await ask(other), whole: await ask(fork),
      tainted: [taint.isTreeTainted(a), taint.isTreeTainted(secret)], unlaunched: await (async () => { kids.push({ id: 'sess_new', profile: { name: 'p' }, cwd: secret, metadata: {} }); return ask(secret); })() });
  `);
  expect(o).toMatchObject({ before: 'ran MOUNTED', inner: 'ran MOUNTED', ownerRepo: 'host', theirs: 'ran MOUNTED', whole: 'ran MOUNTED', tainted: [true, false], unlaunched: 'ran MOUNTED' });
  for (const k of ['owner', 'inside', 'others']) expect([k, o[k]]).toEqual([k, expect.stringMatching(/^refused: .* leads out of the folder its session was given$/)]);
});

test('the same when the repos folder is itself a link: a swapped folder is refused, by whichever name; one that was not is asked as before', () => {
  const o = run(`
    const kids = [], alias = path.join(D, 'repos-link'); fs.symlinkSync(path.join(D, 'repos'), alias); process.env.ARIGAMI_SANDBOX_EXEC_WARM = '0';
    const ask = async (cwd) => { fs.rmSync(log, { force: true }); const r = await sbx.routeRun(cwd, ['git', 'status']); const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter((l) => l.includes('--mount')).length : 0; return r === null ? 'host' : (r.unavailable || 'ran') + (n ? ' MOUNTED' : ''); };
    sbx.setSandboxRunDeps(() => kids, (p) => p); const fork = repo(D, 'repos', 'mine'); taint.record([path.join(alias, 'mine')], 'sess_l', 't');
    for (const n of ['a', 'b']) { fs.mkdirSync(path.join(fork, n)); kids.push({ id: 'sess_l', profile: { name: 'p' }, cwd: path.join(alias, 'mine', n), metadata: {} }); }
    const before = await ask(path.join(alias, 'mine', 'a')); fs.rmdirSync(path.join(fork, 'a')); fs.symlinkSync(secret, path.join(fork, 'a'));
    const names = [path.join(alias, 'mine', 'a'), path.join(fork, 'a'), path.join(alias, 'mine', 'a', '.git')];
    emit({ before, swapped: await (async () => { const r = []; for (const n of names) r.push(await ask(n)); return r; })(), other: await ask(path.join(alias, 'mine', 'b')), owner: [await ask(secret), await ask(path.join(alias, 'secret'))],
      leads: names.map((n) => taint.leadsOut(n)), tainted: names.map((n) => taint.isTreeTainted(n)), given: taint.givenAt(names[0], 'sess_l'), clean: [taint.inRecorded(secret), taint.inRecorded(path.join(alias, 'secret')), taint.inRecorded(alias)] });
  `);
  expect([o.before, o.other, o.owner]).toEqual(['ran MOUNTED', 'ran MOUNTED', ['host', 'host']]);
  for (const x of o.swapped) expect(x).toMatch(/^refused: .* leads out of the folder its session was given$/);
  expect([o.leads, o.tainted, o.given, o.clean]).toEqual([[true, true, true], [true, true, true], true, [false, false, false]]);
});
