#!/usr/bin/env bun
// The sandbox SIDECAR's agent (docs/SANDBOX.md § Kubernetes): runs in the pod's `sandbox` container and starts the
// engines of restricted sessions there, for the host container next to it.
//
//   bun sidecar-agent.ts            (env SANDBOX_AGENT_LISTEN=127.0.0.1:3299, SANDBOX_WORK_ROOTS=/a,/b)
//
// The host's launcher (server/lib/sandbox-sidecar-launch.ts) connects over the pod's loopback, sends ONE header line
// (JSON: argv, env, cwd) and then frames; the engine's stdin/stdout/stderr, its signals and its exit code travel over
// that one connection, so the engine driver on the host sees exactly the stream of a local child. The engine gets
// the env the host sent, a mark of this launch, and nothing of this process's own (which holds nothing anyway: the container has no
// secrets).
//
// Who may connect: the pod's loopback only. The container's processes themselves cannot (their network is limited to
// the host's API port and the egress proxy by the pod's own packet filter), so a sandboxed session cannot start
// processes through here — and from the host container only the host and its Full sessions can, which already run
// with more than this container has.
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { FRAME, encodeFrame, FrameReader } from './sidecar-frames.ts';

const [bindHost, bindPort] = (process.env.SANDBOX_AGENT_LISTEN || '127.0.0.1:3299').split(':');
/**
 * A user per session (docs/SANDBOX.md § A user per session in the sidecar): SANDBOX_SESSION_USERS=<first>-<last>. Then
 * every start request must name its user, and the engine runs as that uid through setpriv (the agent holds SETUID and
 * SETGID for that, and KILL to signal what it started). Unset: everything runs as this process, as before.
 */
export function usersRange(v: string | undefined): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(v || '');
  if (!m) return null;
  const lo = Number(m[1]), hi = Number(m[2]);
  return lo >= 10_000 && hi >= lo && hi - lo < 65_536 && hi < 2 ** 31 - 1 ? [lo, hi] : null;
}
const users = usersRange(process.env.SANDBOX_SESSION_USERS);
const SETPRIV = process.env.SANDBOX_SETPRIV || '/usr/bin/setpriv';
export interface RunAs { id: number; groups: number[] }
const roots = String(process.env.SANDBOX_WORK_ROOTS || '').split(',').map((r) => r.trim()).filter((r) => r.startsWith('/'));
const log = (m: string) => process.stderr.write(`[sandbox-agent] ${m}\n`);

/** The agent's own mark on what one launch started (a restart's engine has the same session id, and is up before this one is gone). */
const LAUNCH = 'ARIGAMI_SANDBOX_LAUNCH';
/** Launches that are up or still ending: their mark, and whose. */
const launches = new Map<string, string>();

/**
 * Every process of one session, wherever it went: the engine runs in its own process group, but a tool can start
 * something in a group of its own (`setsid`, a dev server, a browser). They all inherit the session's env, so the
 * session id in /proc/<pid>/environ finds them (same uid: readable). Never this agent itself. A one-shot next to the
 * session's engine carries a `run` mark too: each ends its own processes only. `only`: those this launch started (its own mark).
 */
export function sessionPids(sessionId: string, procDir = '/proc', self = process.pid, run = '', only = ''): number[] {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(sessionId)) return [];
  const want = Buffer.from(`ARIGAMI_SESSION_ID=${sessionId}\0`);
  const out: number[] = [];
  let entries: string[] = [];
  try { entries = fs.readdirSync(procDir); } catch { return out; }
  for (const e of entries) {
    const pid = Number(e);
    if (!Number.isInteger(pid) || pid <= 1 || pid === self) continue;
    try {
      const env = fs.readFileSync(path.join(procDir, e, 'environ'));
      const has = (w: Buffer | string) => env.indexOf(w) === 0 || env.indexOf(`\0${w}`) >= 0;
      if (has(want) && (run ? has(`ARIGAMI_SANDBOX_RUN=${run}\0`) : !has('ARIGAMI_SANDBOX_RUN=')) && (!only || has(`${LAUNCH}=${only}\0`))) out.push(pid);
    } catch { /* gone, or not ours */ }
  }
  return out;
}

/**
 * End every process of the session: SIGTERM, then SIGKILL what is left after `graceMs`. While another launch of the same session is up
 * only what `launch` started, at each look; the last one to end takes the rest (a process that dropped its launch's mark).
 */
export async function endSession(sessionId: string, graceMs = 3000, run = '', launch = '', as?: RunAs): Promise<number> {
  const key = `${sessionId}\0${run}`;
  const only = () => (launch && [...launches].some(([l, k]) => l !== launch && k === key) ? launch : '');
  // another user's processes: only that user can read their environ (no SYS_PTRACE here), so the same sweep runs as it
  if (as) return reapAs(as, sessionId, graceMs, run, only());
  return sweep(sessionId, graceMs, run, only);
}

