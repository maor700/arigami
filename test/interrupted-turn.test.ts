// A host with a stub engine: what a person sees after an answer was cut off, and after a conversation that never started.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
let dir: string, base: string, port: number, host: ChildProcess, engine: string, got: string;

const ENGINE = (log: string) => `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),v=(k)=>a.includes(k)?a[a.indexOf(k)+1]:null,out=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
if(a.includes('--version')){console.log('9.9.9 (Claude Code)');process.exit(0);}
const old=v('--resume'),id=old||v('--session-id'),known=${JSON.stringify(log)}+'.known';
const has=()=>{try{return fs.readFileSync(known,'utf8').includes(id)}catch{return false}};
if(old&&!has()){out({type:'result',subtype:'error_during_execution',is_error:true,session_id:id,errors:['No conversation found with session ID: '+id]});setTimeout(()=>process.exit(1),50);}
else{let b='';process.stdin.on('data',(d)=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);if(!l.trim())continue;const j=JSON.parse(l);
if(j.type==='control_request')out({type:'control_response',response:{subtype:'success',request_id:j.request_id,response:{}}});
if(j.type==='user'){fs.appendFileSync(known,id+'\\n');fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({id,text:JSON.stringify(j.message.content)})+'\\n');
if(/LONG-ANSWER/.test(l))continue;out({type:'assistant',session_id:id,message:{role:'assistant',content:[{type:'text',text:'fine'}]}});out({type:'result',subtype:'success',is_error:false,session_id:id,result:'fine'});}}});process.stdin.on('end',()=>process.exit(0));}
`;
async function until<T>(fn: () => Promise<T> | T, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; ; await Bun.sleep(50)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`not in time: ${fn}`);
  }
}
async function api(method: string, p: string, body?: unknown): Promise<any> {
  const r = await fetch(`${base}/__api${p}`, { method, headers: { 'content-type': 'application/json', connection: 'close' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json().catch(() => null);
}
async function boot() {
  host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: path.join(dir, 'home'), TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } });
  await until(async () => (await fetch(`${base}/__health`, { headers: { connection: 'close' } }).catch(() => null))?.ok, 30_000);
}
async function stop(sig: NodeJS.Signals) {
  const gone = new Promise((r) => host.once('exit', r));
  host.kill(sig);
  await gone;
}
const chat = (id: string): Promise<any[]> => api('GET', `/sessions/${id}/chat`);
const session = (id: string) => api('GET', `/sessions/${id}`);
const make = async (title: string) => (await api('POST', '/sessions', { title, cwd: path.join(dir, 'work') })).id as string;
const received = (text: string) => { try { return fs.readFileSync(got, 'utf8').split('\n').filter((l) => l.includes(text)); } catch { return []; } };

beforeAll(async () => {
  dir = tmpDir('arigami-cut-');
  engine = path.join(dir, 'claude');
  got = path.join(dir, 'got');
  for (const d of ['home', 'work']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(engine, '#!/nonexistent/node\n', { mode: 0o755 });
  port = await new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
  base = `http://127.0.0.1:${port}`;
  await boot();
}, 40_000);
afterAll(() => stop('SIGTERM'));

test('the folder of the repositories is there from the first start', () => {
  expect(fs.existsSync(path.join(dir, 'repos'))).toBe(true);
});

test('a message that found no engine reaches the conversation that starts after the repair', async () => {
  const id = await make('no engine');
  await api('POST', `/sessions/${id}/message`, { text: 'FIRST-TASK' });
  await until(async () => (await session(id)).claude?.state === 'dead');
  fs.writeFileSync(engine, ENGINE(got), { mode: 0o755 });
  await api('POST', `/sessions/${id}/message`, { text: 'try again' });
  const [line] = await until(() => { const l = received('try again'); return l.length ? l : null; }) as string[];
  expect(line).toContain('FIRST-TASK');
  await until(async () => (await chat(id)).some((e) => e.kind === 'result'));
  expect((await chat(id)).filter((e) => /No conversation found/.test(e.text || ''))).toEqual([]);
}, 30_000);

test('a session with no messages restarts empty and ready', async () => {
  const id = await make('empty');
  await api('POST', `/sessions/${id}/restart`, {});
  await until(async () => (await session(id)).claude?.sessionId);
  await api('POST', `/sessions/${id}/restart`, {});
  await Bun.sleep(1500);
  expect((await session(id)).claude.state).toBe('idle');
  expect((await chat(id)).filter((e) => e.kind === 'error' || e.isError)).toEqual([]);
}, 30_000);

test('an answer that a restart of the host cut off is marked once, and a finished one is not', async () => {
  const cut = await make('cut'), whole = await make('whole');
  await api('POST', `/sessions/${whole}/message`, { text: 'short' });
  await until(async () => (await chat(whole)).some((e) => e.kind === 'result'));
  await api('POST', `/sessions/${cut}/message`, { text: 'LONG-ANSWER' });
  await until(() => received('LONG-ANSWER').length);
  await Bun.sleep(1000);
  const marks = async (id: string) => (await chat(id)).filter((e) => /restarted in the middle/.test(e.text || '')).length;
  await stop('SIGKILL');
  await boot();
  await until(async () => (await session(cut)).sessionState?.state === 'fail');
  expect((await session(whole)).sessionState?.state).not.toBe('fail');
  await stop('SIGTERM');
  await boot();
  await Bun.sleep(500);
  expect([await marks(cut), await marks(whole)]).toEqual([1, 0]);
}, 60_000);

test('a turn that waited for an approval when the host restarted is marked too', async () => {
  const id = await make('asks');
  await api('POST', `/sessions/${id}/message`, { text: 'LONG-ANSWER asks' });
  await until(() => received('LONG-ANSWER asks').length);
  await stop('SIGTERM');
  const file = path.join(dir, 'state.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.sessions.find((s: any) => s.id === id).claude.state = 'awaiting-input';
  fs.writeFileSync(file, JSON.stringify(saved));
  await boot();
  await until(async () => (await session(id)).sessionState?.state === 'fail');
}, 60_000);
