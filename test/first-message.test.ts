// A restricted session in a repo is started the moment it is made, while its own repo is still being made. That start was a
// process that only said so and exited: a message that arrived before it was gone was taken, written to it and lost, and the
// chat kept a stray error line. Nothing is started while the place is being made; a message sent at any moment reaches the
// engine, once. And a message the host queued and then cannot deliver is shown in the chat with the reason, not dropped.
import { test, expect } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { hostDiag } from './_host-diag.js';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');

// how soon its place is ready: git as it is, a git whose clone takes 1.5 s, and (in a work area) a folder of its own, made at once
for (const speed of ['as it is', 'slow']) test(`git ${speed}: a message sent 0–600 ms after a restricted session was made, in a checkout, a linked worktree and a work area: reaches its engine once, no error line`, async () => {
  const bin = tmpDir('fm-bin-'), git = Bun.which('git')!;
  if (speed === 'slow') fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" clone "*) echo x >> ${bin}/clones; sleep 1.5;; esac\nexec ${git} "$@"\n`, { mode: 0o755 });
  const dir = tmpDir('fm-'), home = tmpDir('fm-h-'), stub = path.join(dir, 'docker'), got = path.join(dir, 'got');
  for (const d of [got, path.join(dir, 'repos')]) fs.mkdirSync(d, { recursive: true });
  // a stub docker: a session's `run` keeps what its engine is sent, per session; a host-started run does its program right here
  fs.writeFileSync(stub, `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),v=(k)=>a[a.indexOf(k)+1];
const c=a.indexOf('--cidfile');if(c>0)fs.writeFileSync(a[c+1],'cid');
if(a.includes('arigami.sandbox.role=session')){const id=a.find((x)=>x.startsWith('arigami.session=')).slice(16),f=${JSON.stringify(got)}+'/'+id;fs.appendFileSync(f,'START\\n');process.stdin.on('data',(d)=>fs.appendFileSync(f,d));process.stdin.on('end',()=>process.exit(0));setInterval(()=>{},1e6);}
else if(a.includes('arigami.sandbox.role=exec')){const i=a.indexOf('img');const r=require('child_process').spawnSync(v('--entrypoint'),a.slice(i+1),{cwd:v('--workdir'),stdio:'inherit'});process.exit(r.status??1);}
else if(a.join(' ').includes('Gateway'))console.log('127.0.0.1');
else if(a[1]==='inspect'&&a[0]!=='image')process.exit(1);
else console.log(a[0]==='ps'?'':'true');
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'docker', image: 'img', docker: stub, hostListen: '127.0.0.1:0' }, reposDir: path.join(dir, 'repos') }));
  const owner = path.join(dir, 'repos', 'owner'), wt = path.join(dir, 'repos', 'owner-wt');
  execFileSync('git', ['init', '-q', '-b', 'main', owner]);
  const g = (...a: string[]) => execFileSync('git', ['-C', owner, '-c', 'user.email=a@b', '-c', 'user.name=x', ...a], { stdio: 'ignore' });
  fs.writeFileSync(path.join(owner, 'f'), 'x'); g('add', '-A'); g('commit', '-qm', 'i'); g('worktree', 'add', '-q', '-b', 'feat', wt);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const claude = path.join(dir, 'claude.js');
  fs.writeFileSync(claude, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const base = `http://127.0.0.1:${port}`;
  const host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: claude, ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_SANDBOX_EXEC_WARM: '0' } });
  try {
    for (let i = 0; i < 300 && !(await fetch(base + '/__health').catch(() => null))?.ok; i++) await Bun.sleep(100);
    for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, 'run', 'pairing-code')); i++) await Bun.sleep(100);
    const pair = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fs.readFileSync(path.join(dir, 'run', 'pairing-code'), 'utf8').trim(), email: 'owner@example.com' }) });
    const cookie = String(pair.headers.get('set-cookie') || '').split(';')[0];
    const admin = ((await (await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"label":"t"}' })).json()) as any).token;
    const call = async (m: string, p: string, body?: unknown) => { const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: x.status, json: (await x.json().catch(() => null)) as any }; };
    for (let i = 0; i < 150 && !(await call('GET', '/__api/sandbox')).json?.ready; i++) await Bun.sleep(100);
    const pr = await call('PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'] } }, attach: {} });
    if (pr.status !== 200) throw new Error(`profiles ${pr.status} ${JSON.stringify(pr.json)}${hostDiag(host)}`);
    const rows: { id: string; what: string }[] = [];
    for (const [where, cwd] of [['checkout', owner], ['worktree', wt], ['work area', path.join(dir, 'repos')]]) for (const ms of [0, 60, 100, 200, 250, 600]) {
      const s = await call('POST', '/__api/sessions', { title: 't', cwd, profile: 'p' });
      expect([where, s.status]).toEqual([where, 201]);
      await Bun.sleep(ms);
      const r = await call('POST', `/__api/sessions/${s.json.id}/message`, { text: `hello-${s.json.id}` });
      rows.push({ id: s.json.id, what: `${where} +${ms} ms: ${r.status}` });
    }
    if (speed === 'slow') expect(fs.readFileSync(path.join(bin, 'clones'), 'utf8').split('x').length - 1).toBe(12);
    const sent = (id: string) => { try { return fs.readFileSync(path.join(got, id), 'utf8'); } catch { return ''; } };
    for (let i = 0; i < 200 && !rows.every((r) => sent(r.id).includes(`hello-${r.id}`)); i++) await Bun.sleep(100);
    for (const r of rows) {
      const chat = (await call('GET', `/__api/sessions/${r.id}/chat`)).json as any[];
      expect([r.what, sent(r.id).split(`hello-${r.id}`).length - 1, sent(r.id).split('START').length - 1, chat.filter((e) => e.kind === 'error').map((e) => e.text), chat.filter((e) => e.kind === 'user').length]).toEqual([r.what.replace(/\d+$/, '200'), 1, 1, [], 1]);
    }
  } finally {
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]);
  }
}, 120_000);

