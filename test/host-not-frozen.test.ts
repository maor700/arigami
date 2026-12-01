// A restricted session must not be able to stop the host — Full sessions stop with it. A
// booted host with a docker that hangs (a stub: it records its calls) answers /__health within a second, on every path
// where the host waits for docker: Changes (warm and throwaway, and with a fifo anywhere git reads), the delete
// dialog, a delete, the merge status, the egress check, its own boot. At the function: an install's network calls, and a
// delete of very many files.
import { test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

// what git (or the host's own reading of a repo's layout) opens: the tree is its session's, so each can be a fifo
const FIFOS = ['.git/commondir', '.git/HEAD', '.git/config', '.git/index', '.git/packed-refs', '.git/refs/heads/work', '.git/info/exclude', '.git/info/attributes', '.git/objects/info/alternates', '.git/logs/HEAD', '.gitignore', '.gitattributes', '.gitmodules', 'f'];
const ROOT = path.resolve(import.meta.dir, '..');
const SETUP = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, log = path.join(D, 'calls'), stub = path.join(D, 'docker'), mode = path.join(D, 'mode'), tree = path.join(D, 'repos', 'tree');
  const g = (...a) => execFileSync('git', ['-C', tree, ...a], { stdio: 'ignore' });
  fs.mkdirSync(tree, { recursive: true }); g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(tree, 'f'), 'x'); g('add', '-A'); g('-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-qm', 'i'); g('checkout', '-qb', 'work');
  // what hangs is a word of the mode file: all, exec (a run or exec of a program), rm, infra (networks and the egress container).
  // A stub that hangs ends when nothing hangs any more (an empty mode file), or with the host that started it.
  fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`
    const fs = require('fs'), a = process.argv.slice(2), m = fs.existsSync(\${JSON.stringify(mode)}) ? fs.readFileSync(\${JSON.stringify(mode)}, 'utf8') : '';
    const kind = a[0] === 'rm' ? 'rm' : a[0] === 'network' || a[0] === 'container' || a.join(' ').includes('role=egress') ? 'infra' : a[0] === 'exec' || (a[0] === 'run' && !a.includes('-d')) ? 'exec' : 'other';
    const hang = m === 'all' || m.split(' ').includes(kind);
    fs.appendFileSync(\${JSON.stringify(log)}, JSON.stringify({ kind, hang, a }) + '\\\\n');
    if (hang) { const p = process.ppid; setInterval(() => { if (process.ppid !== p || !fs.readFileSync(\${JSON.stringify(mode)}, 'utf8')) process.exit(1); }, 200); }
    else if (a[0] === 'network' && a[1] === 'inspect' && a.join(' ').includes('Gateway')) console.log('127.0.0.1');
    else if (a[1] === 'inspect' && a[0] !== 'image') process.exit(1);
    else console.log(a[0] === 'ps' ? '' : 'true');
  \`, { mode: 0o755 });
  fs.writeFileSync(path.join(D, 'config.json'), JSON.stringify({ version: 1, sandbox: { mode: 'docker', image: 'x', docker: stub, hostListen: '127.0.0.1:0' }, reposDir: path.join(D, 'repos') }));
  const taint = await import('./server/lib/taint.ts'); taint.record([tree], 'sess_gone', 'test');
  const other = path.join(D, 'repos', 'other'), full = async () => { fs.mkdirSync(other); execFileSync('git', ['-C', other, 'init', '-q']); fs.writeFileSync(path.join(other, 'g'), 'x'); const st = await import('./server/state.ts'), s = st.createSession({ title: 'f', cwd: other }); st.flushState(); return s.id; };
  const restricted = async () => { const st = await import('./server/state.ts'), s = st.createSession({ title: 'r', cwd: tree }); s.profile = { name: 'p', layers: [{ name: 'p' }], parent: null }; taint.record([tree], s.id, 'test'); st.flushState(); return s.id; };
`;

