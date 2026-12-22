// The egress proxy (docker/sandbox/egress-proxy.ts) is one process for every restricted session: no request of one ends it. And the
// rule for a name with several addresses, through the proxy itself: one private answer refuses it, and nothing is connected.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as ep from '../docker/sandbox/egress-proxy.ts';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..'), KEY = 'k'.repeat(64);
const AUTH = `Proxy-Authorization: Basic ${Buffer.from(`s1:${crypto.createHmac('sha256', KEY).update('s1').digest('base64url').slice(0, 32)}`).toString('base64')}`;
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
const kids: ChildProcess[] = [];
let up: http.Server, at = 0;
beforeAll(async () => { await new Promise<void>((r) => { up = http.createServer((_q, s) => s.end('upstream')).listen(0, '127.0.0.1', () => { at = (up.address() as net.AddressInfo).port; r(); }); }); });
afterAll(() => { for (const k of kids) k.kill('SIGTERM'); up?.close(); });

/** A proxy process: the file itself, or `script` (which gets the port). Its policy allows 127.0.0.1 and *.example. */
async function proxy(script?: string) {
  const dir = tmpDir('egress-bad-'), port = await freePort();
  fs.mkdirSync(path.join(dir, 'policies'));
  fs.writeFileSync(path.join(dir, 'key'), KEY);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ proxyPort: port, relayPort: 0, bind: '127.0.0.1', allowPrivate: ['127.0.0.1', 'ours.example'] }));
  fs.writeFileSync(path.join(dir, 'policies', 's1.json'), JSON.stringify({ allow: ['127.0.0.1', '*.example'] }));
  let file = path.join(ROOT, 'docker/sandbox/egress-proxy.ts');
  if (script) { file = path.join(dir, 'main.ts'); fs.writeFileSync(file, script.replace('PORT', String(port)).replace('PROXY', JSON.stringify(path.join(ROOT, 'docker/sandbox/egress-proxy.ts')))); }
  const k = spawn('bun', [file, dir], { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: dir }, stdio: 'ignore' });
  kids.push(k);
  for (let i = 0; i < 200; i++) { if (await new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); })) break; await Bun.sleep(50); }
  /** Its status line; '' when it only closed. */
  const send = (bytes: string | Buffer, ms = 3000) => new Promise<string>((res) => {
    const s = net.connect(port, '127.0.0.1'); let got = '';
    const t = setTimeout(() => s.destroy(), ms);
    s.on('connect', () => s.write(bytes)); s.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n\r\n')) s.destroy(); });
    s.on('error', () => {}); s.on('close', () => { clearTimeout(t); res(got.split('\r\n')[0]); });
  });
  const ordinary = () => send(`GET http://127.0.0.1:${at}/ HTTP/1.1\r\nHost: x\r\n${AUTH}\r\n\r\n`);
  return { dir, port, send, ordinary, pid: k.pid, alive: () => k.exitCode === null && k.signalCode === null };
}

test('a port that is none: 400, with and without credentials, and the next ordinary request is answered by the same process', async () => {
  const p = await proxy();
  expect(await p.ordinary()).toContain(' 200 ');
  for (const bad of ['0', '00', '65536', '99999', '99999999999', '9'.repeat(400)])
    for (const auth of [`${AUTH}\r\n`, ''])
      for (const head of [`CONNECT 127.0.0.1:${bad} HTTP/1.1`, `GET http://127.0.0.1:${bad}/ HTTP/1.1`]) {
        expect([head.slice(0, 50), !!auth, (await p.send(`${head}\r\nHost: x\r\n${auth}\r\n`)).slice(9, 12)]).toEqual([head.slice(0, 50), !!auth, '400']);
        expect([head.slice(0, 50), p.alive(), (await p.ordinary()).slice(9, 12)]).toEqual([head.slice(0, 50), true, '200']);
      }
  // the edges are ports: refused by the machine, not as a request
  expect((await p.send(`CONNECT 127.0.0.1:65535 HTTP/1.1\r\n${AUTH}\r\n\r\n`)).slice(9, 12)).not.toBe('400');
}, 60_000);