test('while its place is being made nothing runs; if it cannot be made, the queued message and the reason are in the chat', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process'), D = process.env.ARIGAMI_DIR;
    const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'img', docker: '/bin/false' };
    const state = await import('./server/state.ts'), claude = await import('./server/claude.js'), rr = await import('./server/lib/restricted-repo.ts'), limits = await import('./server/profile-limits.ts');
    const repo = path.join(D, 'repos', 'r'); execFileSync('git', ['init', '-q', '-b', 'main', repo]); execFileSync('git', ['-C', repo, '-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'i']);
    rr.wire({ getSession: (id) => state.getSession(id), patchSession: (id, p) => state.patchSession(id, p, { host: true }), setCwd: () => { throw new Error('no room'); }, routeRun: async () => null, sidecar: false, workRoots: [], untildify: (p) => p });
    const s = state.createSession({ title: 't', cwd: repo }); s.profile = { name: 'p', layers: [], parent: null };
    let start = ''; try { claude.ensureRunning(s.id); } catch (e) { start = e.status + (e.pending ? ' pending' : '') + ' ' + e.message; }
    const out = { start, running: claude.isRunning(s.id), taken: claude.sendMessage(s.id, 'my words') };
    const chat = () => claude.getChat(s.id, 0).map((e) => [e.kind, e.text]);
    for (let i = 0; i < 100 && !chat().some(([k]) => k === 'error'); i++) { await Bun.sleep(100); limits.drain(); }
    emit({ ...out, runningAfter: claude.isRunning(s.id), chat: chat().filter(([k]) => k !== 'system') });
  `, { ARIGAMI_DIR: tmpDir('fmc-'), HOME: tmpDir('fmc-h-'), ARIGAMI_PORT: '3529' });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toMatchObject({ running: false, taken: true, runningAfter: false });
  expect(r.out[0].start).toMatch(/^409 pending making this session a repo of its own/);
  expect(r.out[0].chat).toEqual([['user', 'my words'], ['error', expect.stringMatching(/^not delivered: .*own repo/)]]);
});