async function withHost(env: Record<string, string>, boot: string, body: (h: {
  id: string; restricted: string; other: string; tree: string; say: (m: string) => void; hung: (f?: (c: any) => boolean) => number;
  get: (p: string, init?: RequestInit) => Promise<unknown>; slowest: (ms: number) => Promise<number>; listens: () => Promise<boolean>;
}) => Promise<void>) {
  const dir = tmpDir('frz-'), home = tmpDir('frz-home-'), log = path.join(dir, 'calls');
  const r = runInChild(SETUP + 'emit(tree); emit(await restricted()); emit(await full());', { ARIGAMI_DIR: dir, HOME: home }, { timeout: 30_000 });
  if (!r.ok) throw new Error(r.error);
  fs.writeFileSync(path.join(dir, 'mode'), boot);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const claude = path.join(dir, 'claude.js');
  fs.writeFileSync(claude, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const base = `http://127.0.0.1:${port}`, ctl = new AbortController();
  const host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: claude, ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ...env } });
  const up = async () => (await fetch(base + '/__health', { signal: AbortSignal.timeout(20_000) }).catch(() => null))?.ok;
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  try {
    let id = '';
    if (!boot) {
      for (let i = 0; i < 300 && !(await up()); i++) await Bun.sleep(100);
      expect(await up()).toBe(true);
      for (let i = 0; i < 100 && !calls().some((c) => c.a[0] === 'network' && c.a[1] === 'connect'); i++) await Bun.sleep(100); // the sandbox is up
      await fetch(base + '/__api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', cwd: r.out[0], metadata: { branch: 'work', base: 'main' } }) });
      id = ((await (await fetch(base + '/__api/sessions')).json()) as any[]).find((s) => s.cwd === r.out[0] && s.id !== r.out[1])?.id;
      expect(id).toBeTruthy();
    }
    await body({
      id, restricted: r.out[1], other: r.out[2], tree: r.out[0], say: (m) => fs.writeFileSync(path.join(dir, 'mode'), m),
      hung: (f = () => true) => calls().filter((c) => c.hang && f(c)).length,
      get: (p, init) => fetch(base + p, { ...init, signal: ctl.signal }).then((x) => x.text()).catch(() => null), // not waited for: it hangs, the host may not
      listens: () => new Promise((res) => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); res(true); }); c.on('error', () => res(false)); }),
      slowest: async (ms) => { let max = 0; for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(50)) { const t = performance.now(); if (!(await up())) return 99_999; max = Math.max(max, performance.now() - t); } return max; },
    });
  } finally {
    fs.writeFileSync(path.join(dir, 'mode'), ''); // what it removes on its way out does not hang
    ctl.abort();
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(25_000).then(() => host.kill('SIGKILL'))]);
  }
}
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(50); return f(); };

for (const [what, env] of [['warm', {}], ['throwaway', { ARIGAMI_SANDBOX_EXEC_WARM: '0' }]] as const) {
  test(`${what}: Changes, its diff and refs, the merge status, the delete dialog — docker hangs in the run, the host answers`, async () => {
    await withHost(env, '', async (h) => {
      for (const p of ['changes?mode=uncommitted', 'changes?mode=pr', 'changes/diff?path=f&mode=uncommitted', 'changes/refs', 'merge/status', 'cleanup']) {
        h.say('exec');
        const before = h.hung();
        void h.get(`/__api/sessions/${h.id}/${p}`);
        // merge/status reads a written tree's refs as data and may not need docker before its base is checked
        const reached = await until(() => h.hung() > before);
        const ms = await h.slowest(2500);
        expect([p, reached, ms < 1000 || ms]).toEqual([p, true, true]);
      }
    });
  }, 120_000);

  test(`${what}: a fifo anywhere git reads — only the call that meets it waits; the host and the other sessions answer`, async () => {
    await withHost(env, '', async (h) => {
      for (const at of FIFOS) {
        h.say('exec'); // the sandboxed git blocks on the fifo (real git, real fifo: the test below)
        const f = path.join(h.tree, at), kept = `${f}.kept`, had = fs.existsSync(f);
        if (had) fs.renameSync(f, kept); else fs.mkdirSync(path.dirname(f), { recursive: true });
        Bun.spawnSync(['mkfifo', f]);
        for (const id of [h.id, h.restricted]) for (const p of ['changes?mode=uncommitted', 'changes/diff?path=f&mode=uncommitted', 'merge/status', 'cleanup']) void h.get(`/__api/sessions/${id}/${p}`);
        const ms = await h.slowest(1500), t = performance.now();
        const other = JSON.parse(String(await h.get(`/__api/sessions/${h.other}/changes?mode=uncommitted`)));
        expect([at, ms < 1000 || ms, other.files?.map((x: any) => x.path), performance.now() - t < 2000]).toEqual([at, true, ['g'], true]);
        h.say(''); await Bun.sleep(500); // they end
        fs.rmSync(f); if (had) fs.renameSync(kept, f);
      }
      expect(h.hung()).toBeGreaterThan(0);
    });
  }, 120_000);
}