/**
 * SIGTERM every process of the session (of this run; of this launch only, while `only` names it), SIGKILL what is left
 * after `graceMs`. `only` is asked again at each look: a launch that ends while another is up takes only its own.
 */
async function sweep(sessionId: string, graceMs: number, run: string, only: string | (() => string)): Promise<number> {
  const pids = () => sessionPids(sessionId, '/proc', process.pid, run, typeof only === 'function' ? only() : only);
  const first = pids();
  for (const pid of first) try { process.kill(pid, 'SIGTERM'); } catch {}
  if (!first.length) return 0;
  const t0 = Date.now();
  while (Date.now() - t0 < graceMs && pids().length) await new Promise((r) => setTimeout(r, 100));
  for (const pid of pids()) try { process.kill(pid, 'SIGKILL'); } catch {}
  return first.length;
}

/** Run the sweep as the session's user (this file again, `--reap`), and read back how many processes it ended. */
function reapAs(as: RunAs, sessionId: string, graceMs: number, run: string, only: string): Promise<number> {
  return new Promise((resolve) => {
    const argv = asUser({ id: as.id, groups: [as.id] }, [process.execPath, process.argv[1], '--reap', sessionId, String(graceMs), run || '-', only || '-']);
    const p = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: '/tmp', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, cwd: '/' });
    let out = '';
    p.stdout!.on('data', (b: Buffer) => { out += b.toString('utf8'); });
    p.on('error', () => resolve(0));
    p.on('close', () => resolve(Number(out.trim()) || 0));
  });
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/');

/** The user a start request names, checked against the range (null: none named). Its own group first, at most 16. */
export function userError(u: unknown, range: [number, number] | null): string | null {
  if (u === undefined || u === null) return range ? 'this sandbox runs each session as its own user, and the request names none' : null;
  if (!range) return 'this sandbox has no session users (SANDBOX_SESSION_USERS), and the request names one';
  const x = u as RunAs;
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= range[0] && (n as number) <= range[1];
  if (!x || typeof x !== 'object' || !ok(x.id)) return `user must be an id in ${range[0]}-${range[1]}`;
  if (!Array.isArray(x.groups) || !x.groups.length || x.groups[0] !== x.id || x.groups.length > 16 || !x.groups.every(ok)) return 'groups must start with the user\'s own and stay in the range';
  return null;
}

/** The argv that starts `argv` as `u`: its uid, its group, its groups, no capability to hand on. */
export function asUser(u: RunAs, argv: string[], setpriv = SETPRIV): string[] {
  return [setpriv, `--reuid=${u.id}`, `--regid=${u.id}`, `--groups=${[...new Set(u.groups)].join(',')}`, '--inh-caps=-all', '--', ...argv];
}

/** The checks this side makes on a start request, whatever the host already checked. */
export function startError(h: { argv?: unknown; env?: unknown; cwd?: unknown; user?: unknown }, workRoots: string[], range: [number, number] | null = null): string | null {
  const bad = userError(h.user, range);
  if (bad) return bad;
  if (!Array.isArray(h.argv) || !h.argv.length || !h.argv.every((a) => typeof a === 'string')) return 'argv must be a non-empty string list';
  if (!h.env || typeof h.env !== 'object' || Array.isArray(h.env)) return 'env must be an object';
  if (typeof h.cwd !== 'string' || !path.isAbsolute(h.cwd)) return 'cwd must be an absolute path';
  let real = h.cwd;
  try { real = fs.realpathSync(h.cwd); } catch { return `cwd ${h.cwd} does not exist in the sandbox`; }
  if (workRoots.length && !workRoots.some((r) => within(real, r))) return `cwd ${real} is outside the shared work roots`;
  return null;
}

const KILL_MS = 5000;
/** The engines that are up (or whose session is still being ended): each ends its own, and resolves when that is done. */
const live = new Set<() => Promise<void>>();
let stopping = false;

/**
 * The agent was told to stop (SIGTERM from tini / the container runtime, or a test tearing it down): every engine it
 * started, and what its session started, goes first. Each runs in its own process group (`detached`), so the agent
 * exiting does not take them with it; outside a PID namespace they would outlive it forever. How many there were.
 */
async function stopAll(): Promise<number> {
  stopping = true;
  const ends = [...live];
  await Promise.all(ends.map((end) => end()));
  return ends.length;
}

