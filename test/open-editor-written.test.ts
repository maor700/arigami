// "Open in editor" on a folder a restricted session wrote: an editor runs what the folder says with the owner's rights, so the
// host answers 409 with the reason until a person confirms exactly that folder; a session cannot. Any other folder: as before.
import { test, expect } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
test.skipIf(process.platform !== 'linux')('409 and the reason, then opened by a person who confirms that folder; never by a session; a clean folder is unchanged', async () => {
  const dir = tmpDir('oed-'), home = tmpDir('oed-h-'), bin = tmpDir('oed-bin-'), log = path.join(dir, 'opened');
  fs.writeFileSync(path.join(bin, 'code'), `#!/bin/sh\necho "$1" >> ${log}\n`, { mode: 0o755 });
  // the engine of a session leaves its own token, as any session holds it
  fs.writeFileSync(path.join(bin, 'claude-stub.js'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'token'))}, process.env.ARIGAMI_TOKEN || '');setInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR, mk = (n) => { const d = path.join(D, 'w', n); fs.mkdirSync(d, { recursive: true }); return d; };
    const written = mk('written'), clean = mk('clean'); (await import('./server/lib/taint.ts')).record([written], 'sess_gone', 'test');
    const st = await import('./server/state.ts'), a = st.createSession({ title: 'w', cwd: written }), b = st.createSession({ title: 'c', cwd: clean }); st.flushState();
    emit({ written, clean, w: a.id, c: b.id });
  `, { ARIGAMI_DIR: dir, HOME: home, ARIGAMI_PORT: String(port) });
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0], base = `http://127.0.0.1:${port}`;
  const host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_CLAUDE_BIN: path.join(bin, 'claude-stub.js'), ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } });
  try {
    for (let i = 0; i < 300 && !(await fetch(base + '/__health').catch(() => null))?.ok; i++) await Bun.sleep(100);
    const pair = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fs.readFileSync(path.join(dir, 'run', 'pairing-code'), 'utf8').trim(), email: 'owner@example.com' }) });
    const cookie = String(pair.headers.get('set-cookie') || '').split(';')[0];
    const admin = ((await (await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"label":"t"}' })).json()) as any).token;
    const open = async (tok: string, id: string, body: object) => { const x = await fetch(`${base}/__api/sessions/${id}/open-editor`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify(body) }); return { status: x.status, ...((await x.json().catch(() => ({}))) as any) }; };
    const opened = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
    expect(await open(admin, o.c, {})).toMatchObject({ status: 200, dir: o.clean });
    expect(await open(admin, o.w, {})).toMatchObject({ status: 409, reason: 'written', confirm: o.written, error: expect.stringMatching(/written by a restricted session.*with your rights/) });
    for (const confirm of [true, o.clean, '']) expect((await open(admin, o.w, { confirm })).status).toBe(409);
    await fetch(base + '/__api/sessions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` }, body: JSON.stringify({ title: 's', cwd: o.clean }) });
    const token = async () => { for (let i = 0; i < 100; i++) { try { const t = fs.readFileSync(path.join(dir, 'token'), 'utf8'); if (t) return t; } catch {} await Bun.sleep(100); } return ''; };
    for (const body of [{}, { confirm: o.written }]) expect(await open(await token(), o.w, body)).toMatchObject({ status: 403, error: expect.stringMatching(/only the owner/) });
    expect(opened()).toEqual([o.clean]);
    expect(await open(admin, o.w, { confirm: o.written })).toMatchObject({ status: 200, dir: o.written });
    expect(opened()).toEqual([o.clean, o.written]);
  } finally {
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]);
  }
}, 60_000);
