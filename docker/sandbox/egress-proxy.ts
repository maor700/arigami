// The sandbox egress proxy (docs/SANDBOX.md) — the ONLY way out of the internal network the session containers sit on.
//   bun egress-proxy.ts <dir>      (dir: config.json, key, policies/<session>.json, proxy.log)
//
// :3128  forward proxy. CONNECT host:port (HTTPS, any TLS protocol — never intercepted) and absolute-form plain HTTP.
//        The caller proves which session it is with Proxy-Authorization (user = session id, password = HMAC(key, id),
//        handed to that session's container only). Its allowlist is policies/<id>.json (the model API + whatever its
//        profile's `egress` names). A destination that resolves to a private / loopback / link-local address is refused
//        whatever the name (no metadata server, no LAN, no host ports). Every decision is one JSON line in proxy.log;
//        refusals carry "decision":"DENIED".
// :8080  host relay: a plain TCP pipe to config.hostTarget (the host's sandbox listener, which itself takes only a
//        sandboxed session's own token). Nothing else is reachable through it.
import fs from 'node:fs';
import net from 'node:net';
import dns from 'node:dns/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = process.argv[2] || '/egress';
const LOG = path.join(DIR, 'proxy.log');
const MAX_LOG = 20 * 1024 * 1024;

interface Config { hostTarget?: string; proxyPort?: number; relayPort?: number; bind?: string; allowPrivate?: string[] }
const cache = new Map<string, { mtime: string; v: unknown }>();
function readJson<T>(f: string): T | null {
  try {
    const st = fs.statSync(f);
    const m = `${st.mtimeMs}:${st.ino}`; // a rewrite is a new file: never an older answer, even within one tick of the clock
    const c = cache.get(f);
    if (c && c.mtime === m) return c.v as T;
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    cache.set(f, { mtime: m, v });
    return v as T;
  } catch {
    return null;
  }
}
const config = (): Config => readJson<Config>(path.join(DIR, 'config.json')) || {};
let key = '';
const keyOf = () => (key ||= fs.readFileSync(path.join(DIR, 'key'), 'utf8').trim());

function log(entry: Record<string, unknown>): void {
  try {
    if (fs.statSync(LOG).size > MAX_LOG) fs.renameSync(LOG, LOG + '.1');
  } catch {}
  try {
    fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
}

export function hostAllowed(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

interface Policy { allow?: string[]; web?: string[]; internet?: boolean }
/**
 * By name: a listed host on any port, a `web` one on 80 and 443; `internet`: any host there. What it resolves to is checked
 * after this, whichever rule let the name through: never a private address.
 */
export function policyAllows(host: string, port: number, p: Policy | null): boolean {
  if (hostAllowed(host, Array.isArray(p?.allow) ? p!.allow! : [])) return true;
  return (port === 80 || port === 443) && (p?.internet === true || hostAllowed(host, Array.isArray(p?.web) ? p!.web! : []));
}

/** An address as its bytes (4 or 16), whatever its spelling; null: not an address. */
function addressBytes(a: string): number[] | null {
  if (net.isIPv4(a)) return a.split('.').map(Number);
  const v = a.split('%')[0].toLowerCase();
  if (!net.isIPv6(v)) return null;
  const words = (part: string): number[] => (part ? part.split(':') : []).flatMap((w) => (w.includes('.') ? (([p, q, r, t]) => [p * 256 + q, r * 256 + t])(w.split('.').map(Number)) : [parseInt(w, 16)]));
  const [head, tail] = v.split('::');
  const h = words(head), t = tail === undefined ? [] : words(tail);
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill(0), ...t];
  return all.length === 8 && all.every((w) => w >= 0 && w <= 0xffff) ? all.flatMap((w) => [w >> 8, w & 255]) : null;
}
const V4_PRIVATE = (x: number, y: number, z: number): boolean => x === 0 || x === 10 || x === 127 || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) ||
  (x === 100 && y >= 64 && y <= 127) || x >= 224 ||
  (x === 198 && (y === 18 || y === 19)) || (x === 192 && y === 0 && (z === 0 || z === 2)) || (x === 198 && y === 51 && z === 100) || (x === 203 && y === 0 && z === 113) || (x === 192 && y === 88 && z === 99);

