// The docker side of the restricted-session sandbox (docs/SANDBOX.md): two networks and one egress container per
// host instance. No imports beyond node built-ins, on purpose — the launcher (sandbox-launch.ts, a separate process)
// and the host both use it, and the launcher must not load the host's config/state modules.
//
//   <prefix>-int     --internal bridge. The session containers live here, and nothing on it routes anywhere.
//   <prefix>-out     a normal bridge (or cfg.sandbox.outsideNetwork) — the egress container's way out.
//   <prefix>-egress  the egress container, on both: on -int it answers as `arigami-egress` (the forward proxy,
//                    :3128, allowlist + deny log) and `arigami-host` (a TCP relay, :8080, to the host's sandbox
//                    listener and nowhere else).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const PROXY_PORT = 3128;
export const RELAY_PORT = 8080;
export const PROXY_ALIAS = 'arigami-egress';
export const RELAY_ALIAS = 'arigami-host';
/** In-container path of docker/sandbox (mounted read-only from the host's checkout). */
export const CODE_MOUNT = '/opt/arigami-sandbox';

export interface InfraSpec {
  docker: string;
  /** `arigami-sbx-<tag>` — every name this instance owns starts with it. */
  prefix: string;
  /** Instance tag (label value); the sweep removes only containers carrying it. */
  tag: string;
  image: string;
  internal: string;
  outside: string;
  /** true = outside is an existing network the host does not create (cfg.sandbox.outsideNetwork). */
  outsideExternal: boolean;
  subnet?: string;
  egress: string;
  /** The egress dir as the HOST sees it (config.json, key, policies/, proxy.log). */
  egressDir: string;
  /** The same dir as the docker DAEMON sees it (= egressDir unless the host runs in a container). */
  egressDirSource: string;
  /** docker/sandbox of the checkout, as the daemon sees it. */
  codeDirSource: string;
  user: string;
  dns?: string[];
}

export interface Exec { code: number; out: string; err: string }

