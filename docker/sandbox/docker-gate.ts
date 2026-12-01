// The docker gate — for a host that itself runs in a container (docs/SANDBOX.md § Host in a container).
//   bun docker-gate.ts <gate.json>
//
// The host needs docker to start its restricted sessions' containers, but the raw docker socket in its container
// would make every session on it (Full ones included) root on the machine. The gate is a unix socket that speaks the
// docker API and forwards ONLY what the sandbox needs, ONLY for this instance's objects:
//
//   - ping / version; inspect of the sandbox image;
//   - networks named <prefix>-int (must be --internal; its gateway may be isolated; it may be removed) / <prefix>-out, labelled with the instance tag; connecting one
//     of this instance's containers to its internal network;
//   - containers named <prefix>-…, labelled with the instance tag, from the sandbox image, as exactly the configured user,
//     with every capability dropped and no-new-privileges, on this instance's networks only (or on none), no privileged / host
//     namespaces / devices / published ports / volumes, and bind mounts ONLY under the configured prefixes (links resolved);
//   - attach / start / wait / kill / remove / inspect / list (label-filtered) — of this instance's containers only.
//
// Everything else (exec, build, pull, volumes, other containers, the daemon's info) is 403. What the daemon gets is what was
// checked, never the bytes that came in: the daemon's JSON decoder matches keys without case and merges duplicates, and its HTTP
// parser takes line ends this one does not. So a body is parsed, held to a list of exact keys, and sent as JSON.stringify of that
// object with its own length; the request head is written anew from a short list of headers. The gate runs OUTSIDE the
// host's container, as a user that may use docker; its config names the instance, not any session.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface GateConfig {
  /** Where the gate listens (mount its directory into the host container). */
  socket: string;
  /** The real daemon. Default /var/run/docker.sock. */
  upstream?: string;
  /** The instance tag and name prefix (server/lib/sandbox.ts instanceTag() / prefix()). */
  tag: string;
  prefix: string;
  image: string;
  /** An existing network the egress container may join as its way out (cfg.sandbox.outsideNetwork). */
  outsideNetwork?: string;
  /** The uid:gid every container runs as — the host's own (server/lib/sandbox.ts userSpec()). Default 1000:1000. Never root. */
  user?: string;
  /** Bind-mount sources must be under one of these (daemon-side paths), links resolved: the gate must be able to read them. */
  bindPrefixes: string[];
}

const API = /^\/v\d+\.\d+(?=\/)/;
const under = (p: string, dirs: string[]) => dirs.some((d) => p === d || p.startsWith(d.replace(/\/+$/, '') + '/'));

export type Verdict = { ok: true; own?: string } | { ok: false; why: string };

/** The route decision before any body is read. `own` = a container id/name whose ownership must be checked. */
export function route(method: string, rawPath: string, c: GateConfig): Verdict & { body?: 'container' | 'network' | 'connect' } {
  const u = new URL(rawPath, 'http://d');
  if (u.pathname !== rawPath.split('?')[0]) return { ok: false, why: 'a path that reads two ways' }; // `..`, `\`, an absolute URL: the daemon gets the raw one
  const p = u.pathname.replace(API, '');
  const m = method.toUpperCase();
  if ((m === 'GET' || m === 'HEAD') && (p === '/_ping' || p === '/version')) return { ok: true };
  let x: RegExpExecArray | null;
  if (m === 'GET' && (x = /^\/images\/(.+)\/json$/.exec(p))) return decodeURIComponent(x[1]) === c.image ? { ok: true } : { ok: false, why: 'only the sandbox image' };
  if (m === 'GET' && (x = /^\/networks\/([^/]+)$/.exec(p))) {
    const n = decodeURIComponent(x[1]);
    return n.startsWith(c.prefix + '-') || n === c.outsideNetwork ? { ok: true } : { ok: false, why: 'not this instance\'s network' };
  }
  if (m === 'DELETE' && (x = /^\/networks\/([^/]+)$/.exec(p))) return decodeURIComponent(x[1]) === `${c.prefix}-int` ? { ok: true } : { ok: false, why: 'only the internal network' }; // docker itself refuses while a container is on it
  if (m === 'POST' && p === '/networks/create') return { ok: true, body: 'network' };
  if (m === 'POST' && (x = /^\/networks\/([^/]+)\/connect$/.exec(p))) {
    const n = decodeURIComponent(x[1]);
    return n === `${c.prefix}-int` ? { ok: true, body: 'connect' } : { ok: false, why: 'only the internal network' };
  }
  if (m === 'GET' && p === '/containers/json') {
    const f = u.searchParams.get('filters') || '';
    return f.includes(`arigami.sandbox.instance=${c.tag}`) ? { ok: true } : { ok: false, why: 'list only with this instance\'s label filter' };
  }
  if (m === 'POST' && p === '/containers/create') {
    const name = u.searchParams.get('name') || '';
    return name.startsWith(c.prefix + '-') ? { ok: true, body: 'container' } : { ok: false, why: `container name must start with ${c.prefix}-` };
  }
  if ((x = /^\/containers\/([^/]+)(?:\/(json|attach|start|wait|kill|stop|resize))?$/.exec(p))) {
    const id = decodeURIComponent(x[1]);
    const op = x[2] || '';
    const allowed = (m === 'GET' && op === 'json') || (m === 'POST' && ['attach', 'start', 'wait', 'kill', 'stop', 'resize'].includes(op)) || (m === 'DELETE' && op === '');
    return allowed ? { ok: true, own: id } : { ok: false, why: `${m} ${op || 'container'} is not allowed` };
  }
  return { ok: false, why: `${m} ${p} is not allowed` };
}