/**
 * Private, loopback, link-local (metadata), CGNAT, multicast, unspecified, test and special ranges — v4 and v6, and a v4
 * address inside a v6 one (mapped, NAT64, 6to4) by what it embeds. What cannot be read as an address counts as private.
 */
export function isPrivateAddress(a: string): boolean {
  const b = addressBytes(a);
  if (!b) return true;
  if (b.length === 4) return V4_PRIVATE(b[0], b[1], b[2]);
  const starts = (...p: number[]): boolean => p.every((x, i) => b[i] === x);
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  const v4 = (at: number): boolean => V4_PRIVATE(b[at], b[at + 1], b[at + 2]);
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return v4(12); // ::ffff:a.b.c.d
  if (starts(0, 0x64, 0xff, 0x9b) && zero(4, 12)) return v4(12); // NAT64
  if (starts(0x20, 0x02)) return v4(2); // 6to4
  return zero(0, 12) || // ::, ::1, v4-compatible
    starts(0, 0x64, 0xff, 0x9b, 0, 1) || starts(0x20, 0x01, 0, 0) || starts(0x20, 0x01, 0x0d, 0xb8) || (starts(1, 0) && zero(2, 8)) || // local NAT64, Teredo, documentation, discard
    (b[0] & 0xfe) === 0xfc || (b[0] === 0xfe && (b[1] & 0x80) === 0x80) || b[0] === 0xff; // unique-local, link- and site-local, multicast
}

/** The session a request speaks for, or null (no / wrong credentials). */
export function sessionOf(header: string | undefined, k: string): string | null {
  const m = /^Basic\s+(.+)$/i.exec(String(header || '').trim());
  if (!m) return null;
  const raw = Buffer.from(m[1], 'base64').toString('utf8');
  const i = raw.indexOf(':');
  if (i <= 0) return null;
  const sid = decodeURIComponent(raw.slice(0, i));
  const pass = raw.slice(i + 1);
  const want = crypto.createHmac('sha256', k).update(sid).digest('base64url').slice(0, 32);
  if (pass.length !== want.length || !crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(want))) return null;
  return /^[A-Za-z0-9_-]{1,80}$/.test(sid) ? sid : null;
}