export function docker(d: string, args: string[], timeoutMs = 60_000): Exec {
  const r = spawnSync(d, args, { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', env: process.env });
  return { code: r.status ?? (r.error ? 127 : 1), out: String(r.stdout || '').trim(), err: String(r.stderr || r.error?.message || '').trim() };
}

/** The same call without blocking the process (the host): killed at its limit, whatever its children still hold open. */
export function dockerAsync(d: string, args: string[], timeoutMs = 60_000): Promise<Exec> {
  return new Promise((resolve) => {
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0, why = '';
    const done = (code: number) => { clearTimeout(t); resolve({ code, out: Buffer.concat(out).toString('utf8').trim(), err: Buffer.concat(err).toString('utf8').trim() || why }); };
    const p = spawn(d, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const stop = (w: string) => { why ||= w; p.kill('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); done(127); };
    const t = setTimeout(() => stop(`docker ${args[0]} did not answer within ${timeoutMs / 1000} s`), timeoutMs);
    const take = (to: Buffer[]) => (b: Buffer) => { if ((size += b.length) > 1 << 24) stop(`docker ${args[0]}: too much output`); else to.push(b); };
    p.stdout.on('data', take(out));
    p.stderr.on('data', take(err));
    p.on('error', (e) => { why ||= e.message; done(127); });
    p.on('close', (code) => done(code ?? 1));
  });
}

// What follows is written once, as steps that each ask for one docker call. The launcher (a process of its own) runs them
// blocking; the host runs them async: a docker that does not answer must not stop it.
interface Call { args: string[]; timeoutMs?: number }
type Steps<T> = Generator<Call, T, Exec>;
const blocking = <T>(d: string, g: Steps<T>): T => { let n = g.next(); while (!n.done) n = g.next(docker(d, n.value.args, n.value.timeoutMs)); return n.value; };
const free = async <T>(d: string, g: Steps<T>): Promise<T> => { let n = g.next(); while (!n.done) n = g.next(await dockerAsync(d, n.value.args, n.value.timeoutMs)); return n.value; };
const call = function* (args: string[], timeoutMs?: number): Steps<Exec> { return yield { args, timeoutMs }; };

/** One try at the mkdir lock (works on every OS): concurrent launchers must not create the same network twice. */
function tryLock(dir: string): (() => void) | null {
  const lock = path.join(dir, '.infra.lock');
  const drop = () => { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} };
  try { fs.mkdirSync(lock); return drop; } catch {}
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 60_000) drop(); } catch {} // stale
  return null;
}
const LOCK_LATE = 'sandbox: timed out waiting for the infra lock';

export function withLock<T>(dir: string, fn: () => T, waitMs = 30_000): T {
  const t0 = Date.now();
  let drop: (() => void) | null;
  while (!(drop = tryLock(dir))) {
    if (Date.now() - t0 > waitMs) throw new Error(LOCK_LATE);
    Bun.sleepSync(150);
  }
  try { return fn(); } finally { drop(); }
}

export async function withLockAsync<T>(dir: string, fn: () => Promise<T>, waitMs = 30_000): Promise<T> {
  const t0 = Date.now();
  let drop: (() => void) | null;
  while (!(drop = tryLock(dir))) {
    if (Date.now() - t0 > waitMs) throw new Error(LOCK_LATE);
    await Bun.sleep(150);
  }
  try { return await fn(); } finally { drop(); }
}

const labels = (spec: InfraSpec, role: string) => ['--label', 'arigami.sandbox=1', '--label', `arigami.sandbox.instance=${spec.tag}`, '--label', `arigami.sandbox.role=${role}`];

const ours = (have: Record<string, string> | null | undefined, spec: InfraSpec, role: string): boolean =>
  have?.['arigami.sandbox'] === '1' && have['arigami.sandbox.instance'] === spec.tag && have['arigami.sandbox.role'] === role;

/** `docker <kind> inspect` as an object; null: no such thing (or docker did not answer: what follows then fails). */
function* inspect(kind: 'network' | 'container', name: string): Steps<any | null> {
  const r = yield* call([kind, 'inspect', '-f', '{{json .}}', name], 15_000);
  if (r.code !== 0) return null;
  try { return JSON.parse(r.out) ?? {}; } catch { return {}; } // it exists, and says nothing we can use: not ours
}

/**
 * The right NAME is not enough: a session on a network that is not --internal would reach the outside around the egress
 * proxy. A network of somebody else is refused, with the reason — and never removed, it is not ours to remove.
 */
function checkInternal(spec: InfraSpec, n: any): void {
  const no = (why: string) => { throw new Error(`sandbox: the docker network ${spec.internal} ${why} — restricted sessions are not started on it. Remove or rename it (the host then makes its own)`); };
  if (n.Internal !== true) no('already exists and is not internal (it has a way out around the egress proxy)');
  if (!ours(n.Labels, spec, 'net-internal')) no('already exists and is not this host\'s');
}

/**
 * The gateway of a plain `--internal` bridge is an address of the machine: a session there reaches whatever the machine
 * listens on with every address. `isolated`: the bridge gets no address. Docker has that from 27.1 on.
 */
const ISOLATED = ['4', '6'].flatMap((v) => ['--opt', `com.docker.network.bridge.gateway_mode_ipv${v}=isolated`]);
const isolated = (n: any): boolean => {
  const is = (v: string) => n?.Options?.[`com.docker.network.bridge.gateway_mode_ipv${v}`] === 'isolated';
  return is('4') && (n?.EnableIPv6 !== true || is('6'));
};
export const NOT_ISOLATED = 'this docker cannot isolate a network\'s gateway (27.1 or newer can): a restricted session reaches what this machine listens on with every address';
function* canIsolate(): Steps<boolean> {
  const v = /^(\d+)\.(\d+)/.exec((yield* call(['version', '--format', '{{.Server.Version}}'], 15_000)).out);
  return !!v && (Number(v[1]) > 27 || (Number(v[1]) === 27 && Number(v[2]) >= 1));
}

/**
 * Both networks exist (idempotent), and the internal one is ours, internal and isolated. Throws with the reason (docker's own
 * words when it cannot). Answers a warning, or ''. Ours without the isolation (made by an older host, or before docker had it) is
 * made anew when nothing but our egress is on it; with anything else on it, it is left alone and refused.
 */
function* networks(spec: InfraSpec): Steps<string> {
  const old = (why: string) => new Error(`sandbox: the docker network ${spec.internal} does not isolate its gateway (a session on it reaches what this machine listens on with every address) and cannot be made anew: ${why} — restricted sessions are not started on it`);
  let warn = '';
  let have = yield* inspect('network', spec.internal);
  if (have) checkInternal(spec, have);
  if (have && !isolated(have)) {
    if (!(yield* canIsolate())) warn = NOT_ISOLATED;
    else {
      const on = Object.values((have.Containers || {}) as Record<string, { Name?: string }>).map((c) => String(c?.Name));
      const others = on.filter((n) => n !== spec.egress);
      if (others.length) throw old(`${others.join(', ')} ${others.length > 1 ? 'are' : 'is'} on it. Stop that first`);
      if (on.length) {
        const e = yield* inspect('container', spec.egress);
        if (e && !ours(e.Config?.Labels, spec, 'egress')) throw old(`${spec.egress} is on it and is not this host's. Remove or rename that first`);
        yield* call(['rm', '-f', spec.egress]); // ensureEgress makes it anew
      }
      const r = yield* call(['network', 'rm', spec.internal]);
      if (r.code !== 0 && !/not found|no such network/i.test(r.err)) throw old(r.err);
      have = null;
    }
  }
  if (!have) {
    const opts = (yield* canIsolate()) ? ISOLATED : [];
    if (!opts.length) warn = NOT_ISOLATED;
    const r = yield* call(['network', 'create', '--driver', 'bridge', '--internal', ...opts, ...(spec.subnet ? ['--subnet', spec.subnet] : []), ...labels(spec, 'net-internal'), spec.internal]);
    if (r.code !== 0 && !/already exists/i.test(r.err)) throw new Error(`sandbox: cannot create network ${spec.internal}: ${r.err}`);
    if (r.code !== 0) { // taken meanwhile
      const n = (yield* inspect('network', spec.internal)) ?? {};
      checkInternal(spec, n);
      if (opts.length && !isolated(n)) throw old('it was made meanwhile. Start again');
    }
  }
  if (!spec.outsideExternal && (yield* call(['network', 'inspect', spec.outside], 15_000)).code !== 0) {
    const r = yield* call(['network', 'create', '--driver', 'bridge', ...labels(spec, 'net-outside'), spec.outside]);
    if (r.code !== 0 && !/already exists/i.test(r.err)) throw new Error(`sandbox: cannot create network ${spec.outside}: ${r.err}`);
  }
  return warn;
}

/** The outside network's gateway — on a Linux host, the host's own address on that bridge. */
function* gateway(spec: InfraSpec): Steps<string | null> {
  const r = yield* call(['network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Gateway}} {{end}}', spec.outside]);
  if (r.code !== 0) return null;
  return r.out.split(/\s+/).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || null;
}

/**
 * The egress container runs, is ours and sits on both networks (idempotent; ours is replaced when it died or lost one).
 * A container of somebody else under that name is refused and left alone.
 */
function* egress(spec: InfraSpec): Steps<void> {
  const c0 = yield* inspect('container', spec.egress);
  if (c0) {
    if (!ours(c0.Config?.Labels, spec, 'egress')) throw new Error(`sandbox: a container named ${spec.egress} already exists and is not this host's — restricted sessions are not started behind it. Remove or rename it (the host then makes its own)`);
    const nets = Object.entries((c0.NetworkSettings?.Networks || {}) as Record<string, { NetworkID?: string } | null>);
    // by name, or by id (cfg.sandbox.outsideNetwork may be one)
    const on = (net: string) => nets.some(([name, n]) => name === net || (/^[0-9a-f]{12,64}$/.test(net) && !!n?.NetworkID?.startsWith(net)));
    if (c0.State?.Running === true && on(spec.internal) && on(spec.outside)) return;
    yield* call(['rm', '-f', spec.egress]);
  }
  const r = yield* call([
    'run', '-d', '--name', spec.egress, '--network', spec.outside, ...labels(spec, 'egress'),
    '--user', spec.user, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--memory', '256m',
    ...(spec.dns || []).flatMap((d) => ['--dns', d]),
    '--mount', `type=bind,source=${spec.egressDirSource},target=/egress`,
    '--mount', `type=bind,source=${spec.codeDirSource},target=${CODE_MOUNT},readonly`,
    '--entrypoint', 'bun', spec.image, `${CODE_MOUNT}/egress-proxy.ts`, '/egress',
  ]);
  if (r.code !== 0) throw new Error(`sandbox: cannot start the egress container: ${r.err}`);
  const c = yield* call(['network', 'connect', '--alias', PROXY_ALIAS, '--alias', RELAY_ALIAS, spec.internal, spec.egress]);
  if (c.code !== 0 && !/already exists|already attached/i.test(c.err)) {
    yield* call(['rm', '-f', spec.egress]);
    throw new Error(`sandbox: cannot attach the egress container to ${spec.internal}: ${c.err}`);
  }
}

export const ensureNetworks = (spec: InfraSpec): string => blocking(spec.docker, networks(spec));
export const ensureEgress = (spec: InfraSpec): void => blocking(spec.docker, egress(spec));
export const ensureNetworksAsync = (spec: InfraSpec): Promise<string> => free(spec.docker, networks(spec));
export const ensureEgressAsync = (spec: InfraSpec): Promise<void> => free(spec.docker, egress(spec));
export const outsideGateway = (spec: InfraSpec): Promise<string | null> => free(spec.docker, gateway(spec));

/** Containers of THIS instance with a role (by label) — at boot, all the sessions' and exec ones are orphans. */
export async function containersOf(spec: Pick<InfraSpec, 'docker' | 'tag'>, role: string): Promise<string[]> {
  const r = await dockerAsync(spec.docker, ['ps', '-a', '-q', '--filter', `label=arigami.sandbox.instance=${spec.tag}`, '--filter', `label=arigami.sandbox.role=${role}`], 20_000);
  return r.code === 0 ? r.out.split(/\s+/).filter(Boolean) : [];
}

export async function removeContainers(d: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const r = await dockerAsync(d, ['rm', '-f', ...ids], 30_000);
  return r.code === 0 ? ids.length : 0;
}
