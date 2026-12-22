// A message a restricted session's host answered 200 waits while the session's repo is made. The host may
// restart in that time: the message is a pending prompt on disk until it is sent, and reaches the engine once, after the restart.
import { test, expect } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { runInChild } from './_child.js';
import { endOwn } from './_sidecar.ts';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const ended = (p: ChildProcess): Promise<unknown> => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((r) => p.once('exit', r)));
/** Ends this host, not the one booted after it: the timer goes with it. */
async function stop(p: ChildProcess, sig: NodeJS.Signals) {
  p.kill(sig);
  const t = setTimeout(() => p.kill('SIGKILL'), 8000);
  await ended(p);
  clearTimeout(t);
}

for (const [sig, late] of [['SIGKILL', false], ['SIGTERM', false], ['SIGKILL', true]] as const) test(`${sig} while the repo is made${late ? ', docker not up yet at the next boot' : ''}: the message, with its attachment, reaches the engine once after the restart`, async () => {
  const bin = tmpDir('fr-bin-'), dir = tmpDir('fr-'), home = path.join(dir, 'home'), stub = path.join(dir, 'docker'), got = path.join(dir, 'got'), hold = path.join(bin, 'hold');
  for (const d of [got, home, path.join(dir, 'repos')]) fs.mkdirSync(d, { recursive: true });
  // a clone waits for as long as `hold` is there
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" clone "*) echo x >> ${bin}/clones; while [ -e ${hold} ]; do sleep 0.1; done;; esac\nexec ${Bun.which('git')} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(stub, `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),v=(k)=>a[a.indexOf(k)+1];
if(fs.existsSync(${JSON.stringify(path.join(dir, 'down'))})){process.stderr.write('Cannot connect to the Docker daemon');process.exit(1);}
const c=a.indexOf('--cidfile');if(c>0)fs.writeFileSync(a[c+1],'cid');
if(a.includes('arigami.sandbox.role=session')){const id=a.find((x)=>x.startsWith('arigami.session=')).slice(16),f=${JSON.stringify(got)}+'/'+id;fs.appendFileSync(f,'START\\n');process.stdin.on('data',(d)=>fs.appendFileSync(f,d));process.stdin.on('end',()=>process.exit(0));setInterval(()=>{},1e6);}
else if(a.includes('arigami.sandbox.role=exec')){const i=a.indexOf('img');const r=require('child_process').spawnSync(v('--entrypoint'),a.slice(i+1),{cwd:v('--workdir'),stdio:'inherit'});process.exit(r.status??1);}
else if(a.join(' ').includes('Gateway'))console.log('127.0.0.1');
else if(a[1]==='inspect'&&a[0]!=='image')process.exit(1);
else console.log(a[0]==='ps'?'':'true');
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'docker', image: 'img', docker: stub, hostListen: '127.0.0.1:0' }, reposDir: path.join(dir, 'repos') }));
  const owner = path.join(dir, 'repos', 'owner');
  execFileSync('git', ['init', '-q', '-b', 'main', owner]);
  execFileSync('git', ['-C', owner, '-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'i']);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const claude = path.join(dir, 'claude.js'), base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(claude, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const boot = async () => {
    const h = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: claude, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_SANDBOX_EXEC_WARM: '0', ARIGAMI_SANDBOX_RETRY_MS: '1000' } });
    for (let i = 0; i < 300 && !(await fetch(base + '/__health', { keepalive: false, headers: { connection: 'close' } }).catch(() => null))?.ok; i++) await Bun.sleep(100);
    return h;
  };
  fs.writeFileSync(hold, '');
  let host = await boot();
  try {
    for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, 'run', 'pairing-code')); i++) await Bun.sleep(100);
    const pair = await fetch(base + '/__api/auth/pair', { keepalive: false, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fs.readFileSync(path.join(dir, 'run', 'pairing-code'), 'utf8').trim(), email: 'owner@example.com' }) });
    const cookie = String(pair.headers.get('set-cookie') || '').split(';')[0];
    const admin = ((await (await fetch(base + '/__api/auth/tokens', { keepalive: false, method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"label":"t"}' })).json()) as any).token;
    // a connection of its own each time (fetch may take one of the host that was killed, or one this host has just closed)
    const call = (m: string, p: string, body?: unknown) => new Promise<{ status: number; json: any }>((res, rej) => {
      const q = http.request(base + p, { method: m, agent: false, headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` } }, (x) => { let t = ''; x.on('data', (d) => (t += d)); x.on('end', () => { let j = null; try { j = JSON.parse(t); } catch {} res({ status: x.statusCode!, json: j }); }); });
      q.on('error', rej); q.end(body ? JSON.stringify(body) : undefined);
    });
    for (let i = 0; i < 150 && !(await call('GET', '/__api/sandbox')).json?.ready; i++) await Bun.sleep(100);
    expect((await call('PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'] } }, attach: {} })).status).toBe(200);
    const id = (await call('POST', '/__api/sessions', { title: 't', cwd: owner, profile: 'p' })).json.id, rec = async () => (await call('GET', `/__api/sessions/${id}`)).json;
    expect((await call('POST', `/__api/sessions/${id}/message`, { text: 'hello-there', attachments: [{ name: 'a.txt', type: 'text/plain', dataBase64: Buffer.from('attached').toString('base64') }] })).status).toBe(200);
    for (let i = 0; i < 100 && !fs.existsSync(path.join(bin, 'clones')); i++) await Bun.sleep(50);
    // waiting, in plain sight; auto-play is not what starts it
    expect((await rec()).pendingPrompts.map((p: any) => p.text)).toEqual(['hello-there']);
    await call('POST', `/__api/sessions/${id}/prompts/autoplay`, { on: true });
    await stop(host, sig);
    const sent = () => { try { return fs.readFileSync(path.join(got, id), 'utf8'); } catch { return ''; } };
    expect(sent()).toBe('');
    fs.rmSync(hold);
    if (late) fs.writeFileSync(path.join(dir, 'down'), '');
    host = await boot();
    if (late) { // longer than the queue's look: it waits, in plain sight, and the chat says for what
      await Bun.sleep(5000);
      const said = (await call('GET', `/__api/sessions/${id}/chat`)).json as any[];
      expect([(await rec()).pendingPrompts.map((p: any) => p.text), said.filter((e) => e.kind === 'error').length, said.filter((e) => /waits until the sandbox is ready: docker is not reachable/.test(e.text || '')).length, sent()]).toEqual([['hello-there'], 0, 1, '']);
      fs.rmSync(path.join(dir, 'down'));
    }
    for (let i = 0; i < 200 && !sent().includes('hello-there'); i++) await Bun.sleep(100);
    await Bun.sleep(3500); // longer than the queue's and auto-play's next look
    const file = /→ (\S+a\.txt)/.exec(JSON.parse(sent().split('\n').find((l) => l.includes('hello-there')) || '{}').message?.content?.[0]?.text || '')?.[1];
    expect([host.exitCode, host.signalCode]).toEqual([null, null]);
    const chat = (await call('GET', `/__api/sessions/${id}/chat`)).json as any[];
    expect([sent().split('hello-there').length - 1, /\[Queued prompt/.test(sent()), file && fs.readFileSync(file, 'utf8'), (await rec()).pendingPrompts, chat.filter((e) => e.kind === 'user').map((e) => e.text), chat.filter((e) => e.kind === 'error').map((e) => e.text)]).toEqual([1, false, 'attached', [], ['hello-there'], []]);
  } finally {
    fs.rmSync(hold, { force: true });
    await stop(host, 'SIGTERM');
    await endOwn(dir); // a host that was ended with SIGKILL leaves its CLI probe, and the stub never exits by itself
  }
}, 120_000);