function deny(sock: net.Socket, status: string, why: string): void {
  try {
    sock.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nX-Arigami-Egress: denied\r\nProxy-Authenticate: Basic realm="arigami-egress"\r\nConnection: close\r\n\r\negress denied by the Arigami sandbox: ${why}\n`);
  } catch {}
}

interface Head { method: string; target: string; version: string; headers: [string, string][]; rest: Buffer }
function parseHead(buf: Buffer): Head | null {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const text = buf.subarray(0, end).toString('latin1');
  const [line, ...hs] = text.split('\r\n');
  const [method, target, version] = line.split(' ');
  if (!method || !target) return null;
  const headers = hs.map((h) => { const i = h.indexOf(':'); return [h.slice(0, i).trim(), h.slice(i + 1).trim()] as [string, string]; }).filter(([k]) => k);
  return { method: method.toUpperCase(), target, version: version || 'HTTP/1.1', headers, rest: buf.subarray(end + 4) };
}

type Lookup = (host: string, o: { all: true }) => Promise<{ address: string }[]>;
/** Every address of the name, or why it is refused: one private answer refuses it, whatever the others are. */
export async function resolveSafe(host: string, allowPrivate: string[], lookup: Lookup = dns.lookup): Promise<{ addrs?: string[]; why?: string }> {
  if (net.isIP(host)) return isPrivateAddress(host) && !allowPrivate.includes(host) ? { why: `private address ${host}` } : { addrs: [host] };
  try {
    const all = await lookup(host, { all: true });
    if (!all.length) return { why: `${host} does not resolve` };
    if (!allowPrivate.includes(host.toLowerCase())) {
      const bad = all.find((a) => isPrivateAddress(a.address));
      if (bad) return { why: `${host} resolves to a private address (${bad.address})` };
    }
    return { addrs: [...new Set(all.map((a) => a.address))] };
  } catch (e) {
    return { why: `${host} does not resolve (${(e as Error).message})` };
  }
}

/**
 * A connection to the first of these that answers, in the resolver's order: a name may have an address nothing is reached at (an
 * IPv6 one first). Every one of them was checked (resolveSafe); the name is not resolved again. `wait`: for each but the last.
 */
export function connectAny(addrs: string[], port: number, done: (up: net.Socket | null, why: string) => void, wait = 4000, last = 15_000): { stop(): void } {
  let up: net.Socket | null = null, stopped = false;
  const next = (i: number): void => {
    const after = (why: string): void => {
      if (stopped) return;
      if (i + 1 < addrs.length) next(i + 1);
      else done(null, why);
    };
    let s: net.Socket;
    try { up = s = net.connect(port, addrs[i]); } catch (e) { return queueMicrotask(() => after((e as Error).message)); }
    let over = false;
    const failed = (why: string): void => {
      if (over) return;
      over = true;
      clearTimeout(t);
      s.destroy();
      after(why);
    };
    const t = setTimeout(() => failed('connect timeout'), i + 1 < addrs.length ? wait : last);
    s.on('error', (e) => failed(e.message)); // stays: an error after the connect ends in the caller's own handler
    s.once('connect', () => { if (over) return; over = true; clearTimeout(t); if (stopped) s.destroy(); else done(s, ''); });
  };
  next(0);
  return { stop: () => { stopped = true; up?.destroy(); } };
}

/** One client. Nothing it sends ends this process, which every session's network goes through: what cannot be handled is denied. */
export function handleProxy(sock: net.Socket, lookup: Lookup = dns.lookup): void {
  let buf = Buffer.alloc(0);
  let up: net.Socket | null = null, tries: { stop(): void } | null = null, still: ReturnType<typeof setInterval> | undefined;
  const release = () => { clearInterval(still); tries?.stop(); up?.destroy(); };
  const end = () => { release(); sock.destroy(); };
  const broken = (e: unknown) => {
    log({ decision: 'FAILED', reason: `the request could not be handled: ${String((e as Error)?.message || e).slice(0, 200)}` });
    release();
    deny(sock, '500 Internal Server Error', 'the request could not be handled');
  };
  sock.setTimeout(30_000, () => sock.destroy());
  const onData = (d: Buffer) => { onHead(d).catch(broken); };
  const onHead = async (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length > 64 * 1024) return deny(sock, '431 Request Header Fields Too Large', 'header too large');
    const h = parseHead(buf);
    if (!h) return;
    sock.off('data', onData);
    sock.pause();
    sock.setTimeout(0);
    const get = (n: string) => h.headers.find(([k]) => k.toLowerCase() === n)?.[1];
    let host = '', port = 0, origin = '';
    if (h.method === 'CONNECT') {
      const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(h.target);
      if (!m) return deny(sock, '400 Bad Request', 'bad CONNECT target');
      host = m[1]; port = Number(m[2]);
    } else {
      let u: URL;
      try { u = new URL(h.target); } catch { return deny(sock, '400 Bad Request', 'not a proxy request (absolute URL expected)'); }
      if (u.protocol !== 'http:') return deny(sock, '400 Bad Request', `scheme ${u.protocol} (use CONNECT)`);
      host = u.hostname.replace(/^\[|\]$/g, ''); port = u.port === '' ? 80 : Number(u.port); origin = (u.pathname || '/') + u.search;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) return deny(sock, '400 Bad Request', 'bad port');
    const target = `${host}:${port}`;
    let sid: string | null = null;
    try { sid = sessionOf(get('proxy-authorization'), keyOf()); } catch {}
    const base = { sid, method: h.method, target, ...(h.method === 'CONNECT' ? {} : { path: origin.slice(0, 200) }) };
    if (!sid) {
      log({ ...base, decision: 'DENIED', reason: 'no or wrong proxy credentials' });
      return deny(sock, '407 Proxy Authentication Required', 'no session credentials');
    }
    const allowed = (): boolean => {
      const pol = readJson<Policy>(path.join(DIR, 'policies', `${sid}.json`));
      try { return policyAllows(host, port, pol); } catch { return false; }
    };
    // does its list name it, or is it the profile's "Internet"? (for the log)
    const byName = (): boolean => { const pol = readJson<Policy>(path.join(DIR, 'policies', `${sid}.json`)); return policyAllows(host, port, pol && { ...pol, internet: false }); };
    if (!allowed()) {
      log({ ...base, decision: 'DENIED', reason: 'not in the allowlist' });
      return deny(sock, '403 Forbidden', `${target} is not in this session's allowlist`);
    }
    const r = await resolveSafe(host, config().allowPrivate || [], lookup);
    if (!r.addrs) {
      log({ ...base, decision: 'DENIED', reason: r.why });
      return deny(sock, '403 Forbidden', r.why || 'unresolvable');
    }
    if (sock.destroyed) return; // it left while the name was looked up
    // what the owner takes away ends the connections that are open too
    still = setInterval(() => {
      if (allowed()) return;
      log({ ...base, decision: 'DENIED', reason: 'taken off the allowlist: the open connection was ended' });
      end();
    }, 1000);
    sock.on('error', () => end());
    sock.once('close', () => { if (!up) end(); }); // gone while it was connecting
    const connected = (got: net.Socket | null, why: string): void => {
      if (!got) {
        clearInterval(still);
        if (why !== 'connect timeout') return deny(sock, '502 Bad Gateway', why);
        log({ ...base, decision: 'FAILED', reason: why });
        return deny(sock, '504 Gateway Timeout', why);
      }
      up = got;
      up.on('error', end);
      up.once('close', () => clearInterval(still));
      log({ ...base, decision: 'ALLOWED', ...(byName() ? {} : { by: 'internet' }) });
      if (h.method === 'CONNECT') {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (h.rest.length) up.write(h.rest);
      } else {
        const keep = h.headers.filter(([k]) => !/^(proxy-authorization|proxy-connection|connection|keep-alive)$/i.test(k));
        up.write(`${h.method} ${origin} ${h.version}\r\n${keep.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: close\r\n\r\n`);
        if (h.rest.length) up.write(h.rest);
      }
      sock.pipe(up);
      up.pipe(sock);
      sock.resume();
    };
    tries = connectAny(r.addrs, port, (got, why) => { try { connected(got, why); } catch (e) { got?.destroy(); broken(e); } });
  };
  sock.on('data', onData);
  sock.on('error', () => sock.destroy());
}