// ---- bodies ---------------------------------------------------------------------------------------------------------

/** JSON, where an object that names a key twice (in any case: Go's decoder does not tell them apart) is an error. */
export function parseStrict(text: string): any {
  const v = JSON.parse(text); // the grammar; what follows only looks at the keys
  const open: (Set<string> | null)[] = [];
  let key = false; // the next string is a key
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') { open.push(new Set()); key = true; }
    else if (ch === '[') { open.push(null); key = false; }
    else if (ch === '}' || ch === ']') { open.pop(); key = false; }
    else if (ch === ',') key = !!open.at(-1);
    else if (ch === '"') {
      const from = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      if (!key) continue;
      key = false;
      const k = JSON.parse(text.slice(from, i + 1)) as string, fold = k.toLowerCase(), seen = open.at(-1)!;
      if (seen.has(fold)) throw new Error(`the key ${k} twice`);
      seen.add(fold);
    }
  }
  return v;
}

type Rule = (v: any, c: GateConfig) => boolean;
const isObj = (v: any): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
/** What docker's client sends for a setting nobody set. Never an object or list with anything in it. */
const empty: Rule = (v) => v == null || v === false || v === 0 || v === '' || (Array.isArray(v) ? !v.length : isObj(v) && !Object.keys(v).length);
const str: Rule = (v) => v == null || typeof v === 'string';
const bool: Rule = (v) => v == null || typeof v === 'boolean';
const count: Rule = (v) => v == null || (Number.isSafeInteger(v) && v >= 0);
const strs: Rule = (v) => v == null || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
const strMap: Rule = (v) => v == null || (isObj(v) && Object.values(v).every((x) => typeof x === 'string'));
const oneOf = (...l: unknown[]): Rule => (v) => v == null || l.includes(v);
const each = (r: Rule): Rule => (v, c) => v == null || (Array.isArray(v) && v.every((x) => r(x, c)));
const keys = (rules: Record<string, Rule>): Rule => (v, c) => isObj(v) && !offKey(v, rules, c);
const all = (names: string): Record<string, Rule> => Object.fromEntries(names.split(/\s+/).filter(Boolean).map((k) => [k, empty]));

/** The first key that is not on the list (exactly as written there), or whose value its rule refuses. */
function offKey(o: Record<string, any>, rules: Record<string, Rule>, c: GateConfig): string | null {
  for (const [k, v] of Object.entries(o)) {
    if (!Object.hasOwn(rules, k)) return `${k} is not allowed`;
    if (!rules[k](v, c)) return `${k} is not allowed as ${String(JSON.stringify(v)).slice(0, 120)}`;
  }
  return null;
}

const ENDPOINT: Record<string, Rule> = {
  ...all('Links DriverOpts GwPriority MacAddress NetworkID EndpointID Gateway IPAddress IPPrefixLen IPv6Gateway GlobalIPv6Address GlobalIPv6PrefixLen DNSNames'),
  IPAMConfig: (v, c) => empty(v, c) || keys(all('IPv4Address IPv6Address LinkLocalIPs'))(v, c), Aliases: strs,
};
const endpoint: Rule = (v, c) => v == null || keys(ENDPOINT)(v, c);
const netsOf = (c: GateConfig) => ['none', c.prefix + '-int', c.prefix + '-out', ...(c.outsideNetwork ? [c.outsideNetwork] : [])]; // `none`: the host's own git in a written tree runs in a container with no network at all