test('the queue and its pending prompt: gone once sent, dropped or archived; removed by a person, it is not sent; play does not start it early; a path outside the upload dir is not restored', () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path');
    const state = await import('./server/state.ts'), claude = await import('./server/claude.js'), limits = await import('./server/profile-limits.ts');
    const sent = [], chat = {}; let ready = {}, fail = {};
    const on = { getSession: state.getSession, listSessions: () => state.listSessions({ archived: true }), send: (id, t, a, o) => { if (fail[id]) throw new Error('no engine'); sent.push([id, t, a.map((x) => x.name), o.saved]); }, interrupt() {}, kill() {}, appendChat: (id, e) => { (chat[id] ||= []).push(e.kind); }, notify() {},
      prepare: (id) => (ready[id] === 'bad' ? { error: 'cannot' } : ready[id] ? { ready: true } : { pending: 'making it' }),
      keep: (id, t, a, o) => state.addPendingPrompt(id, t, { attachments: a, ...(o.system ? { system: true } : {}) }).id, kept: (id, p) => !!state.getSession(id)?.pendingPrompts?.some((x) => x.id === p), unkeep: (id, p) => { state.removePendingPrompt(id, p); } };
    limits.wire(on);
    const profile = { name: 'p', tools: ['git'], parent: null }, mk = () => { const s = state.createSession({ title: 't', cwd: '/', metadata: {} }); state.getSession(s.id).profile = profile; return s.id; };
    const q = (id, t) => { const a = limits.admit(id); limits.enqueue(id, t, [{ name: 'n', path: '/x' }], {}, a.note); }, pend = (id) => (state.getSession(id).pendingPrompts || []).map((p) => p.text);
    const out = {}, ids = { ok: mk(), removed: mk(), bad: mk(), throws: mk(), archived: mk() };
    for (const [k, id] of Object.entries(ids)) q(id, k);
    out.waiting = Object.values(ids).map(pend);
    out.hold = (state.setPromptAutoPlay(ids.ok, true), state.autoPlayHold(state.getSession(ids.ok)));
    out.playedEarly = [claude.playPendingPrompt(ids.ok, state.getSession(ids.ok).pendingPrompts[0].id), claude.playPendingPrompt(ids.ok, null), sent.length, pend(ids.ok)];
    state.removePendingPrompt(ids.removed, state.getSession(ids.removed).pendingPrompts[0].id);
    for (const id of Object.values(ids)) ready[id] = true; ready[ids.bad] = 'bad'; fail[ids.throws] = true; state.patchSession(ids.archived, { archived: true });
    limits.drain();
    out.sent = sent.map(([id, ...x]) => [Object.keys(ids).find((k) => ids[k] === id), ...x]); out.left = Object.values(ids).map(pend); out.errors = ['bad', 'throws'].map((k) => chat[ids[k]].includes('error'));
    // boot: the record alone
    limits._reset(); sent.length = 0; ready = {}; const id = mk(), up = path.join(process.env.ARIGAMI_DIR, 'secret'); fs.writeFileSync(up, 'x'); state.addPendingPrompt(id, 'again', { attachments: [{ name: 's', path: up }] });
    out.restored = [claude.restoreQueuedTurns(), claude.restoreQueuedTurns(), limits.usageOf(id).queued]; ready[id] = true; limits.drain(); limits.drain(); out.after = [sent.map((x) => x.slice(1)), pend(id)];
    emit(out);
  `, { ARIGAMI_DIR: tmpDir('fr-u-'), HOME: tmpDir('fr-uh-') });
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toEqual({
    waiting: [['ok'], ['removed'], ['bad'], ['throws'], ['archived']], hold: null, playedEarly: [true, false, 0, ['ok']],
    sent: [['ok', 'ok', ['n'], true]], left: [[], [], [], [], []], errors: [true, true],
    restored: [1, 1, 1], after: [[['again', [], true]], []],
  });
});