function handleRelay(sock: net.Socket): void {
  const t = String(config().hostTarget || '');
  const m = /^(.+):(\d+)$/.exec(t);
  if (!m) return void sock.destroy();
  let up: net.Socket;
  try { up = net.connect(Number(m[2]), m[1].replace(/^\[|\]$/g, '')); } catch { return void sock.destroy(); }
  const end = () => { sock.destroy(); up.destroy(); };
  sock.on('error', end);
  up.on('error', end);
  sock.pipe(up);
  up.pipe(sock);
}

if (import.meta.main) {
  const c = config();
  // bind: 0.0.0.0 on its own docker network; 127.0.0.1 as a sidecar in the host's pod (config.bind).
  const bind = c.bind || '0.0.0.0';
  net.createServer((s) => handleProxy(s)).listen(c.proxyPort || 3128, bind, () => process.stderr.write(`[egress] proxy on ${bind}:${c.proxyPort || 3128}\n`));
  // relayPort 0: no host relay (a sidecar shares the pod's loopback with the host)
  if (c.relayPort !== 0) net.createServer(handleRelay).listen(c.relayPort || 8080, bind, () => process.stderr.write(`[egress] host relay on ${bind}:${c.relayPort || 8080}\n`));
  log({ decision: 'START', note: 'egress proxy up' });
}