const realPrefixes = new WeakMap<GateConfig, string[]>();
/** The path with links resolved, as far as it exists; null: it cannot be read, or a link in it leads nowhere. */
function real(p: string): string | null {
  for (let at = p, rest = ''; ; rest = path.join(path.basename(at), rest), at = path.dirname(at)) {
    try { return path.join(fs.realpathSync(at), rest); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null; }
    try { fs.lstatSync(at); return null; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null; }
    if (at === '/') return null;
  }
}
/** Resolved once: what is under a prefix is the host's to change, the prefixes are the operator's. */
function prefixes(c: GateConfig): string[] {
  let l = realPrefixes.get(c);
  if (!l) realPrefixes.set(c, (l = c.bindPrefixes.map((p) => real(p)).filter((p): p is string => !!p)));
  return l;
}
export function checkSource(src: unknown, c: GateConfig): string | null {
  if (typeof src !== 'string' || !src.startsWith('/') || src.includes('\0') || src.split('/').includes('..')) return `bind ${String(src)} is not a plain path`;
  if (!under(src, c.bindPrefixes)) return `bind ${src} is outside the allowed prefixes`;
  const at = real(src);
  if (!at) return `bind ${src} cannot be resolved by the gate`;
  return under(at, prefixes(c)) ? null : `bind ${src} leads outside the allowed prefixes`;
}

// Only `bind`, read-only or not, and `tmpfs`; a bind's source is checked apart (checkSource)
const MOUNT: Record<string, Rule> = {
  Type: oneOf('bind', 'tmpfs'), Source: str, Target: str, ReadOnly: bool, Consistency: empty, VolumeOptions: empty, ImageOptions: empty, ClusterOptions: empty,
  TmpfsOptions: (v, c) => v == null || keys({ SizeBytes: count, Mode: count, Options: empty })(v, c),
  BindOptions: (v, c) => v == null || keys({ Propagation: oneOf('', 'private', 'rprivate'), NonRecursive: bool, ReadOnlyForceRecursive: bool, ...all('CreateMountpoint ReadOnlyNonRecursive') })(v, c),
};

const HOST_CONFIG: Record<string, Rule> = {
  // what the sandbox sets
  NetworkMode: (v, c) => netsOf(c).includes(v), CapDrop: strs, SecurityOpt: strs, AutoRemove: bool, Init: bool, ReadonlyRootfs: bool, ContainerIDFile: str,
  Memory: count, NanoCpus: count, PidsLimit: count, Dns: strs, Tmpfs: strMap, Mounts: each(keys(MOUNT)),
  // not set, as docker's client says it
  LogConfig: (v, c) => v == null || keys(all('Type Config'))(v, c), RestartPolicy: (v, c) => v == null || keys({ Name: oneOf('', 'no'), MaximumRetryCount: empty })(v, c),
  ConsoleSize: each(count), MemorySwappiness: oneOf(-1, 0), IpcMode: oneOf('', 'private', 'none', 'shareable'), CgroupnsMode: oneOf('', 'private'),
  MaskedPaths: (v) => v === null, ReadonlyPaths: (v) => v === null, // an empty list would unmask /proc
  ...all(`Binds PortBindings VolumeDriver VolumesFrom CapAdd DnsOptions DnsSearch ExtraHosts GroupAdd Cgroup Links OomScoreAdj PidMode Privileged
    PublishAllPorts UTSMode UsernsMode ShmSize Isolation CpuShares CgroupParent BlkioWeight BlkioWeightDevice BlkioDeviceReadBps BlkioDeviceWriteBps
    BlkioDeviceReadIOps BlkioDeviceWriteIOps CpuPeriod CpuQuota CpuRealtimePeriod CpuRealtimeRuntime CpusetCpus CpusetMems Devices DeviceCgroupRules
    DeviceRequests MemoryReservation MemorySwap OomKillDisable Ulimits CpuCount CpuPercent IOMaximumIOps IOMaximumBandwidth Runtime Sysctls StorageOpt
    Annotations KernelMemory KernelMemoryTCP KernelMemoryReservation`),
};