const haveDocker = () => Bun.spawnSync(['docker', 'image', 'inspect', 'arigami-sandbox:latest']).exitCode === 0;
test.skipIf(!haveDocker())('real git on a real fifo: its call ends at its limit with its container, the next one works, the host never waits', () => {
  for (const env of [{}, { ARIGAMI_SANDBOX_EXEC_WARM: '0' }] as Record<string, string>[]) {
    const sid = `sess_fifo_${Math.random().toString(36).slice(2, 10)}`;
    const r = runInChild(SETUP + `
      const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' }; cfg.reposDir = path.join(D, 'repos');
      const sbx = await import('./server/lib/sandbox.ts'), SID = ${JSON.stringify(sid)}; taint.record([tree], SID, 'test'); sbx.setSandboxRunDeps(() => [{ id: SID, profile: { name: 'p' }, cwd: tree }], (p) => p);
      const left = () => String(execFileSync('docker', ['ps', '-aq', '--filter', 'name=' + sbx.prefix() + '-exec-' + SID])).split(/\s+/).filter(Boolean).length;
      const git = (ms) => sbx.routeRun(tree, ['git', 'status', '--porcelain'], { timeoutMs: ms });
      const lag = async (f) => { let max = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 20); await Bun.sleep(60); max = 0; last = performance.now(); const r = await f(); max = Math.max(max, performance.now() - last); clearInterval(t); return [r, max < 900 || max]; };
      const out = {}; await git(60000);
      for (const at of ['.git/commondir', '.git/index', '.gitignore']) {
        const f = path.join(tree, at), had = fs.existsSync(f); if (had) fs.renameSync(f, f + '.kept');
        execFileSync('mkfifo', [f]); const [r, free] = await lag(() => git(2500)); fs.rmSync(f); if (had) fs.renameSync(f + '.kept', f);
        out[at] = { code: r.code, free, left: left(), next: (await git(60000)).code };
      }
      await sbx.stopWarmExec(SID); out.after = left(); emit(out);
    `, { ARIGAMI_DIR: tmpDir('frzd-'), HOME: tmpDir('frzd-home-'), ARIGAMI_PORT: '3526', ...env }, { timeout: 90_000 });
    if (!r.ok) throw new Error(r.error);
    for (const at of ['.git/commondir', '.git/index', '.gitignore']) expect([at, r.out[0][at]]).toEqual([at, { code: 124, free: true, left: 0, next: 0 }]);
    expect(r.out[0].after).toBe(0);
  }
}, 200_000);

test('a delete whose `docker rm` hangs — the host answers', async () => {
  await withHost({}, '', async (h) => {
    await h.get(`/__api/sessions/${h.restricted}/changes?mode=uncommitted`); // its warm container
    h.say('rm');
    void h.get(`/__api/sessions/${h.restricted}`, { method: 'DELETE' });
    const reached = await until(() => h.hung() > 0);
    const ms = await h.slowest(4000);
    expect([reached, ms < 1000 || ms]).toEqual([true, true]);
  });
}, 60_000);

test('the egress check every minute — docker hangs, the host answers', async () => {
  await withHost({ ARIGAMI_SANDBOX_EGRESS_CHECK_MS: '300' }, '', async (h) => {
    h.say('infra');
    const reached = await until(() => h.hung((c) => c.kind === 'infra') > 0);
    const ms = await h.slowest(4000);
    expect([reached, ms < 1000 || ms, h.hung((c) => c.kind === 'infra')]).toEqual([true, true, 1]); // one check at a time
  });
}, 60_000);

test('boot with a docker that hangs — the host answers', async () => {
  await withHost({}, 'all', async (h) => {
    while (!(await h.listens())) await Bun.sleep(20); // from the moment it takes connections, not from its first answer
    const ms = await h.slowest(4000);
    expect([h.hung((c) => c.a[0] === 'version'), ms < 1000 || ms]).toEqual([1, true]);
  });
}, 60_000);

