// Host-started runs in a sandbox (docker mode), their life and their cost to the host. A slow or endless one does not
// stop the host (async, capped). A throwaway that times out is removed by name, and boot sweeps what a crash left. An
// install's proxy credential is in an env file (0600, removed), never in the docker CLI's argv. Its cpus are limited too.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path');
  const D = process.env.ARIGAMI_DIR, log = path.join(D, 'calls'), stub = path.join(D, 'docker'), mode = path.join(D, 'mode');
  // a stub docker: records argv (and what an --env-file held, with its mode); \`mode\` says what a run / exec does
  fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`
    const fs = require('fs'), a = process.argv.slice(2), i = a.indexOf('--env-file'), m = fs.existsSync(\${JSON.stringify(mode)}) ? fs.readFileSync(\${JSON.stringify(mode)}, 'utf8') : '';
    const env = i > 0 ? { text: fs.readFileSync(a[i + 1], 'utf8'), mode: (fs.statSync(a[i + 1]).mode & 0o777).toString(8), file: a[i + 1] } : null;
    fs.appendFileSync(\${JSON.stringify(log)}, JSON.stringify({ a, env }) + '\\\\n');
    const c = a.indexOf('--cidfile'); if (c > 0) fs.writeFileSync(a[c + 1], 'cid-1');
    const work = a[0] === 'exec' || (a[0] === 'run' && !a.includes('-d'));
    if (a[0] === 'ps') { console.log(a.join(' ').includes('role=exec-warm') ? 'warm1' : a.join(' ').includes('role=exec') ? 'left1 left2' : ''); }
    else if (a[1] === 'inspect') process.exit(1);
    else if (work && m === 'slow') setTimeout(() => console.log('late'), 2500);
    else if (work && m === 'hang') setInterval(() => {}, 1e6);
    else if (work && m === 'endless') { const b = 'x'.repeat(1 << 20); const w = () => { while (process.stdout.write(b)); process.stdout.once('drain', w); }; w(); }
    else if (work) console.log('ok');
  \`, { mode: 0o755 });
  const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
  const tree = path.join(D, 'repos', 'tree'); fs.mkdirSync(tree, { recursive: true }); taint.record([tree], 'sess_r', 't'); fs.mkdirSync(sbx.egressDir(), { recursive: true });
  sbx.setSandboxRunDeps(() => [{ id: 'sess_r', profile: { name: 'p' }, cwd: tree }], (p) => p);
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const say = (m) => fs.writeFileSync(mode, m);
  // how long the event loop was blocked while \`f\` ran
  const lag = async (f) => { let max = 0, last = performance.now(); const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 20); await Bun.sleep(60); last = performance.now(); max = 0; const r = await f(); max = Math.max(max, performance.now() - last); clearInterval(t); return { r, max }; };
`;
const run = (body: string, env: Record<string, string> = {}) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('life-'), ARIGAMI_PORT: '3522', HOME: tmpDir('life-home-'), ...env }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

for (const [what, env] of [['warm', {}], ['throwaway', { ARIGAMI_SANDBOX_EXEC_WARM: '0' }]] as const) {
  test(`G10, ${what}: a slow run does not block the host; its output is whole`, () => {
    const o = run(`await sbx.routeRun(tree, ['git', 'a']); say('slow'); const { r, max } = await lag(() => sbx.routeRun(tree, ['git', 'status'], { timeoutMs: 20000 })); emit({ out: r.out, code: r.code, free: max < 700 });`, env);
    expect(o).toEqual({ out: 'late\n', code: 0, free: true });
  }, 60_000);
  test(`G10, ${what}: endless output ends with a reason, not with the host's memory`, () => {
    const o = run(`await sbx.routeRun(tree, ['git', 'a']); say('endless'); const t0 = Date.now(); const r = await sbx.routeRun(tree, ['git', 'log'], { timeoutMs: 40000 }); emit({ code: r.code !== 0, err: r.err, quick: Date.now() - t0 < 30000, kept: r.out.length <= 256 * 1024 * 1024 });`, env);
    expect(o).toMatchObject({ code: true, quick: true, kept: true });
    expect(o.err).toMatch(/too much output/);
  }, 60_000);
}

