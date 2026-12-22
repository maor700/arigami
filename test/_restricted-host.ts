// A host (auth on) whose restricted sessions start in a sidecar sandbox with a stub engine that records its own token and
// idles. Everything in one temp dir; stop() ends what it started.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { endOwn, sidecar } from './_sidecar.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
export async function until<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 20_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(60)) { const v = await fn(); if (v) return v as T; }
  throw new Error('condition not met in time');
}

export async function restrictedHost(more: Record<string, string> = {}) {
  const dir = tmpDir('arigami-rhost-'), home = path.join(dir, 'home'), ws = path.join(dir, 'workspace', 'w'), fullWs = path.join(dir, 'workspace', 'full');
  for (const d of [home, ws, fullWs]) fs.mkdirSync(d, { recursive: true });
  const engine = path.join(ws, 'stub.js');
  fs.writeFileSync(engine, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.includes('--input-format')){const at=${JSON.stringify(ws)}+'/'+process.env.ARIGAMI_SESSION_ID+'.json';fs.writeFileSync(at+'.tmp',JSON.stringify({pid:process.pid,cwd:process.cwd(),token:process.env.ARIGAMI_TOKEN}));fs.renameSync(at+'.tmp',at);setInterval(()=>{},1e6);}else console.log('{"result":"ok"}');\n`, { mode: 0o755 });
  const sbx = await sidecar([ws]);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { engines: { claude: engine, codex: engine } } }));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8', ...sbx.env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0', ...more };
  const host: ChildProcess = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, env, stdio: 'ignore' });
  const codeFile = path.join(dir, 'run', 'pairing-code');
  await until(async () => fs.existsSync(codeFile) && (await fetch(base + '/__health').catch(() => null))?.ok, 30_000);
  const pair = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' }) });
  const admin = String(pair.headers.get('set-cookie') || '').split(';')[0];
  /** `as`: a session's token, or the owner's cookie. */
  const call = async (as: string, m: string, p: string, body?: unknown) => {
    const r = await fetch(base + '/__api' + p, { method: m, headers: { 'content-type': 'application/json', ...(as === admin ? { cookie: admin } : { authorization: `Bearer ${as}` }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
  };
  const token = (id: string) => until(() => { try { return JSON.parse(fs.readFileSync(path.join(ws, `${id}.json`), 'utf8')).token as string; } catch { return null; } });
  let made = 0;
  /** A session of `profile` (none: Full) in a folder of its own. */
  const session = async (profile?: string, o: Record<string, unknown> = {}) => {
    const cwd = path.join(profile ? ws : fullWs, `s-${++made}`); // inside the host's own temp dir
    fs.mkdirSync(cwd);
    const r = await call(admin, 'POST', '/sessions', { title: 's', cwd, ...(profile ? { profile } : {}), ...o });
    if (r.status !== 201) throw new Error(`session: ${r.status} ${JSON.stringify(r.json)}`);
    return { id: r.json.id as string, token: await token(r.json.id), cwd: r.json.cwd as string };
  };
  const store = (profiles: unknown) => call(admin, 'PUT', '/session-profiles', { profiles, attach: {} });
  const stop = async () => { host.kill('SIGTERM'); sbx.stop(); await endOwn(dir); };
  return { dir, ws, base, admin, call, session, token, store, stop };
}