const CONTAINER: Record<string, Rule> = {
  Image: (v, c) => v === c.image, User: (v, c) => v === (c.user || '1000:1000'), Labels: strMap, HostConfig: isObj,
  Hostname: str, Domainname: str, AttachStdin: bool, AttachStdout: bool, AttachStderr: bool, Tty: bool, OpenStdin: bool, StdinOnce: bool,
  Env: strs, Cmd: strs, Entrypoint: strs, WorkingDir: str, StopSignal: str, StopTimeout: count,
  NetworkingConfig: (v, c) => v == null || keys({ EndpointsConfig: (e) => e == null || isObj(e) })(v, c),
  ...all('Volumes ExposedPorts OnBuild MacAddress NetworkDisabled Healthcheck ArgsEscaped Shell'),
};

/** A container create body: the sandbox's shape and nothing more. */
export function checkContainer(body: any, c: GateConfig): string | null {
  if (!isObj(body)) return 'no body';
  const off = offKey(body, CONTAINER, c);
  if (off) return off;
  for (const k of ['Image', 'User', 'HostConfig']) if (!Object.hasOwn(body, k)) return `no ${k}`;
  if (body.Labels?.['arigami.sandbox.instance'] !== c.tag) return 'missing the instance label';
  const h = body.HostConfig;
  const offHost = offKey(h, HOST_CONFIG, c);
  if (offHost) return `HostConfig: ${offHost}`;
  if (!(h.CapDrop || []).some((x: string) => /^(CAP_)?ALL$/i.test(x))) return 'must drop ALL capabilities';
  if (h.SecurityOpt?.length !== 1 || h.SecurityOpt[0] !== 'no-new-privileges') return 'SecurityOpt must be no-new-privileges alone';
  if (!Object.hasOwn(h, 'NetworkMode')) return `network must be one of ${netsOf(c).join(', ')}`;
  for (const [n, e] of Object.entries(body.NetworkingConfig?.EndpointsConfig || {})) {
    if (!netsOf(c).includes(n)) return `network ${n}`;
    if (!endpoint(e, c)) return `network ${n}: its settings`;
  }
  return checkMounts(h.Mounts, c);
}

/** Every bind of a container: where its source leads NOW (asked again when it starts: the host can change what is there). */
function checkMounts(mounts: any, c: GateConfig): string | null {
  for (const mt of mounts || []) {
    if (mt?.Type === 'tmpfs') { if (mt.Source) return 'a tmpfs with a source'; continue; }
    if (mt?.Type !== 'bind') return `mount type ${String(mt?.Type)}`;
    const why = checkSource(mt.Source, c);
    if (why) return why;
  }
  return null;
}

const NETWORK: Record<string, Rule> = {
  Name: (v, c) => v === `${c.prefix}-int` || v === `${c.prefix}-out`, Driver: oneOf('', 'bridge'), Internal: bool, Options: strMap, Labels: strMap,
  CheckDuplicate: bool, EnableIPv4: bool, EnableIPv6: bool, ConfigFrom: (v, c) => empty(v, c) || keys(all('Network'))(v, c),
  IPAM: (v, c) => v == null || keys({ Driver: oneOf('', 'default'), Options: empty, Config: each(keys({ Subnet: str, IPRange: str, Gateway: str, AuxiliaryAddresses: empty, AuxAddress: empty })) })(v, c),
  ...all('Scope Attachable Ingress ConfigOnly'),
};

export function checkNetwork(body: any, c: GateConfig): string | null {
  if (!isObj(body)) return 'no body';
  const off = offKey(body, NETWORK, c);
  if (off) return off;
  if (!Object.hasOwn(body, 'Name')) return `network name must be ${c.prefix}-int or -out`;
  const name: string = body.Name;
  if (body.Labels?.['arigami.sandbox.instance'] !== c.tag) return 'missing the instance label';
  if (name.endsWith('-int') && body.Internal !== true) return 'the internal network must be --internal';
  // the internal one isolates its gateway (sandbox-infra.ts); no other option
  if (Object.entries(body.Options || {}).some(([k, v]) => !name.endsWith('-int') || !/^com\.docker\.network\.bridge\.gateway_mode_ipv[46]$/.test(k) || v !== 'isolated')) return 'driver options';
  return null;
}