test('G14: a throwaway has a name, and a timeout or endless output removes it by that name', () => {
  const o = run(`
    const res = {}; for (const m of ['hang', 'endless']) { fs.rmSync(log, { force: true }); say(m); const r = await sbx.routeRun(tree, ['git', 'x'], { timeoutMs: 1500 }); const c = calls(), a = c.find((x) => x.a[0] === 'run').a; const name = a[a.indexOf('--name') + 1]; res[m] = { code: r.code !== 0, named: a.includes('--name') && name.startsWith(sbx.prefix() + '-exec-'), removed: c.some((x) => x.a[0] === 'rm' && x.a.includes('-f') && x.a.includes(name)) }; }
    say(''); fs.rmSync(log, { force: true }); const a = await Promise.all([sbx.routeRun(tree, ['git', '1']), sbx.routeRun(tree, ['git', '2'])]); const names = calls().filter((x) => x.a[0] === 'run').map((x) => x.a[x.a.indexOf('--name') + 1]);
    emit({ ...res, distinct: new Set(names).size === names.length && names.length === 2, ok: a.every((r) => r.out === 'ok\\n') });
  `, { ARIGAMI_SANDBOX_EXEC_WARM: '0' });
  for (const k of ['hang', 'endless']) expect([k, o[k]]).toEqual([k, { code: true, named: true, removed: true }]);
  expect(o).toMatchObject({ distinct: true, ok: true });
}, 60_000);

test('G14: boot removes what a crashed host left, warm and throwaway', () => {
  const o = run(`const n = await sbx.removeWarmLeftovers(); emit({ n, rm: calls().filter((x) => x.a[0] === 'rm').flatMap((x) => x.a) });`);
  expect(o.n).toBe(3);
  for (const id of ['warm1', 'left1', 'left2']) expect(o.rm).toContain(id);
});

test('an install: its proxy credential is in an env file (0600, removed), not in any argv; the run still gets it', () => {
  const o = run(`
    await sbx.routeRun(tree, ['bun', 'install'], { needsNet: true }); const c = calls(), inst = c.find((x) => x.a.includes('install')), sec = /http:\\/\\/sess_r:([^@]+)@/.exec(inst.env?.text || '')?.[1] || '';
    say('hang'); fs.rmSync(log, { force: true }); await sbx.routeRun(tree, ['bun', 'install'], { needsNet: true, timeoutMs: 1200 }); const t = calls().find((x) => x.a.includes('install'));
    emit({ got: sec.length > 20, mode: inst.env?.mode, argv: c.some((x) => x.a.join(' ').includes('sess_r:') || (sec && x.a.join(' ').includes(sec))), gone: !fs.existsSync(inst.env?.file || '/'), goneAfterTimeout: !!t.env && !fs.existsSync(t.env.file), vars: ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'].every((k) => (inst.env?.text || '').includes(k + '=')), underSandbox: (inst.env?.file || '').startsWith(path.join(D, 'sandbox', 'run') + '/') });
  `);
  expect(o).toEqual({ got: true, mode: '600', argv: false, gone: true, goneAfterTimeout: true, vars: true, underSandbox: true });
}, 60_000);

test('G20: every such container has a cpu limit', () => {
  const o = run(`await sbx.routeRun(tree, ['git', 'a']); await sbx.routeRun(tree, ['bun', 'install'], { needsNet: true }); emit(calls().filter((x) => x.a[0] === 'run' && !x.a.join(' ').includes('role=egress')).map((x) => x.a[x.a.indexOf('--cpus') + 1]));`);
  expect(o).toEqual(['2', '2']);
});

test('warm, side by side: two calls share one container; one timing out takes it only when the other is done', () => {
  const o = run(`
    await sbx.routeRun(tree, ['git', 'a']); say('slow'); const slow = sbx.routeRun(tree, ['git', 'long'], { timeoutMs: 20000 }); await Bun.sleep(300); say('hang');
    const t = await sbx.routeRun(tree, ['git', 'stuck'], { timeoutMs: 600 }); const during = calls().filter((x) => x.a[0] === 'rm').length; const r = await slow; await Bun.sleep(300);
    emit({ runs: calls().filter((x) => x.a[0] === 'run').length, timedOut: t.code === 124, during, out: r.out, after: calls().filter((x) => x.a[0] === 'rm').length });
  `);
  expect(o).toEqual({ runs: 1, timedOut: true, during: 0, out: 'late\n', after: 1 });
}, 60_000);