test('at the function: an install whose networks hang, a delete whose rm hangs, a run past its limit whose docker left a child on the pipes', () => {
  const r = runInChild(SETUP + `
    const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
    const sbx = await import('./server/lib/sandbox.ts'); fs.mkdirSync(sbx.egressDir(), { recursive: true });
    sbx.setSandboxRunDeps(() => [{ id: 'sess_r', profile: { name: 'p' }, cwd: tree }], (p) => p);
    const say = (m) => fs.writeFileSync(mode, m), calls = () => fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
    // the longest the event loop stood still while \`f\` ran, for at most \`ms\`
    const lag = async (ms, f) => { let max = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 20); await Bun.sleep(60); max = 0; last = performance.now(); const r = await Promise.race([f(), Bun.sleep(ms)]); max = Math.max(max, performance.now() - last); clearInterval(t); return { r, free: max < 900 || max }; };
    const out = {};
    say('infra'); out.install = (await lag(3000, () => sbx.routeRun(tree, ['bun', 'install'], { needsNet: true, timeoutMs: 5000 }))).free;
    say(''); await sbx.routeRun(tree, ['git', 'status']); say('rm'); out.rm = (await lag(3000, async () => sbx.stopWarmExec('sess_r'))).free; out.rmCalled = calls().some((c) => c.kind === 'rm' && c.hang);
    // a docker that leaves something holding its output: the call still ends at its limit, and its container is removed by name
    say(''); process.env.ARIGAMI_SANDBOX_EXEC_WARM = '0'; fs.rmSync(log); const real = path.join(D, 'docker.real'); fs.renameSync(stub, real);
    fs.writeFileSync(stub, '#!/bin/sh\\necho "{\\\\"a\\\\":[\\\\"$1\\\\",\\\\"$3\\\\"],\\\\"all\\\\":\\\\"$*\\\\"}" >> ' + log + '\\n[ "$1" = run ] && sleep 8\\nexit 0\\n', { mode: 0o755 });
    const t0 = Date.now(), l = await lag(15000, () => sbx.routeRun(tree, ['git', 'status'], { timeoutMs: 1500 })); out.late = l.free; out.ended = Date.now() - t0 < 6000; out.code = l.r?.code;
    const c = calls(), name = / --name (\\S+)/.exec(c.find((x) => x.a[0] === 'run').all)?.[1]; out.removed = !!name && c.some((x) => x.a[0] === 'rm' && x.all.endsWith(name));
    emit(out);
  `, { ARIGAMI_DIR: tmpDir('frzf-'), HOME: tmpDir('frzf-home-'), ARIGAMI_PORT: '3524' }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ install: true, rm: true, rmCalled: true, late: true, ended: true, code: 124, removed: true });
}, 90_000);

test('a delete of a session that left very many files — its own folder and its scratch dir go without stopping the host', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR;
    const rr = await import('./server/lib/restricted-repo.ts'), taint = await import('./server/lib/taint.ts'), scratch = await import('./server/lib/scratch.ts');
    const own = path.join(D, 'repos', '.arigami-restricted', 'sess_many', 'work'), tmp = scratch.ensure('sess_many');
    for (const d of [own, tmp]) for (let i = 0; i < 120; i++) { const s = path.join(d, '' + i); fs.mkdirSync(s, { recursive: true }); for (let j = 0; j < 500; j++) fs.writeFileSync(path.join(s, '' + j), ''); }
    taint.record([own], 'sess_many', 'own folder');
    const s = { id: 'sess_many', profile: { name: 'p', layers: [], parent: null }, cwd: own, metadata: { ownFolder: { path: own, origin: D, reason: 'x', createdAt: '' } } };
    const lag = async (f) => { let max = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 20); await Bun.sleep(60); max = 0; last = performance.now(); const r = await f(); max = Math.max(max, performance.now() - last); clearInterval(t); return [r, max < 400 || max]; };
    const a = await lag(() => rr.removeOwnRepo(s)), b = await lag(() => scratch.remove('sess_many'));
    emit({ a, b, gone: !fs.existsSync(own) && !fs.existsSync(tmp) });
  `, { ARIGAMI_DIR: tmpDir('frzm-'), HOME: tmpDir('frzm-home-'), ARIGAMI_PORT: '3525' }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({ a: [{ removed: true }, true], b: [true, true], gone: true });
}, 90_000);
