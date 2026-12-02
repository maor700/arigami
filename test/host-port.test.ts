// The test helper that starts a host: a port that is taken by the time the host binds it (here: on purpose) is noticed — the host's own
// word decides, not a connection to whatever holds the port — and the host starts on another one.
import { test, expect } from 'bun:test';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freePort, startHost, stopHost } from './_host-port.ts';
import { tmpDir } from './_tmp.js';

test('a taken port: the host says so, a new one is taken, and the answer comes from THIS host', async () => {
  const other = net.createServer((c) => c.destroy()).listen(0, '127.0.0.1');
  await new Promise((r) => other.once('listening', r));
  const taken = (other.address() as net.AddressInfo).port, tried: number[] = [];
  const dir = tmpDir('hp-'), home = tmpDir('hp-h-');
  const ports = async () => (tried.length ? freePort() : taken);
  const { host, port } = await startHost((p) => { tried.push(p); return spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: path.resolve(import.meta.dir, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(p), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } }); }, { ports });
  try {
    expect([tried.length, tried[0], port !== taken]).toEqual([2, taken, true]);
    expect((await fetch(`http://127.0.0.1:${port}/__health`)).ok).toBe(true);
  } finally {
    await stopHost(host);
    other.close();
  }
  expect([host.exitCode !== null || host.signalCode !== null]).toEqual([true]);
}, 60_000);
