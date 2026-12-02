// Start a test host on a free port, and know it is THIS host that listens there. A port found free a moment ago (listen on 0, close) may be
// taken by any process on the machine before the host binds it: the host then refuses to start (exit 2, "already in use") and whatever
// holds the port answers in its place. So: wait for the host's own "arigami up on" line; on "already in use", a new port, again.
import net from 'node:net';
import type { ChildProcess } from 'node:child_process';

export const freePort = (): Promise<number> =>
  new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

/** `start(port)` spawns the host with stdout piped. Its stdout and stderr are drained here. Throws with the host's last words. */
export async function startHost(start: (port: number) => ChildProcess, { tries = 3, ms = 30_000, ports = freePort } = {}): Promise<{ host: ChildProcess; port: number }> {
  let last = '';
  for (let i = 0; i < tries; i++) {
    const port = await ports(), host = start(port);
    let said = '';
    const take = (d: Buffer) => { said = (said + d).slice(-4000); };
    host.stdout?.on('data', take);
    host.stderr?.on('data', take);
    const r = await new Promise<'up' | 'taken' | 'gone' | 'late'>((done) => {
      const t = setTimeout(() => done('late'), ms);
      const look = () => { if (/arigami up on http/.test(said)) { clearTimeout(t); done('up'); } };
      host.stdout?.on('data', look);
      host.once('exit', () => { clearTimeout(t); done(/already in use/.test(said) ? 'taken' : 'gone'); });
    });
    if (r === 'up') return { host, port };
    last = `${r}: ${said.slice(-600)}`;
    if (r !== 'taken') { host.kill('SIGKILL'); break; }
  }
  throw new Error(`the test host did not come up (${last})`);
}

/** Ends it, and does not wait for an exit that already happened. */
export async function stopHost(host: ChildProcess, ms = 25_000): Promise<void> {
  if (host.exitCode !== null || host.signalCode !== null) return;
  const gone = new Promise((res) => host.once('exit', res));
  host.kill('SIGTERM');
  await Promise.race([gone, Bun.sleep(ms).then(() => host.kill('SIGKILL'))]);
}