export function checkConnect(body: any, c: GateConfig): string | null {
  if (!isObj(body)) return 'no body';
  return offKey(body, { Container: (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v), EndpointConfig: endpoint }, c) || (body.Container ? null : 'no container');
}

// ---- the proxy ------------------------------------------------------------------------------------------------------

interface Head { method: string; path: string; headers: [string, string][]; rest: Buffer; bad?: string }
function parseHead(buf: Buffer): Head | null {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
  const x = /^([A-Z]+) (\/[\x21-\x7e]*) HTTP\/1\.1$/.exec(lines[0]);
  const headers: [string, string][] = [];
  let bad = x ? undefined : 'unreadable request line';
  for (const l of lines.slice(1)) {
    const h = /^([A-Za-z0-9-]+):[ \t]*([\x20-\x7e\t]*)$/.exec(l); // no folded line, no bare \r or \n
    if (!h) { bad ||= 'unreadable header'; continue; }
    if (headers.some(([k]) => k === h[1].toLowerCase())) bad ||= `the header ${h[1]} twice`;
    headers.push([h[1].toLowerCase(), h[2].trim()]);
  }
  return { method: x?.[1] || '', path: x?.[2] || '', headers, rest: buf.subarray(end + 4), ...(bad ? { bad } : {}) };
}

function unchunk(b: Buffer): Buffer {
  const out: Buffer[] = [];
  for (let at = 0; ; ) {
    const e = b.indexOf('\r\n', at), n = e < 0 ? NaN : parseInt(b.subarray(at, e).toString('latin1'), 16);
    if (!(n > 0)) return Buffer.concat(out);
    out.push(b.subarray(e + 2, e + 2 + n));
    at = e + 2 + n + 2;
  }
}

/** What the daemon answers: its status (0: none) and, with a 200 that reads as JSON, the object. */
function upstreamJson(sock: string, path: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve) => {
    const s = net.connect(sock);
    const got: Buffer[] = [];
    s.setTimeout(30_000, () => { s.destroy(); resolve({ status: 0, json: null }); });
    s.on('connect', () => s.write(`GET ${path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n`));
    s.on('data', (d) => got.push(d));
    s.on('error', () => resolve({ status: 0, json: null }));
    s.on('end', () => {
      const data = Buffer.concat(got), i = data.indexOf('\r\n\r\n'), head = data.subarray(0, Math.max(0, i)).toString('latin1');
      const status = i < 0 ? 0 : Number(/^HTTP\/1\.\d (\d+)/.exec(head)?.[1]) || 0;
      const body = data.subarray(i + 4);
      let json: any = null;
      if (status === 200) try { json = JSON.parse((/transfer-encoding:\s*chunked/i.test(head) ? unchunk(body) : body).toString('utf8')); } catch {}
      resolve({ status, json });
    });
  });
}

