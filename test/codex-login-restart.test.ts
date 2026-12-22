// A restricted codex session's login is one file in its codex home (codex reads it there), written at each launch and removed when the
// launch ends. A restart's launch writes it BEFORE the previous launcher has ended: that one must not take it away — nor a one-shot of
// the same session. The last one to end removes it; a launcher that died without a word does not keep it for ever.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), { spawn } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, SID = 'sess_cx', mode = process.env.MODE;
  const { cfg } = await import('./server/lib/config.ts'); const ws = path.join(process.env.HOME, 'ws'), repo = path.join(ws, 'job'); fs.mkdirSync(repo, { recursive: true });
  // a stub docker: a session's container "runs" until its stdin ends or it is killed
  const stub = path.join(D, 'docker'); fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`const fs=require('fs'),a=process.argv.slice(2),c=a.indexOf('--cidfile');if(c>0)fs.writeFileSync(a[c+1],String(process.pid));if(a[0]==='kill')try{process.kill(Number(a.at(-1)),'SIGTERM')}catch{}
    if(a[0]==='run'&&a.includes('-i')){console.log('UP');process.stdin.on('end',()=>process.exit(0));process.stdin.resume();setInterval(()=>{},1e6);}else if(a[1]==='inspect')process.exit(1);\`, { mode: 0o755 });
  const agent = mode === 'sidecar' ? net.createServer((s) => { s.on('error', () => {}); let n = 0; s.on('data', () => { if (n++) s.destroy(); }); }).listen(0, '127.0.0.1') : null; if (agent) await new Promise((r) => agent.once('listening', r));
  cfg.sandbox = mode === 'docker' ? { mode, image: 'x', docker: stub } : { mode, agent: '127.0.0.1:' + agent.address().port, workRoots: [ws], restrictedSessionsShareFilesAndUser: true };
  const sbx = await import('./server/lib/sandbox.ts'), rr = await import('./server/lib/restricted-repo.ts'); rr.wire({ getSession: () => null, patchSession() {}, setCwd() {}, routeRun: async () => null, sidecar: mode === 'sidecar', workRoots: [ws], untildify: (p) => p });
  fs.mkdirSync(sbx.egressDir(), { recursive: true }); fs.writeFileSync(path.join(sbx.egressDir(), 'config.json'), JSON.stringify({ hostTarget: '127.0.0.1:1' }));
  const acct = path.join(D, 'acct'), hostHome = path.join(D, 'codex', SID); for (const d of [acct, hostHome]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(acct, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'not-a-key' })); fs.symlinkSync(path.join(acct, 'auth.json'), path.join(hostHome, 'auth.json'));
  const s = { id: SID, profile: { name: 'p', layers: [], parent: null }, cwd: repo, metadata: {} }, kids = [];
  const wrap = (run) => sbx.wrapSpawn(s, { bin: process.execPath, args: [], cwd: repo, env: { PATH: '/usr/bin:/bin', CODEX_HOME: hostHome, ARIGAMI_SESSION_ID: SID } }, 'codex', run);
  const start = (run) => { const b = wrap(run), p = spawn(b.bin, b.args, { cwd: b.cwd, env: b.env, stdio: ['pipe', 'pipe', 'pipe'] }); p.err = ''; p.stderr.on('data', (d) => (p.err += d)); p.up = new Promise((r) => { p.stdout.once('data', r); if (mode === 'sidecar') setTimeout(r, 700); }); p.gone = new Promise((r) => p.on('exit', r)); kids.push(p); return p; };
  const auth = path.join(D, 'sandbox', 'sessions', SID, 'codex', 'auth.json'), there = () => fs.existsSync(auth) && JSON.parse(fs.readFileSync(auth, 'utf8')).OPENAI_API_KEY === 'not-a-key';
  const end = async (p, sig) => { if (sig) p.kill(sig); else p.kill('SIGTERM'); await p.gone; };
  const left = () => fs.readdirSync(path.join(D, 'sandbox', 'sessions', SID, 'codex')).filter((n) => n.startsWith('auth')); const run_ = () => fs.readdirSync(path.join(D, 'sandbox', 'run'));
`;
const run = (mode: string, body: string) => {
  const r = runInChild(PRE + `try {` + body + `} finally { for (const k of kids) try { k.kill('SIGKILL'); } catch {} agent?.close(); }`, { MODE: mode, ARIGAMI_DIR: tmpDir('cx-'), ARIGAMI_PORT: '3533', HOME: tmpDir('cx-h-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

for (const mode of ['docker', 'sidecar']) test(`${mode}: the previous launcher ends after the next launch wrote its login: the login stays; the last one to end removes it`, () => {
  const o = run(mode, `
    const a = start(); await a.up; const first = there();
    const b = start(); await end(a); const afterOld = there(); await b.up; const running = there();
    const c = start(); await c.up; await end(c); const afterThird = there(); // ended before the second
    await end(b); emit({ first, afterOld, running, afterThird, last: left(), holds: run_().filter((n) => n.startsWith('hold-')).length, err: [a, b, c].map((x) => x.err).join('') });
  `);
  expect(o).toEqual({ first: true, afterOld: true, running: true, afterThird: true, last: [], holds: 0, err: '' });
}, 70_000);

test('docker: a one-shot of the same session ends while its engine runs', () => {
  const o = run('docker', `const a = start(); await a.up; const one = start('os1'); await one.up; await end(one); const still = there(); await end(a); emit({ still, last: left() });`);
  expect(o).toEqual({ still: true, last: [] });
}, 70_000);

test('a launcher killed outright, and a launch that was never started, do not keep the login once another has ended', () => {
  const o = run('docker', `
    const a = start(); await a.up; await end(a, 'SIGKILL'); const b = start(); await b.up; await end(b); const afterKill = left();
    wrap(); const never = there(); for (const f of run_()) { const p = path.join(D, 'sandbox', 'run', f); fs.utimesSync(p, new Date(Date.now() - 600e3), new Date(Date.now() - 600e3)); } const c = start(); await c.up; await end(c); emit({ afterKill, never, last: left() });
  `);
  expect(o).toEqual({ afterKill: [], never: true, last: [] });
}, 70_000);

test('sidecar: a codex home the session swapped for a link: nothing is removed through it', () => {
  const o = run('sidecar', `
    const a = start(); await a.up; const dir = path.dirname(auth), out = path.join(D, 'outside'); fs.mkdirSync(out); fs.writeFileSync(path.join(out, 'auth.json'), 'OWNER'); fs.renameSync(dir, dir + '.was'); fs.symlinkSync(out, dir);
    await end(a); emit({ owner: fs.existsSync(path.join(out, 'auth.json')) && fs.readFileSync(path.join(out, 'auth.json'), 'utf8'), n: fs.readdirSync(out).length });
  `);
  expect(o).toEqual({ owner: 'OWNER', n: 1 });
}, 70_000);

test('docker: a host boot removes a login the previous host\'s launches left', () => {
  const o = run('docker', `wrap(); const before = there(); await sbx.startSandbox({ sessionOf: () => null, getSession: () => null, handle() {} }, () => {}); emit({ before, after: left(), config: fs.existsSync(path.dirname(auth)) });`);
  expect(o).toEqual({ before: true, after: [], config: true });
}, 70_000);
