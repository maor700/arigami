// The Full-session refusal judges every folder the session uses — its cwd (where the engines start),
// its worktree, and the folder the spawn was actually built for — and "open anyway" covers exactly what the owner accepted.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path');
  const D = process.env.ARIGAMI_DIR;
  const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: '/bin/false' };
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
  const w = path.join(D, 'a', 'written'), w2 = path.join(D, 'a', 'written2'), clean = path.join(D, 'a', 'clean');
  for (const d of [w, w2, clean]) fs.mkdirSync(d, { recursive: true });
  taint.record([w], 'sess_r', 't'); taint.record([w2], 'sess_r', 't');
  const E = { id: 'claude', sandbox: true }, real = (p) => fs.realpathSync(p);
  const no = (s) => !!sbx.launchRefusal(s, E);
  const spawnNo = (s, cwd) => { try { const b = { bin: 'x', args: [], env: {}, cwd }; return sbx.wrapSpawn(s, b, 'claude') !== b; } catch (e) { return /written by a restricted session/.test(e.message) ? 'refused' : String(e.message); } };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('g9-'), ARIGAMI_PORT: '3513', HOME: tmpDir('g9-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('cwd and worktree are both judged; a clean pair is not refused', () => {
  const o = run(`emit({ cwd: no({ cwd: w, metadata: { worktree: clean } }), wt: no({ cwd: clean, metadata: { worktree: w } }), clean: no({ cwd: clean, metadata: { worktree: clean } }) });`);
  expect(o).toEqual({ cwd: true, wt: true, clean: false });
});

test('the folder the spawn was built for is judged too, whatever the record says; a clean one is spawned exactly as built', () => {
  const o = run(`emit({ built: spawnNo({ id: 'sess_f', cwd: clean }, w), same: spawnNo({ id: 'sess_f', cwd: clean }, clean), accepted: spawnNo({ id: 'sess_f', cwd: w, taintAccepted: { path: real(w) } }, w) });`);
  expect(o).toEqual({ built: 'refused', same: false, accepted: false });
});

test('"open anyway" covers the folders the owner accepted, all of them, and nothing else', () => {
  const o = run(`
    const s = { cwd: w, metadata: { worktree: w2 } };
    emit({ paths: sbx.taintedFolders(s).sort(), one: no({ ...s, taintAccepted: { path: real(w) } }), both: no({ ...s, taintAccepted: { path: real(w), paths: [real(w), real(w2)] } }), other: no({ ...s, taintAccepted: { path: real(clean) } }), want: [real(w), real(w2)].sort() });
  `);
  expect(o.paths).toEqual(o.want);
  expect(o).toMatchObject({ one: true, both: false, other: true });
});

test('why it was refused names the folder that was: not the clean one of the pair, nor one the owner accepted', () => {
  const o = run(`
    const rel = (p) => p && path.basename(p);
    emit({ cwd: rel(sbx.refusedFolder({ cwd: w, metadata: { worktree: clean } })), wt: rel(sbx.refusedFolder({ cwd: clean, metadata: { worktree: w } })),
      second: rel(sbx.refusedFolder({ cwd: w, metadata: { worktree: w2 }, taintAccepted: { path: real(w) } })), none: sbx.refusedFolder({ cwd: clean }) });
  `);
  expect(o).toEqual({ cwd: 'written', wt: 'written', second: 'written2', none: null });
});

test('GET /__api/taint?session= describes that folder', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const net = await import('node:net'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = tmpDir('g9-boot-'), home = tmpDir('g9-boot-home-'), w = path.join(dir, 'area', 'written'), clean = path.join(dir, 'area', 'clean');
  for (const d of [w, clean]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['-C', w, 'init', '-q']);
  const r = runInChild(`(await import('./server/lib/taint.ts')).record([${JSON.stringify(w)}], 'sess_r', 't');`, { ARIGAMI_DIR: dir, HOME: home });
  if (!r.ok) throw new Error(r.error);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const stub = path.join(dir, 'stub.js'); fs.writeFileSync(stub, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const base = `http://127.0.0.1:${port}`, H = { 'content-type': 'application/json' };
  const host = spawn('bun', ['server/index.ts'], { cwd: path.resolve(import.meta.dir, '..'), stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } });
  try {
    for (let i = 0; i < 300 && !(await fetch(base + '/__health').catch(() => null))?.ok; i++) await Bun.sleep(100);
    await fetch(base + '/__api/sessions', { method: 'POST', headers: H, body: JSON.stringify({ title: 'pair', cwd: w, metadata: { worktree: clean } }) });
    const s = ((await (await fetch(base + '/__api/sessions')).json()) as any[]).find((x) => x.title === 'pair');
    const why = await (await fetch(`${base}/__api/taint?session=${s.id}`)).json() as any;
    expect(why.refused).toMatch(/written by a restricted session/);
    expect(why).toMatchObject({ path: fs.realpathSync(w), repo: true });
    expect(why.wrote.map((e: any) => e.by)).toEqual(['sess_r']);
  } finally {
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]);
  }
}, 60_000);
