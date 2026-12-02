// What the owner changes in a profile's network reaches a running session at once: the host rewrites what the egress proxy
// reads for it, and the proxy ends the connections that are no longer allowed. (It was written at launch only.)
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { restrictedHost, until } from './_restricted-host.ts';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
let h: Awaited<ReturnType<typeof restrictedHost>>;
beforeAll(async () => { h = await restrictedHost(); }, 60_000);
afterAll(() => h?.stop(), 30_000);

const P = (egress: string[], more = {}) => ({ tools: ['git', 'task_session'], maySpawn: true, connections: {}, egress, ...more });
const allow = (id: string): string[] => JSON.parse(fs.readFileSync(path.join(h.dir, 'sandbox', 'egress', 'policies', `${id}.json`), 'utf8')).allow;

test('a library edit, a session\'s own change, another profile and a parent\'s: each is on disk with the answer, no restart', async () => {
  await h.store({ p: P(['one.example', 'two.example']), q: P([]) });
  const a = await h.session('p'), b = await h.session('p');
  const kid = (await h.call(a.token, 'POST', '/sessions', { title: 'kid', profile: 'p', cwd: a.cwd })).json.id as string;
  await h.call(h.admin, 'POST', `/sessions/${kid}/message`, { text: 'x' });
  await until(() => fs.existsSync(path.join(h.dir, 'sandbox', 'egress', 'policies', `${kid}.json`)));
  const pids = [a, b].map((s) => JSON.parse(fs.readFileSync(path.join(h.ws, `${s.id}.json`), 'utf8')).pid);
  expect([allow(a.id).includes('one.example'), allow(kid).includes('one.example')]).toEqual([true, true]);
  // the library: both, and the child
  await h.store({ p: P(['two.example', 'new.example']), q: P([]) });
  for (const id of [a.id, b.id, kid]) expect([id, allow(id).filter((x) => x.endsWith('.example')).sort()]).toEqual([id, ['new.example', 'two.example']]);
  // one session's own: it and its child, not the other
  await h.call(h.admin, 'PUT', '/session-profiles/session', { session: a.id, spec: P(['two.example']) });
  expect([a.id, kid, b.id].map((id) => allow(id).includes('new.example'))).toEqual([false, false, true]);
  // another profile
  await h.call(h.admin, 'POST', '/session-profiles/apply', { session: b.id, profile: 'q' });
  expect(allow(b.id).some((x) => x.endsWith('.example'))).toBe(false);
  expect(allow(b.id)).toContain('api.anthropic.com'); // its engine still works
  // nothing restarted, and a network change asks for no restart
  expect([a, b].map((s) => JSON.parse(fs.readFileSync(path.join(h.ws, `${s.id}.json`), 'utf8')).pid)).toEqual(pids);
  await h.store({ p: P(['two.example', 'later.example']), q: P(['later.example']) });
  expect((await h.call(h.admin, 'GET', '/session-profiles')).json.waiting.map((w: any) => w.id)).not.toContain(b.id);
  expect(allow(b.id)).toContain('later.example');
}, 60_000);

// ── the proxy itself ─────────────────────────────────────────────────────────────────────────────────────────────
const kids: ChildProcess[] = [];
afterAll(() => { for (const k of kids) k.kill('SIGTERM'); });
const listen = (f: (s: net.Socket) => void) => new Promise<{ port: number; close(): void }>((res) => { const s = net.createServer(f).listen(0, '127.0.0.1', () => res({ port: (s.address() as net.AddressInfo).port, close: () => s.close() })); });

test('the proxy: an edit counts for the next request, and an open tunnel it no longer allows is ended; another stays', async () => {
  const dir = tmpDir('egress-live-'), key = 'k'.repeat(64);
  fs.mkdirSync(path.join(dir, 'policies'));
  const free = await listen(() => {}); const port = free.port; free.close();
  fs.writeFileSync(path.join(dir, 'key'), key);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ proxyPort: port, relayPort: 0, bind: '127.0.0.1', allowPrivate: ['127.0.0.1', 'localhost'] }));
  const put = (allow: string[]) => { const f = path.join(dir, 'policies', 's1.json'); fs.writeFileSync(`${f}.tmp`, JSON.stringify({ allow })); fs.renameSync(`${f}.tmp`, f); };
  put(['127.0.0.1', 'localhost']);
  kids.push(spawn('bun', ['docker/sandbox/egress-proxy.ts', dir], { cwd: ROOT, env: { PATH: process.env.PATH!, HOME: dir }, stdio: 'ignore' }));
  const up = await listen((s) => { s.on('error', () => {}); s.pipe(s); });
  const auth = 'Basic ' + Buffer.from(`s1:${crypto.createHmac('sha256', key).update('s1').digest('base64url').slice(0, 32)}`).toString('base64');
  const tunnel = async (host: string) => {
    const s = net.connect(port, '127.0.0.1'); let got = '', closed = false;
    s.on('data', (d) => (got += d)); s.on('error', () => {}); s.on('close', () => (closed = true));
    s.write(`CONNECT ${host}:${up.port} HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    await until(() => got.includes('\r\n\r\n') || closed);
    return { ok: () => got.startsWith('HTTP/1.1 200'), status: () => got.split('\r\n')[0], closed: () => closed, echo: async (x: string) => { got = ''; s.write(x); await until(() => got.includes(x)); return true; }, end: () => s.destroy() };
  };
  await until(() => new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); }));
  const a = await tunnel('127.0.0.1'), b = await tunnel('localhost');
  expect([a.ok(), b.ok(), await a.echo('ping')]).toEqual([true, true, true]);
  put(['localhost']);
  expect((await tunnel('127.0.0.1')).status()).toContain('403');
  await until(() => a.closed(), 5000);
  expect([b.closed(), await b.echo('still')]).toEqual([false, true]);
  put(['127.0.0.1', 'localhost']);
  expect((await tunnel('127.0.0.1')).ok()).toBe(true);
  expect(fs.readFileSync(path.join(dir, 'proxy.log'), 'utf8')).toContain('taken off the allowlist');
  b.end(); up.close();
}, 40_000);

// What a resolver answers first is not what the test's machine decides: `localhost` is ::1 first on some (the test above then needs this).
test('a name with several addresses: the first that answers is used; none that was not given; the client leaving ends the tries', async () => {
  const { connectAny } = await import('../docker/sandbox/egress-proxy.ts');
  const up = await listen((s) => { s.on('error', () => {}); s.pipe(s); }), dead = await listen(() => {}); dead.close();
  const go = (addrs: string[], port: number, wait = 4000, last = 15_000) => new Promise<[string | null, string]>((r) => { connectAny(addrs, port, (s, why) => { r([s ? s.remoteAddress! : null, why]); s?.destroy(); }, wait, last); });
  expect((await go(['127.0.0.1'], up.port))[0]).toBe('127.0.0.1');
  expect((await go(['::1', '127.0.0.1'], up.port))[0]).toBe('127.0.0.1'); // nothing listens on ::1
  expect((await go(['127.0.0.1', '::1'], up.port))[0]).toBe('127.0.0.1');
  const none = await go(['::1', '127.0.0.1'], dead.port);
  expect([none[0], none[1].length > 0]).toEqual([null, true]);
  let called = 0;
  const c = connectAny(['127.0.0.1'], up.port, () => { called++; });
  c.stop();
  await Bun.sleep(300);
  expect(called).toBe(0);
  up.close();
}, 30_000);