test('behind a docker gate (exec is refused there): the throwaway answers, and no warm container is started again for nothing', () => {
  const o = run(`
    fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace("const work =", "if (a[0] === 'exec') { process.stderr.write('Error response from daemon: arigami docker gate: POST exec is not allowed'); process.exit(1); } const work ="));
    const a = await sbx.routeRun(tree, ['git', '1']), b = await sbx.routeRun(tree, ['git', '2']); await Bun.sleep(200); const c = calls().map((x) => x.a);
    emit({ out: a.out + b.out, warm: c.filter((x) => x[0] === 'run' && x.includes('-d')).length, exec: c.filter((x) => x[0] === 'exec').length, throwaway: c.filter((x) => x[0] === 'run' && !x.includes('-d')).length, removed: c.some((x) => x[0] === 'rm') });
  `);
  expect(o).toEqual({ out: 'ok\nok\n', warm: 1, exec: 2, throwaway: 2, removed: true }); // the call, and the probe that asks docker itself
});

test('N11: a program that talks like docker is not docker: run once, its words kept, warm containers stay on, and its 125 is not shown as docker\'s reason', () => {
  const o = run(`
    // the stub's program: says what \`mode\` holds and fails; docker itself is fine unless \`dead\` (no such container) or \`gate\` (exec refused)
    const dead = path.join(D, 'dead');
    fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`const fs=require('fs'),a=process.argv.slice(2),m=fs.existsSync(\${JSON.stringify(mode)})?fs.readFileSync(\${JSON.stringify(mode)},'utf8'):'',dead=fs.existsSync(\${JSON.stringify(dead)})?fs.readFileSync(\${JSON.stringify(dead)},'utf8'):'';
      fs.appendFileSync(\${JSON.stringify(log)},JSON.stringify({a})+'\\\\n');const no=(t,c)=>{process.stderr.write(t+'\\\\n');process.exit(c);};const c=a.indexOf('--cidfile');
      if(a[0]==='exec'){if(dead)no(dead,1);if(a.includes('/bin/true'))process.exit(0);if(m)no(m,1);console.log('ok');}
      else if(a[0]==='run'&&!a.includes('-d')){if(m==='nocreate')no('docker: Error response from daemon: gate says no',125);fs.writeFileSync(a[c+1],'cid');if(m)no(m,125);console.log('throwaway');}\`, { mode: 0o755 });
    const ask = async (m, d = '') => { say(m); fs.writeFileSync(dead, d); fs.rmSync(log, { force: true }); const r = await sbx.routeRun(tree, ['git', 'commit']); const c = calls().map((x) => x.a); return { code: r.code, err: r.err.trim(), out: r.out.trim(), why: r.unavailable || '', execs: c.filter((a) => a[0] === 'exec' && a.includes('commit')).length, runs: c.filter((a) => a[0] === 'run' && a.includes('commit')).length }; };
    await ask(''); const fake = [await ask('Error response from daemon: exec is not allowed'), await ask('No such container: x'), await ask('container is not running')], still = await ask('');
    const goneReal = await ask('', 'Error response from daemon: No such container: w'), back = await ask('');
    const gate = await ask('', 'Error response from daemon: exec is not allowed'), after = await ask('');
    process.env.ARIGAMI_SANDBOX_EXEC_WARM = '0'; const said = await ask('SESSION TEXT'), docker = await ask('nocreate');
    emit({ fake, still, goneReal, back, gate, after, said, docker });
  `);
  for (const [i, t] of ['Error response from daemon: exec is not allowed', 'No such container: x', 'container is not running'].entries()) expect(o.fake[i]).toEqual({ code: 1, err: t, out: '', why: '', execs: 1, runs: 0 });
  expect(o.still).toMatchObject({ out: 'ok', execs: 1, runs: 0 });
  expect(o.goneReal).toMatchObject({ out: 'throwaway', runs: 1 });
  expect(o.back).toMatchObject({ out: 'ok', execs: 1, runs: 0 });
  expect(o.gate).toMatchObject({ out: 'throwaway', runs: 1 });
  expect(o.after).toMatchObject({ out: 'throwaway', execs: 0, runs: 1 }); // a real gate: no warm containers from here on
  expect([o.said.why, o.docker.why]).toEqual(['docker could not start the container', 'docker: Error response from daemon: gate says no']);
}, 60_000);
