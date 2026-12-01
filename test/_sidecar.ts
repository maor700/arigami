// A sandbox for hosts that start restricted sessions in a test: the real sidecar agent (docker/sandbox/sidecar-agent.ts),
// on a free port. `env` goes to the host; stop() ends the agent.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

export async function sidecar(roots: string[]): Promise<{ env: Record<string, string>; stop(): void }> {
  const port = await new Promise<number>((res) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); });
  });
  const agent = `127.0.0.1:${port}`;
  const child = spawn('bun', ['docker/sandbox/sidecar-agent.ts'], { cwd: path.resolve(import.meta.dir, '..'), env: { ...process.env, SANDBOX_AGENT_LISTEN: agent, SANDBOX_WORK_ROOTS: roots.join(',') }, stdio: 'ignore' });
  return { env: { ARIGAMI_SANDBOX: 'sidecar', ARIGAMI_SANDBOX_AGENT: agent, ARIGAMI_SANDBOX_WORK_ROOTS: roots.join(','), ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER: '1' }, stop: () => { child.kill('SIGTERM'); } };
}

/**
 * End what this test file's own host and agent left running, after both were told to stop: the processes whose HOME is
 * inside `dir`, the file's own temp dir, and no other. It is needed because the agent, told to stop, exits without ending
 * the engines it started (sidecar-agent.ts, the SIGTERM handler at the bottom), and a stopping host does not end its
 * short-lived CLI probes; the stubs never exit by themselves.
 */
export async function endOwn(dir: string): Promise<void> {
  if (!dir?.includes(`/arigami-testrun-${process.pid}-`)) return; // not set yet, or not under this run's own root (_preload.ts): end nothing
  const own = () => {
    try {
      return fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
        try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').some((v) => v.startsWith(`HOME=${dir}/`)); } catch { return false; }
      }).map(Number);
    } catch { return []; } // no /proc
  };
  for (let i = 0; i < 80; i++) {
    const left = own();
    if (!left.length) return;
    // a second to go by themselves, then asked, then made to
    if (i >= 10) for (const pid of left) try { process.kill(pid, i < 40 ? 'SIGTERM' : 'SIGKILL'); } catch {}
    await Bun.sleep(100);
  }
}