test('malformed heads, and a client that leaves at any point: the process stays, an open tunnel too', async () => {
  const p = await proxy();
  const t = net.connect(p.port, '127.0.0.1'); let got = '';
  t.on('data', (d) => (got += d)); t.on('error', () => {});
  t.write(`CONNECT 127.0.0.1:${at} HTTP/1.1\r\n${AUTH}\r\n\r\n`);
  for (let i = 0; i < 100 && !got.includes('\r\n\r\n'); i++) await Bun.sleep(20);
  const a = (head: string) => `${head}\r\n${AUTH}\r\n\r\n`;
  const heads: (string | Buffer)[] = ['\r\n\r\n', ' \r\n\r\n', 'GET\r\n\r\n', 'CONNECT\r\n\r\n', a('CONNECT :443 HTTP/1.1'), a('CONNECT []:443 HTTP/1.1'), a('CONNECT [::1:443 HTTP/1.1'), a('CONNECT [:::::]:443 HTTP/1.1'), a('CONNECT 127.0.0.1:-1 HTTP/1.1'), a('CONNECT 127.0.0.1:1e3 HTTP/1.1'),
    a('CONNECT 127.0.0.1: HTTP/1.1'), a('CONNECT %00.example:443 HTTP/1.1'), a('CONNECT \u0000.example:443 HTTP/1.1'), a(`CONNECT ${'a.'.repeat(3000)}example:443 HTTP/1.1`), a('CONNECT .example:443 HTTP/1.1'), a('CONNECT xn--ÿ.example:443 HTTP/1.1'),
    a('GET http:// HTTP/1.1'), a('GET http://[::1 HTTP/1.1'), a('GET http://%zz.example/ HTTP/1.1'), a('GET ftp://x.example/ HTTP/1.1'), a('GET /only HTTP/1.1'), a(`GET http://127.0.0.1:${at}/\u0000ÿ HTTP/9`), a(`ÿþ http://127.0.0.1:${at}/ x`), a(`GET http://127.0.0.1:${at}/ HTTP/1.1\r\nno colon\r\n: empty\r\nX: \u0000`),
    `CONNECT 127.0.0.1:${at} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('%:x').toString('base64')}\r\n\r\n`, `CONNECT 127.0.0.1:${at} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`s1:${'é'.repeat(32)}`).toString('base64')}\r\n\r\n`, `CONNECT 127.0.0.1:${at} HTTP/1.1\r\nProxy-Authorization: Basic\r\n\r\n`,
    Buffer.alloc(70_000, 65), Buffer.concat([crypto.randomBytes(500), Buffer.from('\r\n\r\n')])];
  for (const [i, h] of heads.entries()) { await p.send(h, 400); expect([i, p.alive()]).toEqual([i, true]); }
  for (const bytes of [a('CONNECT nowhere.example:443 HTTP/1.1'), a(`CONNECT 127.0.0.1:${at} HTTP/1.1`), a('CONNECT 127.0.0.1:1 HTTP/1.1'), 'CONN']) for (const ms of [0, 5]) await new Promise<void>((r) => { const s = net.connect(p.port, '127.0.0.1', () => { s.write(bytes); setTimeout(() => { s.resetAndDestroy(); r(); }, ms); }); s.on('error', () => r()); });
  await Bun.sleep(1500);
  expect([p.alive(), (await p.ordinary()).slice(9, 12), t.destroyed]).toEqual([true, '200', false]);
  got = ''; t.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  for (let i = 0; i < 100 && !got.includes('upstream'); i++) await Bun.sleep(20);
  expect(got).toContain('upstream');
  t.destroy();
}, 90_000);

test('a name with a public and a private answer is refused and nothing is connected; a lookup that throws is denied', async () => {
  const p = await proxy(`import net from 'node:net'; import fs from 'node:fs'; import path from 'node:path'; import { handleProxy } from PROXY;
    const was = net.connect, D = process.argv[2], answers = { 'mixed.example': ['1.1.1.1', '127.0.0.1'], 'mixed2.example': ['127.0.0.1', '1.1.1.1'], 'mixed6.example': ['2606:4700::1', '::1'], 'mapped.example': ['1.1.1.1', '::ffff:127.0.0.1'], 'meta.example': ['1.1.1.1', '169.254.169.254'], 'none.example': [], 'ours.example': ['127.0.0.1'] };
    net.connect = (port, addr) => { fs.appendFileSync(path.join(D, 'connects'), addr + '\\n'); return was(port, addr); };
    const lookup = async (h) => { if (!answers[h]) throw new Error('no such name'); return answers[h].map((address) => ({ address })); };
    net.createServer((s) => handleProxy(s, lookup)).listen(PORT, '127.0.0.1');`);
  const connects = () => { try { return fs.readFileSync(path.join(p.dir, 'connects'), 'utf8').trim().split('\n'); } catch { return []; } };
  for (const n of ['mixed', 'mixed2', 'mixed6', 'mapped', 'meta', 'none', 'unknown']) {
    expect([n, (await p.send(`CONNECT ${n}.example:${at} HTTP/1.1\r\n${AUTH}\r\n\r\n`)).slice(9, 12)]).toEqual([n, '403']);
    expect([n, (await p.send(`GET http://${n}.example:${at}/ HTTP/1.1\r\n${AUTH}\r\n\r\n`)).slice(9, 12)]).toEqual([n, '403']);
  }
  expect(connects()).toEqual([]);
  // the same proxy connects where it may
  expect((await p.send(`CONNECT ours.example:${at} HTTP/1.1\r\n${AUTH}\r\n\r\n`)).slice(9, 12)).toBe('200');
  expect(connects()).toEqual(['127.0.0.1']);
}, 60_000);

test('what a request may throw is an answer: an address that cannot be connected is the next one, then a reason', async () => {
  const go = (addrs: string[], port: number) => new Promise<[string | null, boolean]>((r) => { ep.connectAny(addrs, port, (s, why) => { r([s ? s.remoteAddress! : null, !!why]); s?.destroy(); }); });
  expect(await go(['127.0.0.1'], 70000)).toEqual([null, true]);
  let called = 0;
  ep.connectAny(['127.0.0.1'], 70000, () => { called++; }).stop();
  await Bun.sleep(50);
  expect(called).toBe(0);
  expect(await ep.resolveSafe('a.example', [], async () => [{ address: '1.1.1.1' }, { address: '1.1.1.1' }, { address: '2606:4700::1' }])).toEqual({ addrs: ['1.1.1.1', '2606:4700::1'] });
  expect((await ep.resolveSafe('a.example', [], async () => [{ address: '1.1.1.1' }, { address: 'not an address' }])).addrs).toBeUndefined();
});
