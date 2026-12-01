// The sandbox sidecar's agent, told to stop: the engines it started, and what they started, are gone before it is.
// (In a pod the container's end takes them anyway; an agent stopped alone has nothing else to end them.)
import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpDir } from './_tmp.js';
import { endOwn } from './_sidecar.ts';

const dir = tmpDir('arigami-agent-stop-');
afterAll(() => endOwn(dir), 30_000);
const alive = (pid: number) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
async function until<T>(fn: () => T | false | null | undefined, ms = 15_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(40)) { const v = fn(); if (v) return v; }
  throw new Error('condition not met in time');
}
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

/** An agent, and engines (shell scripts that write their pid, and a tool's, to files) started through it. */
async function agent(engines: { script: string; session?: string; files: string[] }[]) {
  const port = await freePort();
  const child = spawn('bun', ['docker/sandbox/sidecar-agent.ts'], { cwd: path.resolve(import.meta.dir, '..'), env: { PATH: process.env.PATH!, HOME: path.join(dir, 'home'), SANDBOX_AGENT_LISTEN: `127.0.0.1:${port}`, SANDBOX_WORK_ROOTS: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
  let up = '';
  child.stderr!.on('data', (d) => (up += d));
  await until(() => up.includes('listening'));
  const socks = engines.map((e) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.write(JSON.stringify({ argv: ['/bin/sh', '-c', e.script], cwd: dir, env: { PATH: process.env.PATH, HOME: path.join(dir, 'home'), ...(e.session ? { ARIGAMI_SESSION_ID: e.session } : {}) } }) + '\n');
    return s;
  });
  const pids: number[] = [];
  for (const f of engines.flatMap((e) => e.files)) pids.push(Number(await until(() => fs.existsSync(path.join(dir, f)) && /^\d+\n$/.test(fs.readFileSync(path.join(dir, f), 'utf8')) && fs.readFileSync(path.join(dir, f), 'utf8'))));
  const stop = async (sig: NodeJS.Signals) => {
    const t0 = Date.now();
    const gone = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    child.kill(sig);
    return { code: await gone, ms: Date.now() - t0 };
  };
  return { pids, stop, close: () => socks.forEach((s) => s.destroy()) };
}
const pidTo = (f: string) => `echo $$ > ${f}`;

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  test(`${sig}: two engines and a tool in a group of its own are gone when the agent is`, async () => {
    const f = (n: string) => `${sig}-${n}`;
    const a = await agent([
      { session: `stop-a-${sig}`, files: [f('a'), f('tool')], script: `setsid sh -c '${pidTo(f('tool'))}; exec sleep 600' & ${pidTo(f('a'))}; while :; do sleep 1; done` },
      { session: `stop-b-${sig}`, files: [f('b')], script: `${pidTo(f('b'))}; exec sleep 600` },
    ]);
    expect(a.pids.map(alive)).toEqual([true, true, true]);
    const r = await a.stop(sig);
    expect([r.code, a.pids.map(alive)]).toEqual([0, [false, false, false]]);
    a.close();
  }, 30_000);
}

test('an engine that ignores SIGTERM is killed after a bounded wait, with or without a session id', async () => {
  const script = (f: string) => `trap '' TERM; ${pidTo(f)}; while :; do sleep 1; done`;
  const a = await agent([{ session: 'stop-deaf', files: ['deaf'], script: script('deaf') }, { files: ['nameless'], script: script('nameless') }]);
  expect(a.pids.map(alive)).toEqual([true, true]);
  const r = await a.stop('SIGTERM');
  expect([r.code, a.pids.map(alive), r.ms < 12_000]).toEqual([0, [false, false], true]);
  a.close();
}, 30_000);

test('with nothing running it stops at once', async () => {
  const a = await agent([]);
  const r = await a.stop('SIGTERM');
  expect([r.code, r.ms < 2000]).toEqual([0, true]);
}, 20_000);