function refuse(sock: net.Socket, why: string): void {
  const body = JSON.stringify({ message: `arigami docker gate: ${why}` });
  try { sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`); } catch {}
  process.stderr.write(`[docker-gate] refused: ${why}\n`);
}

export function serve(c: GateConfig): net.Server {
  const up = c.upstream || '/var/run/docker.sock';
  if (!/^[1-9]\d*:[1-9]\d*$/.test(c.user || '1000:1000')) throw new Error(`docker gate: user must be <uid>:<gid>, neither of them 0 (got ${c.user})`);
  prefixes(c);
  try { fs.rmSync(c.socket, { force: true }); } catch {}
  // Half-open on both legs: the docker CLI closes its write side of an attach stream as soon as it has no stdin to
  // send, and the container's output must still flow back on the other side.
  const srv = net.createServer({ allowHalfOpen: true }, (client) => {
    let buf = Buffer.alloc(0);
    const onData = async (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const h = parseHead(buf);
      if (!h) { if (buf.length > 64 * 1024) refuse(client, 'header too large'); return; }
      if (h.bad) { client.off('data', onData); return refuse(client, h.bad); }
      const get = (n: string) => h.headers.find(([k]) => k === n)?.[1];
      if (get('transfer-encoding') !== undefined) { client.off('data', onData); return refuse(client, 'chunked request bodies are not supported'); }
      const said = get('content-length') ?? '0';
      if (!/^\d{1,8}$/.test(said)) { client.off('data', onData); return refuse(client, 'content-length'); }
      const len = Number(said);
      if (h.rest.length < len) return; // wait for the whole body
      client.off('data', onData);
      client.pause();
      const v = route(h.method, h.path, c);
      // a hijacked stream (attach) alone carries client bytes after the request
      const upgrade = get('upgrade') !== undefined;
      if (process.env.ARIGAMI_GATE_DEBUG) process.stderr.write(`[docker-gate] ${h.method} ${h.path} ${v.ok ? 'ok' : 'refused'}${upgrade ? ' (upgrade)' : ''}\n`);
      if (!v.ok) return refuse(client, v.why);
      if (upgrade && !/^\/containers\/[^/]+\/attach$/.test(h.path.split('?')[0].replace(API, ''))) return refuse(client, 'only attach may upgrade');
      if (h.rest.length > len) return refuse(client, 'pipelined requests are not supported');
      if (len && !v.body) return refuse(client, 'a body where there is none');
      let body = '';
      if (v.body) {
        let j: any = null;
        try { j = parseStrict(h.rest.subarray(0, len).toString('utf8') || 'null'); } catch (e) { return refuse(client, `unreadable body: ${(e as Error).message.slice(0, 100)}`); }
        const why = v.body === 'container' ? checkContainer(j, c) : v.body === 'network' ? checkNetwork(j, c) : checkConnect(j, c);
        if (why) return refuse(client, why);
        if (v.body === 'connect') {
          const info = (await upstreamJson(up, `/containers/${encodeURIComponent(j.Container)}/json`)).json;
          if (info?.Config?.Labels?.['arigami.sandbox.instance'] !== c.tag) return refuse(client, 'not this instance\'s container');
        }
        body = JSON.stringify(j);
      }
      if (v.own) {
        const r = await upstreamJson(up, `/containers/${encodeURIComponent(v.own)}/json`);
        // (404 = no such container: the daemon answers that itself; any other failure is not an answer)
        if (r.status !== 404) {
          if (r.json?.Config?.Labels?.['arigami.sandbox.instance'] !== c.tag) return refuse(client, 'not this instance\'s container');
          const moved = /\/start$/.test(h.path.split('?')[0]) ? checkMounts(r.json?.HostConfig?.Mounts, c) : null;
          if (moved) return refuse(client, moved);
        }
      }
      const head = [`${h.method} ${h.path} HTTP/1.1`, 'Host: docker', `User-Agent: ${get('user-agent') || 'arigami-docker-gate'}`,
        ...(v.body ? ['Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`] : h.method === 'POST' ? ['Content-Length: 0'] : []),
        ...(upgrade ? ['Connection: Upgrade', 'Upgrade: tcp'] : ['Connection: close'])].join('\r\n') + '\r\n\r\n';
      const u = net.connect({ path: up, allowHalfOpen: true });
      const end = () => { client.destroy(); u.destroy(); };
      u.on('error', end);
      client.on('error', end);
      u.on('connect', () => {
        u.write(head + body);
        if (!upgrade) {
          u.pipe(client);
          // anything more on a plain request would be a second, unchecked one: the connection ends instead
          client.on('data', () => end());
          client.resume();
          return;
        }
        // …and only once the daemon has switched: until then, or with any other answer, more bytes would be a request
        let first = Buffer.alloc(0);
        const onFirst = (d: Buffer) => {
          first = Buffer.concat([first, d]);
          if (first.indexOf('\r\n\r\n') < 0) { if (first.length > 64 * 1024) end(); return; }
          u.off('data', onFirst);
          client.write(first);
          u.pipe(client);
          if (/^HTTP\/1\.1 101 /.test(first.subarray(0, 16).toString('latin1'))) client.pipe(u);
          else { client.on('data', () => end()); client.resume(); }
        };
        u.on('data', onFirst);
        u.on('end', () => { if (first.indexOf('\r\n\r\n') < 0) end(); });
      });
    };
    client.on('data', onData);
    client.on('error', () => client.destroy());
  });
  srv.listen(c.socket, () => {
    try { fs.chmodSync(c.socket, 0o660); } catch {}
    process.stderr.write(`[docker-gate] ${c.socket} → ${up} (instance ${c.tag}, prefix ${c.prefix})\n`);
  });
  return srv;
}

if (import.meta.main) {
  const f = process.argv[2];
  if (!f) { process.stderr.write('usage: bun docker-gate.ts <gate.json>\n'); process.exit(2); }
  serve(JSON.parse(fs.readFileSync(f, 'utf8')) as GateConfig);
}
