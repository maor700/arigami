// In sidecar (tenant) mode every restricted session runs in ONE sandbox container: same user, shared folders. Until each has
// its own, none starts there unless the host's operator said so in one setting that names what is shared (default off):
// sandbox.restrictedSessionsShareFilesAndUser / ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER=1. Create, child,
// resume, message, one-shot: none goes around it, and nothing is made for a refused session.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const FLAG = 'ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER';
const decide = (file: unknown, env: Record<string, string> = {}) => {
  const d = tmpDir('optin-u-');
  if (file !== undefined) fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ sandbox: file }));
  fs.mkdirSync(path.join(d, 'work', 'job'), { recursive: true });
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR, job = path.join(D, 'work', 'job');
    const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
    const E = { id: 'claude', sandbox: true }, s = { id: 'sess_r', profile: { name: 'p' }, cwd: job };
    const out = { refusal: sbx.launchRefusal(s, E), full: sbx.launchRefusal({ id: 'f', cwd: job }, E), mode: sbx.sidecarMode() };
    if (sbx.sidecarMode()) { const w = sbx.wrapSpawn(s, { bin: '/bin/true', args: [], env: {}, cwd: job }, 'claude'); const spec = JSON.parse(fs.readFileSync(w.args[1], 'utf8')); fs.rmSync(w.args[1]); out.argv = spec.argv; out.error = spec.error || ''; out.written = [...taint.writersOf(job)]; }
    emit(out);
  `, { ARIGAMI_DIR: d, HOME: tmpDir('optin-uh-'), ...env });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};
const SIDE = (d: object = {}) => ({ mode: 'sidecar', agent: '127.0.0.1:1', workRoots: ['/'], ...d });

test('the default refuses, says what is shared and names the setting; the launch backstop refuses too and records nothing', () => {
  const o = decide(SIDE());
  expect(o.refusal).toMatch(/share/);
  expect(o.refusal).toContain(FLAG);
  expect(o).toMatchObject({ full: null, argv: [], written: [] });
  expect(o.error).toContain(FLAG);
});

test('only an explicit yes counts; the environment has the last word; docker mode is not affected', () => {
  const no = (r: any) => !!r.refusal;
  expect(no(decide(SIDE({ restrictedSessionsShareFilesAndUser: true })))).toBe(false);
  for (const v of ['true', 1, 'yes', {}, null]) expect(no(decide(SIDE({ restrictedSessionsShareFilesAndUser: v })))).toBe(true);
  expect(no(decide(SIDE(), { [FLAG]: '1' }))).toBe(false);
  for (const v of ['', '0', 'true', 'yes']) expect(no(decide(SIDE(), { [FLAG]: v }))).toBe(true);
  expect(no(decide(SIDE({ restrictedSessionsShareFilesAndUser: true }), { [FLAG]: '0' }))).toBe(true);
  expect(decide({ mode: 'docker', image: 'x', docker: '/bin/false' })).toMatchObject({ refusal: null, mode: false });
});

test('on a host: create, child, restart, message and one-shot of a restricted session — nothing reaches the sandbox, nothing is made', async () => {
  const dir = tmpDir('optin-h-'), home = tmpDir('optin-hh-'), work = path.join(dir, 'work'), job = path.join(work, 'job'), ws = path.join(dir, 'full');
  for (const d of [job, ws]) fs.mkdirSync(d, { recursive: true });
  let connections = 0;
  const agent = net.createServer((c) => { connections++; c.destroy(); });
  const aport = await new Promise<number>((res) => agent.listen(0, '127.0.0.1', () => res((agent.address() as net.AddressInfo).port)));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', agent: `127.0.0.1:${aport}`, workRoots: [work] } }));
  const stub = path.join(dir, 'stub.js');
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(dir)}+'/tok-'+process.env.ARIGAMI_SESSION_ID,process.env.ARIGAMI_TOKEN||'');setInterval(()=>{},1e6);\n`, { mode: 0o755 });
  let base = '', host: ChildProcess | null = null, admin = '';
  const call = async (tok: string, m: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const until = async (f: () => any, ms = 20000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(60)) { const v = await f(); if (v) return v; } throw new Error('condition not met'); };
  const boot = async (env: Record<string, string>) => {
    const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
    base = `http://127.0.0.1:${port}`;
    host = spawn('bun', ['server/index.ts'], { cwd: path.resolve(import.meta.dir, '..'), stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ...env } });
    await until(async () => (await fetch(base + '/__health').catch(() => null))?.ok);
    if (admin) return;
    const code = await until(() => { try { return fs.readFileSync(path.join(dir, 'run', 'pairing-code'), 'utf8').trim(); } catch { return ''; } });
    const pr = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 'owner@example.com' }) });
    const cookie = String(pr.headers.get('set-cookie') || '').split(';')[0];
    admin = ((await (await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"label":"t"}' })).json()) as any).token;
  };
  const stop = async () => { if (!host) return; const h = host; host = null; const gone = new Promise((res) => h.once('exit', res)); h.kill('SIGTERM'); await Promise.race([gone, Bun.sleep(8000).then(() => h.kill('SIGKILL'))]); };
  try {
    // with the opt-in: a restricted session exists and its launch does reach the sandbox (so the count below means something)
    await boot({ [FLAG]: '1' });
    expect((await call(admin, 'PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'] } }, attach: {} })).status).toBe(200);
    const r = await call(admin, 'POST', '/__api/sessions', { title: 'r', profile: 'p', cwd: job });
    expect(r.status).toBe(201);
    await until(() => connections > 0);
    await stop();
    // without it: the same host, the same session
    await Bun.sleep(300);
    connections = 0;
    // (its folder is a work area now: a launch that got any further would first make the session a folder of its own)
    await boot({ ARIGAMI_DEFAULT_CWD: job });
    const before = (await call(admin, 'GET', '/__api/sessions')).json.length;
    const create = await call(admin, 'POST', '/__api/sessions', { title: 'r2', profile: 'p', cwd: job });
    const full = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: ws })).json;
    const tok = await until(() => { try { return fs.readFileSync(path.join(dir, 'tok-' + full.id), 'utf8'); } catch { return ''; } });
    const child = await call(tok, 'POST', '/__api/sessions', { title: 'kid', profile: 'p', cwd: job });
    for (const x of [create, child]) { expect(x.status).toBeGreaterThanOrEqual(400); expect(JSON.stringify(x.json)).toContain(FLAG); }
    expect((await call(admin, 'GET', '/__api/sessions')).json.length).toBe(before + 1); // the Full one only
    const send = await call(admin, 'POST', `/__api/sessions/${r.json.id}/message`, { text: 'hi' });
    const restart = await call(admin, 'POST', `/__api/sessions/${r.json.id}/restart`, {});
    for (const x of [send, restart]) { expect(x.status).toBeGreaterThanOrEqual(400); expect(JSON.stringify(x.json)).toContain(FLAG); }
    await call(admin, 'POST', `/__api/sessions/${r.json.id}/changes/explain`, {});
    await call(admin, 'POST', `/__api/sessions/${r.json.id}/summary`, {});
    await Bun.sleep(2500);
    const s = (await call(admin, 'GET', `/__api/sessions/${r.json.id}`)).json;
    expect({ connections, cwd: s.cwd, own: s.metadata?.ownFolder ?? null, fork: s.metadata?.fork ?? null, made: fs.existsSync(path.join(work, '.arigami-restricted', r.json.id)) }).toEqual({ connections: 0, cwd: job, own: null, fork: null, made: false });
    // a session cannot set it: not in its own record, not through any config route
    await call(tok, 'PATCH', `/__api/sessions/${full.id}`, { metadata: { restrictedSessionsShareFilesAndUser: true } });
    for (const p of ['/__api/config', '/__api/sandbox']) for (const m of ['POST', 'PUT', 'PATCH']) await call(tok, m, p, { sandbox: { restrictedSessionsShareFilesAndUser: true } });
    expect((await call(tok, 'POST', '/__api/sessions', { title: 'kid2', profile: 'p', cwd: job })).status).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).sandbox.restrictedSessionsShareFilesAndUser ?? null).toBeNull();
  } finally { await stop(); agent.close(); }
}, 90_000);
