// Runs an owner's policy script for one call: (call, session, lookup) => ({ allow, reason }). Anything but a clean
// `allow: true` — an error, a timeout, too many at once — blocks. The isolation is policy-script-run.ts.
import path from 'node:path';
import type { Verdict } from '../agent-policy.js';

const WALL_MS = 3000;
const MAX_RUNNING = 4;
const MAX_WAITING = 32; // more calls at once than this, or a wait longer than WAIT_MS, block
const WAIT_MS = 5000;
const MAX_LOOKUPS = 5;
let running = 0;
const waiting: (() => void)[] = [];

/** A slot, after a short wait for one if need be; false = none came. */
async function slot(): Promise<boolean> {
  if (running < MAX_RUNNING) return ++running > 0;
  if (waiting.length >= MAX_WAITING) return false;
  return new Promise((done) => {
    const mine = () => { clearTimeout(t); done(true); }; // the slot is handed over: `running` stays as it is
    const t = setTimeout(() => { waiting.splice(waiting.indexOf(mine), 1); done(false); }, WAIT_MS);
    waiting.push(mine);
  });
}
const release = () => { const next = waiting.shift(); if (next) next(); else running--; };

export async function runScript(code: string, call: unknown, session: unknown, lookup: (tool: string, args: any) => Promise<unknown>): Promise<Verdict> {
  const no = (why: string): Verdict => ({ allow: false, reason: `script: ${why}` });
  if (!(await slot())) return no('too many checks at once — try again');
  let child: ReturnType<typeof Bun.spawn> | null = null;
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn([process.execPath, '--no-install', path.join(import.meta.dir, 'policy-script-run.ts')], { cwd: path.parse(import.meta.dir).root, env: {}, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
    child = p;
    const timeout = new Promise<Verdict>((r) => { late = setTimeout(() => r(no('timed out')), WALL_MS); });
    const send = (o: unknown) => { p.stdin.write(JSON.stringify(o) + '\n'); p.stdin.flush(); };
    const verdict = (async (): Promise<Verdict> => {
      send({ code, call, session });
      let buf = '', lookups = 0;
      const dec = new TextDecoder();
      for await (const chunk of p.stdout as any) {
        buf += dec.decode(chunk, { stream: true });
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const m = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (m.verdict) return m.verdict.allow === true ? { allow: true } : no(m.verdict.reason || 'not allowed');
          if (!m.lookup) return no(String(m.error || 'failed'));
          if (++lookups > MAX_LOOKUPS) return no('too many lookups');
          send(await lookup(String(m.lookup.tool), m.lookup.args ?? {}).then((value) => ({ value }), (e) => ({ error: String(e?.message || e) })));
        }
      }
      return no('failed');
    })();
    verdict.catch(() => {});
    return await Promise.race([verdict, timeout]);
  } catch (e) {
    return no((e as Error).message);
  } finally {
    clearTimeout(late);
    child?.kill('SIGKILL');
    release();
  }
}
