// The sandbox sidecar's agent starts each session's engine in its own process group (`detached`), so the agent exiting
// does not take them with it. On SIGTERM (tini / the container runtime, or a test tearing it down) it must end every
// session it started — before this, each run of the host tests left ~50 stub engines behind (reparented to PID 1).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { sessionPids } from '../docker/sandbox/sidecar-agent.ts';
import { tmpDir } from './_tmp.js';

const REPO = path.resolve(import.meta.dir, '..');
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
const until = async (f: () => boolean, ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await Bun.sleep(100); } return f(); };

test('SIGTERM to the agent ends the sessions it started — the engine, its group and a setsid child', async () => {
  const root = tmpDir('agent-stop-');
  const port = await freePort();
  const agent = spawn('bun', [path.join(REPO, 'docker/sandbox/sidecar-agent.ts')], { env: { PATH: process.env.PATH!, SANDBOX_AGENT_LISTEN: `127.0.0.1:${port}`, SANDBOX_WORK_ROOTS: root }, stdio: 'ignore' });
  expect(await until(() => { try { const s = net.connect(port, '127.0.0.1'); s.on('error', () => {}); s.destroy(); return true; } catch { return false; } }, 5000)).toBe(true);
  await Bun.sleep(300);
  const sid = `s_stop_${Date.now()}`;
  const runDir = tmpDir('agent-stop-run-');
  const spec = path.join(runDir, 'spec.json');
  fs.writeFileSync(spec, JSON.stringify({ v: 1, sessionId: sid, agent: `127.0.0.1:${port}`, cwd: root, env: { PATH: process.env.PATH, ARIGAMI_SESSION_ID: sid },
    argv: ['sh', '-c', 'setsid sleep 61 </dev/null >/dev/null 2>&1 & sleep 62'] }), { mode: 0o600 });
  // the launcher stays connected (a live session), as the host's would
  const launcher = spawn('bun', [path.join(REPO, 'server/lib/sandbox-sidecar-launch.ts'), spec], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    expect(await until(() => sessionPids(sid).length >= 2, 5000)).toBe(true);
    agent.kill('SIGTERM');
    expect(await until(() => sessionPids(sid).length === 0, 8000)).toBe(true);
  } finally {
    // never leave this test's own processes behind, even when the assertion fails
    for (const pid of sessionPids(sid)) try { process.kill(pid, 'SIGKILL'); } catch {}
    try { launcher.kill('SIGKILL'); } catch {}
    try { agent.kill('SIGKILL'); } catch {}
  }
});