function serve(sock: net.Socket): void {
  const reader = new FrameReader();
  let child: ChildProcess | null = null;
  let sessionId = '';
  let run = '';
  let runAs: RunAs | undefined;
  const launch = crypto.randomBytes(8).toString('hex');
  let ended = false;
  // When the engine is gone, so is everything the session started (a container per session gets this from docker).
  const endAll = () => {
    if (ended || !sessionId) return;
    ended = true;
    leftovers = endSession(sessionId, 3000, run, launch, runAs).then((n) => { if (n) log(`session ${sessionId}: ended ${n} leftover process(es)`); }).finally(() => launches.delete(launch));
  };
  let leftovers: Promise<void> = Promise.resolve();
  let exited: Promise<void> = Promise.resolve();
  let header = Buffer.alloc(0);
  let headed = false;
  const send = (type: number, payload: Buffer | string) => { if (!sock.destroyed) sock.write(encodeFrame(type, payload)); };
  const fail = (msg: string) => { send(FRAME.ERROR, msg); sock.end(); };
  const killTree = (sig: NodeJS.Signals) => {
    if (!child?.pid) return;
    try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
  };
  sock.on('data', (d: Buffer) => {
    if (!headed) {
      // bytes, not text: the first frames may share a chunk with the header line
      header = Buffer.concat([header, d]);
      const nl = header.indexOf(10);
      if (nl < 0) { if (header.length > 4 * 1024 * 1024) fail('header too large'); return; }
      headed = true;
      const rest = header.subarray(nl + 1);
      let h: { argv: string[]; env: Record<string, string>; cwd: string; user?: RunAs };
      try { h = JSON.parse(header.toString('utf8', 0, nl)); } catch { return fail('bad header'); }
      header = Buffer.alloc(0);
      const why = stopping ? 'the sandbox is stopping' : startError(h, roots, users);
      if (why) return fail(why);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(h.env)) if (typeof v === 'string') env[k] = v;
      sessionId = env.ARIGAMI_SESSION_ID || '';
      run = env.ARIGAMI_SANDBOX_RUN || '';
      env[LAUNCH] = launch;
      if (sessionId) launches.set(launch, `${sessionId}\0${run}`);
      runAs = h.user || undefined;
      // its own process group, so a signal reaches the engine's tool processes too; as its own user when there are users
      const argv = runAs ? asUser(runAs, h.argv) : h.argv;
      child = spawn(argv[0], argv.slice(1), { cwd: h.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      child.stdout!.on('data', (b: Buffer) => send(FRAME.STDOUT, b));
      child.stderr!.on('data', (b: Buffer) => send(FRAME.STDERR, b));
      child.stdin!.on('error', () => {});
      child.on('error', (e) => fail(`cannot start ${h.argv[0]}: ${e.message}`));
      child.on('exit', (code, signal) => {
        endAll();
        send(FRAME.EXIT, JSON.stringify({ code, signal }));
        sock.end();
      });
      exited = new Promise((r) => { child!.on('exit', () => r()); child!.on('error', () => r()); });
      live.add(end);
      void exited.then(() => leftovers).then(() => live.delete(end));
      if (rest.length) reader.push(rest);
    } else reader.push(d);
    for (const f of reader.drain()) {
      if (!child) continue;
      if (f.type === FRAME.STDIN) child.stdin!.write(f.payload);
      else if (f.type === FRAME.STDIN_END) child.stdin!.end();
      else if (f.type === FRAME.SIGNAL) {
        const sig = f.payload.toString('utf8') as NodeJS.Signals;
        if (['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'].includes(sig)) {
          // SIGINT interrupts the engine only (its turn), like a terminal ^C; the others end the whole group
          if (sig === 'SIGINT') { try { child.kill('SIGINT'); } catch {} } else killTree(sig);
        }
      }
    }
  });
  // the host side went away: the session's engine must not outlive its launcher
  const gone = () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), KILL_MS).unref();
    }
    endAll();
  };
  const end = async () => {
    gone();
    await Promise.race([exited, new Promise((r) => setTimeout(r, KILL_MS + 500))]);
    await leftovers; // bounded by endSession's own wait
    killTree('SIGKILL'); // what is left of its process group
  };
  sock.on('close', gone);
  sock.on('error', () => sock.destroy());
}

if (import.meta.main && process.argv[2] === '--reap') {
  // the sweep, run as the session's own user (reapAs): argv session, grace ms, run|-, only|-
  const [, , , sid, grace, run, only] = process.argv;
  void sweep(sid, Number(grace) || 3000, run === '-' ? '' : run, only === '-' ? '' : only).then((n) => { process.stdout.write(`${n}\n`); process.exit(0); });
} else if (import.meta.main) {
  // what a session makes is its group's and nobody else's (the host is in every session group)
  if (users) process.umask(0o007);
  const srv = net.createServer(serve);
  srv.listen(Number(bindPort || 3299), bindHost || '127.0.0.1', () => log(`listening on ${bindHost}:${bindPort}; work roots ${roots.join(', ') || '(any)'}${users ? `; a user per session (${users[0]}-${users[1]})` : ''}`));
  for (const sig of ['SIGTERM', 'SIGINT'] as NodeJS.Signals[]) process.on(sig, () => {
    if (stopping) return; // on its way
    srv.close();
    void stopAll().then((n) => { if (n) log(`stopped: ended ${n} session(s)`); }).finally(() => process.exit(0));
  });
}
