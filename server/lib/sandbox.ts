// Restricted sessions in a sandbox — the standalone-install isolation (docs/SANDBOX.md).
//
// With `sandbox.mode: 'docker'`, a RESTRICTED session's engine (claude or codex — this wraps whatever the engine
// driver built, so it is engine-agnostic) runs in its own container:
//
//   - no host secrets: its env is the restricted allowlist (session-env.ts); its HOME is a fresh per-session dir; the
//     only host paths it sees are its own working tree (+ the repo's git dir), its scratch dir, its codex home and
//     the read-only Arigami code it needs (skills, docs, the policy hook) — never $ARIGAMI_DIR, the owner's home, the
//     gatekeeper store or any token file;
//   - no root: a non-root uid, all capabilities dropped, no-new-privileges, an image without sudo;
//   - no network but the egress proxy: the container sits on an --internal network. Its own host is reachable at the
//     very same ARIGAMI_URL as before (a loopback forwarder inside the container → the relay → the host's sandbox
//     listener, which takes nothing but a sandboxed session's own token); everything else goes through the egress
//     proxy, which lets through the model API plus whatever the profile's `egress` names, and logs every refusal.
//
// A Full session never reaches this module: wrapSpawn returns the very object it was given when the session has no
// profile or the sandbox is off.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { cfg, validSessionUsers } from './config.js';
import { SessionIds } from './sandbox-ids.js';
import { ARIGAMI_DIR } from './instance.js';
import { HOME, isWin } from './platform.js';
import { resourceRoot } from './resource-root.js';
import * as infra from './sandbox-infra.js';
import { skillAllowed, type SessionProfile } from '../session-profile.js';
import egressDefaults from './egress-groups.json';
import net from 'node:net';
import { FRAME, encodeFrame, FrameReader } from '../../docker/sandbox/sidecar-frames.js';
import { locateRepo } from './git-locate.js';
import { releaseHeld, takeHold } from './held-file.js';
import { ensureDirChain, safeWriteFile, safeCreateFile, safeReadFile, safeRemove } from './safe-fs.js';
import * as taint from './taint.js';
import * as rrepo from './restricted-repo.js';

// ---- egress allowlist ----------------------------------------------------------------------------------------------

/** What every sandbox may reach: the engines' model APIs (claude: Anthropic; codex: OpenAI / ChatGPT). */
export const MODEL_HOSTS = ['api.anthropic.com', 'api.openai.com', 'chatgpt.com', 'auth.openai.com'];

/**
 * Named egress groups a profile's `egress` may list — data, not code: the defaults live in egress-groups.json next to
 * this file, and cfg.sandbox.egressGroups adds or overrides.
 */
export const EGRESS_GROUPS: Record<string, string[]> = egressDefaults as Record<string, string[]>;

/** A profile's egress entries → host patterns. Groups expand; an entry with a dot is a host pattern; others drop. */
export function expandEgress(entries: string[], groups: Record<string, string[]> = EGRESS_GROUPS): string[] {
  const out = new Set<string>();
  for (const e of entries) {
    if (groups[e]) for (const h of groups[e]) out.add(h.toLowerCase());
    else if (e.includes('.')) out.add(e.toLowerCase());
  }
  return [...out];
}

/** Does `host` match a pattern (`a.b` exactly, `*.a.b` = any subdomain of a.b, not a.b itself)? */
export function hostAllowed(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

// ---- names ---------------------------------------------------------------------------------------------------------

export const enabled = (): boolean => cfg.sandbox?.mode === 'docker' || cfg.sandbox?.mode === 'sidecar';
/** The sandbox is a container of the host's own pod (Helm chart `isolation.sandbox`), not a container per session. */
export const sidecarMode = (): boolean => cfg.sandbox?.mode === 'sidecar';
export const SIDECAR_AGENT = (): string => cfg.sandbox?.agent || '127.0.0.1:3299';
export const SIDECAR_EGRESS = (): string => cfg.sandbox?.egress || '127.0.0.1:3128';
/** Is this session run in a sandbox? Restricted (has a profile) and the sandbox is on. */
export const isSandboxed = (s: { profile?: unknown } | null | undefined): boolean => enabled() && !!s?.profile;

// ---- a user per session (sidecar, docs/SANDBOX.md § A user per session in the sidecar) ------------------------------

/** The pod gives each restricted session a uid of its own (sandbox.sessionUsers, set by the chart). */
export const sessionUsersOn = (): boolean => sidecarMode() && validSessionUsers(cfg.sandbox?.sessionUsers);
/** How many ids, from the range's start, are server ids: one per port of sandbox.serverPorts (the chart's rule per id). */
const serverIds = (): number => {
  const p = cfg.sandbox?.serverPorts;
  return p && p[1] >= p[0] ? p[1] - p[0] + 1 : 0;
};
let ids: SessionIds | null = null;
let idsKey = '';
/** The host's record of who has which id (null when the feature is off). */
export function sessionIds(): SessionIds | null {
  if (!sessionUsersOn()) return null;
  const r = cfg.sandbox!.sessionUsers!;
  const key = `${SANDBOX_DIR()}|${r.join('-')}|${serverIds()}`;
  if (!ids || idsKey !== key) { ids = new SessionIds(SANDBOX_DIR(), r, serverIds()); idsKey = key; }
  return ids;
}

/**
 * A port for a sandboxed session with users of their own (sandbox.sessionUsers), or undefined when that is off. Each server id
 * has one port (the pod's filter lets only that uid reach it), so the port follows the id: a session that has an id gets
 * its own port (null: its id is not a server id); one that has none yet (a child being made) gets a port whose id is
 * free, and is given that id at its first start (sidecarUser's `want`). `used`: ports other sessions hold.
 */
export function sessionServerPort(sessionId: string | null, used: Set<number>): number | null | undefined {
  const reg = sessionIds();
  const range = cfg.sandbox?.serverPorts;
  if (!reg || !range) return undefined;
  if (sessionId && reg.get(sessionId) !== null) return reg.serverPort(sessionId, range[0]);
  for (let p = range[0]; p <= range[1]; p++) {
    const n = reg.idForPort(p, range[0]);
    if (n !== null && !used.has(p) && !reg.isTaken(n)) {
      if (sessionId) reg.assign(sessionId, true, n);
      return p;
    }
  }
  return null;
}

/**
 * Give `p` to the session's group: group `gid`, setgid on directories, group rw (and x where the owner has it), nothing
 * for others. Walks without following links (lchown), and leaves alone what the host does not own (a session's own
 * files are already in its group). For what the HOST made for the session; never across a filesystem boundary.
 */
export function grantTree(p: string, gid: number, opts: { recursive?: boolean; dirMode?: number } = {}): void {
  const me = typeof process.getuid === 'function' ? process.getuid() : -1;
  const one = (f: string, st: fs.Stats): void => {
    if (st.uid !== me || st.isSymbolicLink()) return;
    try { if (st.gid !== gid) fs.lchownSync(f, st.uid, gid); } catch { return; } // session-io: lchown never follows a link; an owner-only check above
    const own = st.mode & 0o700;
    const mode = st.isDirectory() ? (opts.dirMode ?? (0o2000 | own | 0o070)) : (own | ((own & 0o600) >> 3) | (own & 0o100 ? 0o010 : 0));
    try { fs.chmodSync(f, mode); } catch {} // session-io: on a path just lstat'ed as a real file or dir the host owns
  };
  const walk = (f: string, dev: number): void => {
    let st: fs.Stats;
    try { st = fs.lstatSync(f); } catch { return; }
    if (st.dev !== dev) return;
    one(f, st);
    if (opts.recursive && st.isDirectory() && !st.isSymbolicLink() && st.uid === me)
      for (const e of fs.readdirSync(f)) walk(path.join(f, e), dev);
  };
  let st0: fs.Stats;
  try { st0 = fs.lstatSync(p); } catch { return; }
  walk(p, st0.dev);
}

/**
 * What a session (id `n`) may do with a folder whose group is `gid`: its own already ('own'); an ancestor's, joined as a
 * supplementary group (that gid); nobody's yet ('grant': the host gives it to `n`); another session's (an error).
 */
export function folderGroup(n: number, gid: number, range: [number, number], ancestors: () => number[]): 'own' | 'grant' | number | { error: string } {
  if (gid === n) return 'own';
  if (gid < range[0] || gid > range[1]) return 'grant';
  if (ancestors().includes(gid)) return gid;
  return { error: `belongs to another restricted session's sandbox user (${gid})` };
}

/** The host-recorded ancestors of a session (profile.parent), nearest first. */
function lineageOf(sid: string): string[] {
  const all = sessionsOf?.() || [];
  const byId = new Map(all.map((x) => [x.id, x]));
  const out: string[] = [];
  const seen = new Set([sid]);
  for (let p = ((byId.get(sid)?.profile as any)?.parent as string | null) ?? null; p && !seen.has(p) && out.length < 16;) {
    out.push(p);
    seen.add(p);
    p = ((byId.get(p)?.profile as any)?.parent as string | null) ?? null;
  }
  return out;
}

export interface SidecarUser { id: number; groups: number[] }

/**
 * Who a sidecar launch (or a host-started command) of session `sid` runs as, in `cwd`: its own id, and — when it works in
 * an ancestor's folder — that ancestor's group too. The folder's group decides: a folder no session has yet (the host's
 * own group) becomes this session's (the host's files there, once); one of an ANCESTOR's adds that group; one of any
 * other session's is refused. Null: the feature is off. `server`: it will want a port (a server id).
 */
export function sidecarUser(sid: string, cwd: string, server = false, port?: number): SidecarUser | { error: string } | null {
  const reg = sessionIds();
  if (!reg) return null;
  const lo0 = cfg.sandbox?.serverPorts?.[0];
  const want = port && lo0 ? reg.idForPort(port, lo0) : null;
  // ids whose port another session holds (given before it had an id) are spoken for
  const avoid = new Set<number>();
  if (lo0) for (const x of sessionsOf?.() || []) {
    const id = x.id !== sid && Number(x.metadata?.port) > 0 ? reg.idForPort(Number(x.metadata!.port), lo0) : null;
    if (id !== null) avoid.add(id);
  }
  const n = reg.assign(sid, server || want !== null, want, avoid);
  if (n === null) return { error: 'every sandbox user is taken (sandbox.sessionUsers): end a restricted session, or widen the range' };
  const [lo, hi] = cfg.sandbox!.sessionUsers!;
  const groups = [n];
  for (const r of cfg.sandbox?.workRoots || []) for (const d of [path.resolve(r), path.join(path.resolve(r), '.arigami-restricted')]) passThrough(d);
  passThrough(path.join(SANDBOX_DIR(), 'sessions'));
  let top = cwd;
  try { top = fs.realpathSync(locateRepo(cwd)?.top || cwd); } catch {}
  // and every folder between a work root and the session's own: `.arigami-restricted/<session id>` is made 0700 for the
  // host (restricted-repo.ts), so without this neither the session's user nor the agent reaches its folder
  for (const r of cfg.sandbox?.workRoots || []) {
    const root = path.resolve(r);
    if (top !== root && within(top, root)) for (let d = path.dirname(top); d !== root && within(d, root); d = path.dirname(d)) passThrough(d);
  }
  let gid: number;
  try { gid = fs.statSync(top).gid; } catch { return { id: n, groups }; }
  const which = folderGroup(n, gid, [lo, hi], () => lineageOf(sid).map((a) => reg.get(a)).filter((x): x is number => x !== null));
  if (which === 'own') return { id: n, groups };
  if (typeof which === 'number') return { id: n, groups: [n, which] };
  if (which !== 'grant') return { error: `${top} ${which.error}` };
  // nobody's yet: the host's files there become this session's group (what other users made there stays theirs) — never a
  // work root or anything holding one, which is everybody's way in
  if ((cfg.sandbox?.workRoots || []).some((r) => covers(top, path.resolve(r)))) return { error: `${top} is a shared work root, not a folder of the session's own` };
  grantTree(top, n, { recursive: true });
  return { id: n, groups };
}

/**
 * Who a host-started command (git for the Changes tab, a checkout, an install) runs as in `cwd`, with users per session:
 * the session's own user, when the folder is its own or an ancestor's. Otherwise the user whose folder it is — that
 * folder's own code, run as its own user, never with a third session's group (`_exec-<id>`, a HOME of its own). A folder
 * no session has, with no session to run for: the host's command runner (`_exec`), which takes nothing. Null: off.
 */
export function execUser(sid: string, cwd: string): { id: string; user: SidecarUser } | { error: string } | null {
  const reg = sessionIds();
  if (!reg) return null;
  if (sid !== '_exec') {
    const u = sidecarUser(sid, cwd);
    if (u && !('error' in u)) return { id: sid, user: u };
  }
  const [lo, hi] = cfg.sandbox!.sessionUsers!;
  let gid = -1;
  try { gid = fs.statSync(fs.realpathSync(locateRepo(cwd)?.top || cwd)).gid; } catch {}
  if (gid >= lo && gid <= hi) return { id: `_exec-${gid}`, user: { id: gid, groups: [gid] } };
  const n = reg.assign('_exec');
  if (n === null) return { error: 'every sandbox user is taken (sandbox.sessionUsers)' };
  return { id: '_exec', user: { id: n, groups: [n] } };
}

/**
 * The session is deleted: its sandbox dir goes (what the host made and what it made, through its group), and its id is
 * free again — or retired while anything it wrote is still on disk (its own repo or folder, when that was kept).
 */
export function releaseSessionUser(s: { id: string; metadata?: Record<string, any> }): void {
  const reg = sessionIds();
  if (!reg || reg.get(s.id) === null) return;
  const sessions = path.join(SANDBOX_DIR(), 'sessions');
  const n = reg.get(s.id)!;
  if (/^[A-Za-z0-9_-]{1,80}$/.test(s.id)) safeRemove(sessions, [s.id]);
  safeRemove(sessions, [`_exec-${n}`]); // the HOME of commands the host ran in its folder as its user
  const own = [s.metadata?.fork?.path, s.metadata?.ownFolder?.path].filter((p): p is string => typeof p === 'string' && !!p);
  reg.release(s.id, [path.join(sessions, s.id), ...own]);
}

/** A folder a session only passes through on its way to its own (the work roots, sandbox/sessions): search, no listing. */
export function passThrough(dir: string): void {
  try { const st = fs.lstatSync(dir); if (st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o7777) !== 0o711) fs.chmodSync(dir, 0o711); } catch {} // host-only: a host-made base dir, lstat'ed as a real dir
}

/**
 * Sidecar (tenant) mode: every restricted session runs in ONE sandbox container, so none starts unless the host's operator
 * said so in the one setting that names what is shared (default off; no API writes it). Null: not in sidecar mode, or said.
 */
export function sharedSidecarRefusal(): string | null {
  if (!sidecarMode() || cfg.sandbox?.restrictedSessionsShareFilesAndUser === true || sessionUsersOn()) return null;
  return 'restricted session not started: on this host they would all share one sandbox — its user and its folders — so each could read and change the others\' files (a sandbox per session is not built for this mode yet). ' +
    'The host\'s operator can allow that knowingly: ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER=1 (sandbox.restrictedSessionsShareFilesAndUser in config.json)';
}

/** Why this session must not start on this engine (fail closed), or null. Full sessions (no profile): always null. */
export function launchRefusal(s: { profile?: unknown; cwd?: string; metadata?: Record<string, any>; taintAccepted?: { path?: string; paths?: string[] } | null } | null | undefined, engine: { id: string; sandbox?: true }): string | null {
  if (!s?.profile) return fullOnTaintedRefusal(s);
  const no = (why: string) => `restricted session not started: ${why}`;
  if (!engine.sandbox) return no(`${engine.id} does not support running in the sandbox — use claude or codex`);
  if (!enabled()) return no('no sandbox is configured on this host (docs/SANDBOX.md)');
  const shared = sharedSidecarRefusal();
  if (shared) return shared;
  if (process.env.ARIGAMI_MCP_GATEWAY === '0') return no('the MCP gateway is off (ARIGAMI_MCP_GATEWAY=0), so its connections cannot be checked');
  return null;
}

type FullSession = { cwd?: string; metadata?: Record<string, any>; taintAccepted?: { path?: string; paths?: string[] } | null } | null | undefined;
const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };

/**
 * The folders this Full session uses that a restricted session wrote (realpaths): its cwd — where the engines start —
 * and its worktree. `also`: the folder a spawn was built for.
 */
export function taintedFolders(s: FullSession, also?: string): string[] {
  const all = [s?.cwd, s?.metadata?.worktree, also].filter((p): p is string => typeof p === 'string' && !!p)
    .map((p) => (p.startsWith('~') ? path.join(HOME, p.slice(1)) : p)); // as the engine's spawn reads it
  // by what restricted sessions were RECORDED writing (their own repos, their folders): a sidecar work root as such is
  // shared with the owner's Full sessions, and refusing them all would take that away — until each restricted session
  // has a pod of its own, the work root's other trees are reachable by the sidecar
  return [...new Set(all.filter((p) => taint.isTreeTainted(p, { recordedOnly: true })).map(realOr))];
}

/** The first of those the owner has not accepted ("open anyway"): the folder a Full session is refused for, or null. */
export function refusedFolder(s: FullSession, builtCwd?: string): string | null {
  const ok = s?.taintAccepted?.paths || (s?.taintAccepted?.path ? [s.taintAccepted.path] : []);
  return taintedFolders(s, builtCwd).find((p) => !ok.some((a) => p === a || p.startsWith(a + path.sep))) ?? null;
}

/** Where the host starts one of its own CLIs for `cwd`: there, or — a folder a restricted session wrote, which no Full session was
 *  opened on anyway (a CLI reads a folder's settings) — the home. */
export function hostCliCwd(cwd: string): string {
  if (!cwd || !refusedFolder({ cwd })) return cwd;
  const ok = (sessionsOf?.() || []).some((x) => !x.profile && (x as NonNullable<FullSession>).taintAccepted && !refusedFolder({ cwd, taintAccepted: (x as NonNullable<FullSession>).taintAccepted }));
  return ok ? cwd : HOME;
}

/**
 * A FULL session never starts on a folder a restricted session wrote (lib/taint.ts): its engine would run that
 * folder's git config, hooks, package scripts and binaries with the owner's rights. Unless the OWNER chose "open
 * anyway" for exactly these folders (an admin person, host-only flag). Host-side git there stays sandboxed regardless.
 */
export function fullOnTaintedRefusal(s: FullSession, builtCwd?: string): string | null {
  const cwd = refusedFolder(s, builtCwd);
  if (!cwd) return null;
  const lost = taint.snapshot().lost;
  return `session not started: ${cwd} was written by a restricted session, or was written before under this path${lost ? ' (the record of what restricted sessions wrote is lost, so every folder counts — the owner rebuilds it: POST /__api/taint/rebuild)' : ''}. ` +
    'Its git config, hooks, package scripts and binaries are that session\'s, and a Full session would run them with your rights. ' +
    'Open it as a restricted session, or import it into a clean clone (POST /__api/taint/import), or — the owner only — open it anyway (POST /__api/sessions/<id>/taint/open-anyway).';
}

// the port in ARIGAMI_URL (cfg.hostBase is built from it)
const hostPort = (): number => cfg.port;
export const instanceTag = (): string => crypto.createHash('sha256').update(`${ARIGAMI_DIR}:${hostPort()}`).digest('hex').slice(0, 8);
export const prefix = (): string => `arigami-sbx-${instanceTag()}`;
export const containerName = (sessionId: string): string => `${prefix()}-${sessionId.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
export const SANDBOX_DIR = (): string => path.join(ARIGAMI_DIR, 'sandbox');
export const egressDir = (): string => path.join(SANDBOX_DIR(), 'egress');
/** The session's own HOME inside its container (same path on the host: the runner/host read its engine logs there). */
export const sessionHome = (sessionId: string): string => path.join(SANDBOX_DIR(), 'sessions', sessionId, 'home');
export const proxyLog = (): string => path.join(egressDir(), 'proxy.log');
const dockerBin = () => cfg.sandbox?.docker || 'docker';
const image = () => cfg.sandbox?.image || 'arigami-sandbox:latest';
const userSpec = () => (isWin || typeof process.getuid !== 'function' ? '1000:1000' : `${process.getuid()}:${process.getgid!()}`);

/** A host path as the docker daemon sees it (cfg.sandbox.pathMap: the host itself runs in a container). */
export function daemonPath(p: string, map: { from: string; to: string }[] = cfg.sandbox?.pathMap || []): string {
  for (const m of [...map].sort((a, b) => b.from.length - a.from.length)) {
    const from = m.from.replace(/\/+$/, '');
    if (p === from || p.startsWith(from + '/')) return m.to.replace(/\/+$/, '') + p.slice(from.length);
  }
  return p;
}

export function infraSpec(): infra.InfraSpec {
  const sb = cfg.sandbox || ({ mode: 'off' } as const);
  const pre = prefix();
  const outside = sb.outsideNetwork || `${pre}-out`;
  return {
    docker: dockerBin(),
    prefix: pre,
    tag: instanceTag(),
    image: image(),
    internal: `${pre}-int`,
    outside,
    outsideExternal: !!sb.outsideNetwork,
    ...(sb.subnet ? { subnet: sb.subnet } : {}),
    egress: `${pre}-egress`,
    egressDir: egressDir(),
    egressDirSource: daemonPath(egressDir()),
    codeDirSource: daemonPath(path.join(resourceRoot(), 'docker', 'sandbox')),
    user: userSpec(),
    ...(sb.dns?.length ? { dns: sb.dns } : {}),
  };
}

// ---- mounts --------------------------------------------------------------------------------------------------------

export interface Mount { host: string; target: string; ro: boolean }

/** Arigami's own code a session may see (read-only): what the plugin dir, the skills and the policy hook load. */
export const ROOT_SUBTREES = ['.claude-plugin', 'skills', 'docs', 'mcp', 'mods', 'commands', 'agents', 'hooks'];

const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
/** p is `dir` itself or one of its ancestors (mounting it would expose dir). */
const covers = (p: string, dir: string) => within(dir, p);

export interface PlanFs {
  exists(p: string): boolean;
  realpath(p: string): string | null;
  readlink(p: string): string | null;
  /** Top-level symlinks of a directory: [link path, its target]. */
  links(dir: string): [string, string][];
  /** The repo a directory belongs to: its top level and its git common dir (null = not a repo). */
  git(dir: string): { top: string; common: string } | null;
}

export interface PlanInput {
  sessionId: string;
  cwd: string;
  args: string[];
  env: Record<string, string>;
  root: string;
  arigamiDir: string;
  home: string;
  /** Where restricted work may live under $ARIGAMI_DIR (repos, workspace). */
  workAreas: string[];
  /** More host paths the engine needs read-only (the skills a codex home copy links to) — same rules as argv paths. */
  extraRo?: string[];
  /** Its private repo's owner objects dir (lib/restricted-repo.ts, --reference), mounted read-only. */
  objectsRo?: string;
  /** The folder of its own the host made for it (restricted-repo.ts placeOf): its working tree, as a whole. */
  place?: string;
}

/** Absolute-path tokens inside a string (an argv entry, a JSON blob, an env value). POSIX paths. */
export function pathTokens(s: string): string[] {
  return (String(s).match(/\/[^\s"'`\\:;,|<>(){}[\]]+/g) || []).map((t) => t.replace(/[.]+$/, '')).filter((t) => t.length > 1);
}

/**
 * Which host paths the container gets, or why the session must not start. Only these are mounted: the working tree
 * (+ git common dir) rw, scratch rw, codex home rw (+ its auth file), the per-session HOME rw, and read-only Arigami
 * code / user skills the argv names. Nothing else of the host — and never an ancestor of $HOME, $ARIGAMI_DIR or the
 * checkout.
 */
export interface CredentialLink {
  /** The account's login file the link resolves to (host side — read once to stage a copy, never mounted). */
  source: string;
  /** Where the engine looks for it inside the container (the link's own target path). */
  target: string;
}

export function planMounts(i: PlanInput, fsx: PlanFs): { mounts: Mount[]; codexAuth?: CredentialLink; refused?: string } {
  const mounts = new Map<string, Mount>();
  const add = (host: string, target: string, ro: boolean) => {
    const prev = mounts.get(target);
    if (!prev || (prev.ro && !ro)) mounts.set(target, { host, target, ro });
  };
  const protectedDirs = [i.home, i.arigamiDir, i.root, path.parse(i.cwd || '/').root || '/'];
  const unsafe = (p: string): string | null => {
    for (const d of protectedDirs) if (covers(p, d)) return `${p} would expose ${d}`;
    if (within(p, i.arigamiDir) && !i.workAreas.some((w) => within(p, w))) return `${p} is inside the host's state dir`;
    return null;
  };
  // 1. the working tree (+ the repo's git dir) — read-write
  const cwd = fsx.realpath(i.cwd) || i.cwd;
  const g = fsx.git(cwd);
  // a folder the host made for it is mounted as that folder, whatever is in it by now: a link in it leads nowhere inside
  const top = i.place ? fsx.realpath(i.place) || i.place : g?.top || cwd;
  if (i.place && !within(cwd, top)) return { mounts: [], refused: `the session's folder leads out of ${i.place}` };
  const why = unsafe(top);
  if (why) return { mounts: [], refused: `the session's folder cannot be mounted in its sandbox: ${why}. Give it a project folder of its own.` };
  add(top, top, false);
  // A linked worktree's common dir is another checkout's .git (the owner's). Mounting it read-write let a restricted
  // session plant config/hooks that host and Full git then ran. Never: a restricted session works in a repo of its own
  // (lib/restricted-repo.ts makes it before the first turn; this is the backstop).
  if (g?.common && !within(g.common, top))
    return { mounts: [], refused: `the session's folder is a linked worktree whose git data (${g.common}) is shared with another checkout — a restricted session works in a repo of its own; send it a message and the host makes one` };
  // its private repo was made with --reference: the owner's objects, READ-ONLY, from the host's record (never from
  // the repo's own alternates file, which the session can rewrite)
  if (i.objectsRo) {
    const w = unsafe(i.objectsRo);
    if (w) return { mounts: [], refused: `the owner's objects cannot be mounted in its sandbox: ${w}` };
    add(i.objectsRo, i.objectsRo, true);
  }
  if (i.cwd !== cwd && !within(i.cwd, top) && !i.place) add(top, i.cwd, false); // a symlinked cwd: the same tree under its own name
  // 2. per-session dirs the host made for it — read-write
  const own = (p: string | undefined, rel: string) => (p && fsx.exists(p) && within(p, path.join(i.arigamiDir, rel)) ? p : null);
  const scratch = own(i.env.TMPDIR, 'scratch');
  if (scratch) add(scratch, scratch, false);
  const codexHome = own(i.env.CODEX_HOME, 'codex');
  let codexAuth: CredentialLink | undefined;
  if (codexHome) {
    add(codexHome, codexHome, false);
    // Its auth.json links to the account's login file (often under the owner's home). That file is NEVER mounted:
    // the caller stages a minimal read-only copy under $ARIGAMI_DIR and mounts it at the link's target.
    for (const [link, target] of fsx.links(codexHome)) {
      if (path.basename(link) !== 'auth.json') continue;
      const real = fsx.realpath(link);
      if (real) codexAuth = { source: real, target };
    }
  }
  // 3. read-only code / skills the argv and env name
  const ROOT_OK = ROOT_SUBTREES.map((d) => path.join(i.root, d));
  const ARI_OK = ['user-plugin', 'ext-plugin', 'skills', 'user/skills'].map((d) => path.join(i.arigamiDir, d));
  const roCandidate = (p: string) => {
    if (within(p, i.root)) {
      if (p === i.root) {
        for (const d of ROOT_OK) if (fsx.exists(d)) add(d, d, true);
        return;
      }
      const hit = ROOT_OK.find((d) => within(p, d));
      if (hit && fsx.exists(hit)) add(hit, hit, true);
      return;
    }
    if (within(p, i.arigamiDir)) {
      const hit = ARI_OK.find((d) => within(p, d));
      if (!hit || !fsx.exists(hit)) return;
      add(fsx.realpath(hit) || hit, hit, true);
      // plugin dirs link their skills dir elsewhere under $ARIGAMI_DIR: mount what they point at, under that name
      for (const [, target] of fsx.links(hit)) {
        const t = path.resolve(hit, target);
        const okT = ARI_OK.find((d) => within(t, d));
        if (okT && fsx.exists(t)) add(fsx.realpath(t) || t, t, true);
      }
    }
  };
  const skip = new Set(['HOME', 'PATH', 'TMPDIR', 'CODEX_HOME', 'PWD', 'ARIGAMI_DIR', 'ARIGAMI_TERMINAL_CWD']);
  const strings = [...i.args, ...Object.entries(i.env).filter(([k]) => !skip.has(k)).map(([, v]) => v), ...(i.extraRo || [])];
  for (const s of strings) for (const t of pathTokens(s)) {
    let p = t;
    while (p.length > 1 && !fsx.exists(p)) p = path.dirname(p);
    if (p.length > 1) roCandidate(p);
  }
  // 3b. every plugin dir the engine is given (extension mods live in their extension's dir): read-only, never one
  // that would expose the home, the state dir or the checkout root
  for (let k = 0; k < i.args.length - 1; k++) {
    if (i.args[k] !== '--plugin-dir') continue;
    const d = i.args[k + 1];
    if (!d || d === i.root || !fsx.exists(d) || [i.home, i.arigamiDir, i.root].some((p) => covers(d, p))) continue;
    if (within(d, i.root) || within(d, i.arigamiDir) || !within(d, i.home)) add(fsx.realpath(d) || d, d, true);
  }
  // 4. its own HOME
  const h = path.join(i.arigamiDir, 'sandbox', 'sessions', i.sessionId, 'home');
  add(h, h, false);
  return { mounts: [...mounts.values()].sort((a, b) => a.target.length - b.target.length), ...(codexAuth ? { codexAuth } : {}) };
}

/** Skills the profile leaves out, covered by an empty dir wherever a mount would show them (docker; a sidecar: sessionCopies). */
function hiddenSkills(p: SessionProfile, mounts: Mount[]): Mount[] {
  const empty = path.join(SANDBOX_DIR(), 'empty');
  const out: Mount[] = [];
  for (const m of mounts.filter((x) => x.ro)) for (const rel of ['', 'skills']) {
    const dir = path.join(m.host, rel);
    try {
      if (rel && fs.lstatSync(dir).isSymbolicLink()) continue; // what it points at is a mount of its own
      for (const e of fs.readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'SKILL.md')) && !skillAllowed(p, e.name)) out.push({ host: empty, target: path.join(m.target, rel, e.name), ro: true });
    } catch { /* not a dir with skills */ }
  }
  if (out.length) fs.mkdirSync(empty, { recursive: true, mode: 0o755 });
  return out;
}

const realFs: PlanFs = {
  exists: (p) => fs.existsSync(p),
  realpath: (p) => {
    try { return fs.realpathSync(p); } catch { return null; }
  },
  readlink: (p) => {
    try { return fs.readlinkSync(p); } catch { return null; }
  },
  links: (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => {
        const l = path.join(dir, e.name);
        return [l, path.resolve(dir, fs.readlinkSync(l))] as [string, string];
      });
    } catch { return []; }
  },
  git: (dir) => {
    // Pure filesystem — NEVER `git` here: planMounts runs on the host, before the sandbox exists, in a RESTRICTED
    // session's cwd, so spawning git would execute that tree's .git/config / core.fsmonitor as the host (the every-
    // launch escape). locateRepo reads the layout instead.
    const r = locateRepo(dir);
    return r ? { top: r.top, common: within(r.commonDir, r.top) ? '' : r.commonDir } : null;
  },
};

// ---- the spawn -----------------------------------------------------------------------------------------------------

/** Env keys that are host-side plumbing and mean nothing (or the wrong thing) inside the container. */
const DROP_ENV = ['PATH', 'DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'BUN_INSTALL', 'NVM_DIR', 'CLAUDE_CONFIG_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'SHELL', 'USER', 'LOGNAME', 'PWD'];

export interface LaunchSpec {
  v: 1;
  sessionId: string;
  name: string;
  image: string;
  infra: infra.InfraSpec;
  user: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  mounts: { source: string; target: string; ro: boolean }[];
  forwardPort: number;
  limits: { memory: string; cpus: string; pids: number };
  /** Host files that exist only for this run (the staged credential) — the launcher removes them when it ends. */
  ephemeral?: string[];
  /** Of those, the ones another run of the session may share (held-file.ts): file → this run's hold. */
  held?: Record<string, string>;
  error?: string;
}

/** The engine credentials in the env each engine may keep; the other engine's never enter its container. */
export const ENGINE_ENV_CREDENTIALS: Record<string, string[]> = {
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  codex: ['OPENAI_API_KEY'],
};
const ALL_ENV_CREDENTIALS = [...new Set(Object.values(ENGINE_ENV_CREDENTIALS).flat())];

/**
 * A codex login (auth.json) reduced to what a turn needs: the API key or the access/id token and account id. The
 * refresh token — the long-lived half — never enters a sandbox: the host keeps the login fresh and every spawn
 * stages a new copy. null = not a codex login.
 */
export function minimalCodexAuth(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, any>;
  const out: Record<string, unknown> = {};
  if (typeof a.auth_mode === 'string') out.auth_mode = a.auth_mode;
  if ('OPENAI_API_KEY' in a) out.OPENAI_API_KEY = typeof a.OPENAI_API_KEY === 'string' ? a.OPENAI_API_KEY : null;
  if (a.tokens && typeof a.tokens === 'object') {
    const t: Record<string, unknown> = {};
    for (const k of ['id_token', 'access_token', 'account_id']) if (typeof a.tokens[k] === 'string') t[k] = a.tokens[k];
    // codex's login schema requires the field: it stays, EMPTY — the refresh token itself never leaves the host
    if (Object.keys(t).length) out.tokens = { ...t, refresh_token: '' };
  }
  if (typeof a.last_refresh === 'string') out.last_refresh = a.last_refresh;
  return out.tokens || typeof out.OPENAI_API_KEY === 'string' ? out : null;
}

/** Stage the minimal copy under the session's own sandbox dir (unique per launch, 0400). Returns its path or null. */
function stageCodexAuth(sessionId: string, source: string): string | null {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(source, 'utf8')); } catch { return null; } // host-only: the account's login file
  const min = minimalCodexAuth(raw);
  if (!min) return null;
  // Verified host-owned chain + O_NOFOLLOW write: a session cannot make the host stage its login through a planted link.
  const dir = ensureDirChain(SANDBOX_DIR(), ['sessions', sessionId, 'cred']);
  const name = `codex-auth.${crypto.randomBytes(4).toString('hex')}.json`;
  safeWriteFile(dir, name, JSON.stringify(min), 0o400);
  return path.join(dir, name);
}

const secretOf = (key: string, sessionId: string) => crypto.createHmac('sha256', key).update(sessionId).digest('base64url').slice(0, 32);

function egressKey(): string {
  const f = path.join(egressDir(), 'key');
  try {
    return fs.readFileSync(f, 'utf8').trim(); // host-only: the egress dir is never mounted into a session
  } catch {
    fs.mkdirSync(egressDir(), { recursive: true, mode: 0o700 });
    const k = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(f, k, { mode: 0o600 }); // host-only: egress dir
    return k;
  }
}

/** The allowlist file the egress proxy reads for this session. */
export function writePolicy(sessionId: string, profile: SProfile | null | undefined): string[] {
  const groups = { ...EGRESS_GROUPS, ...(cfg.sandbox?.egressGroups || {}) };
  const allow = [...new Set([...(cfg.sandbox?.egressBase || MODEL_HOSTS), ...expandEgress(profile?.egress || [], groups)])];
  const dir = path.join(egressDir(), 'policies');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, `${sessionId}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ session: sessionId, profile: profile?.name || null, allow, ...(profile?.egressWeb?.length ? { web: expandEgress(profile.egressWeb, groups) } : {}), ...(profile?.internet === true ? { internet: true } : {}) }), { mode: 0o600 }); // host-only: egress/policies
  fs.renameSync(`${f}.tmp`, f); // host-only: egress/policies
  return allow;
}

/** A profile changed under a session that was ever launched: what its network is, now (the proxy reads the file per request). */
export function refreshPolicy(sessionId: string, profile: SProfile | null | undefined): void {
  if (enabled() && fs.existsSync(path.join(egressDir(), 'policies', `${sessionId}.json`))) writePolicy(sessionId, profile);
}

/**
 * The owner's git author name/email — and nothing else of their git config (no credential helpers, no url rewrites,
 * no includes) — so commits made in the sandbox carry the same author as on the host.
 */
function seedGitIdentity(home: string): void {
  // safeCreateFile, not existsSync+writeFileSync: a dangling `.gitconfig` symlink the session planted reads !exists and
  // would have the host CREATE a file at the link target (b5). safeCreateFile removes the link and never writes through it.
  const get = (k: string) => {
    const r = spawnSync('git', ['config', '--global', '--get', k], { encoding: 'utf8', timeout: 3000 });
    return r.status === 0 ? String(r.stdout).trim().replace(/[\r\n"\\]/g, '') : '';
  };
  const name = get('user.name'), email = get('user.email');
  if (!name && !email) return;
  safeCreateFile(home, '.gitconfig', `[user]\n${name ? `\tname = "${name}"\n` : ''}${email ? `\temail = "${email}"\n` : ''}`, 0o600);
}

const LAUNCHER = () => path.join(resourceRoot(), 'server', 'lib', 'sandbox-launch.ts');

type Built = { bin: string; args: string[]; env: Record<string, string | undefined>; cwd: string };
type SProfile = { name?: string; egress?: string[]; egressWeb?: string[]; internet?: boolean; desktop?: string };

// ---- its own browser (desktop "own") -------------------------------------------------------------------------------

/** The MCP server name the own browser goes by (session-profile.ts OWN_BROWSER_MCP allows `mcp__playwright__*`). */
export const OWN_BROWSER_SERVER = 'playwright';
const CHROMIUM = '/usr/bin/chromium';

/**
 * The Playwright MCP config of one sandboxed session: a headless Chromium inside its container, its profile in memory,
 * every request through the egress proxy with the session's own credentials (so its allowlist and deny log apply),
 * only its own loopback (its dev server) direct. Never a user-data-dir, a CDP endpoint or an extension bridge — so
 * never the owner's Chrome.
 */
/**
 * The browser makes no calls of its own: no background networking, component / variation / safe-browsing updates,
 * sync, sign-in, pings or prediction services. Everything it fetches is something the session asked for — so the
 * proxy log holds the session's traffic, not the browser's housekeeping.
 */
// Google's own endpoints point at a closed local port, so what is left of the browser's housekeeping never leaves it
// (in a sidecar the sandbox's packet filter refuses that port locally; elsewhere nothing listens there).
const NOWHERE = 'http://127.0.0.1:9';
export const QUIET_BROWSER_ARGS = [
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-client-side-phishing-detection',
  '--disable-crl-sets',
  '--safebrowsing-disable-auto-update',
  '--disable-field-trial-config',
  '--dns-prefetch-disable',
  '--no-service-autorun',
  '--no-default-browser-check',
  '--no-first-run',
  '--no-pings',
  '--metrics-recording-only',
  '--variations-server-url=data:,',
  `--gaia-url=${NOWHERE}`,
  `--lso-url=${NOWHERE}`,
  `--google-apis-url=${NOWHERE}`,
  `--google-base-url=${NOWHERE}`,
  `--sync-url=${NOWHERE}`,
  `--component-updater=url-source=${NOWHERE}`,
  '--disable-features=OptimizationHints,OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,MediaRouter,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,SafeBrowsingEnhancedProtection,PrivacySandboxSettings4,ChromeWhatsNewUI,SigninInterception,PreconnectToSearch,CaptivePortalDetection,NetworkTimeServiceQuerying,DnsOverHttps,LensOverlay,SearchPrefetchServicePrefetching',
];

export function ownBrowserConfig(proxy: { server: string; username: string; password: string }, outputDir: string, executablePath: string = CHROMIUM, direct: string[] = ['localhost', '127.0.0.1']) {
  return {
    browser: {
      browserName: 'chromium',
      isolated: true,
      launchOptions: { executablePath, headless: true, chromiumSandbox: false, args: QUIET_BROWSER_ARGS, proxy: { ...proxy, bypass: direct.join(',') } },
    },
    outputDir,
  };
}

/** Add the own browser to the engine's MCP servers: claude's --mcp-config JSON, codex's per-session config.toml. */
export function withOwnBrowser(engineId: string, args: string[], env: Record<string, string>, configFile: string): string[] {
  // Chromium puts unix sockets under TMPDIR: the session's scratch path is too long for one, so the browser uses the
  // container's own /tmp (a tmpfs of this container only).
  const server = { command: 'playwright-mcp', args: ['--config', configFile], env: { TMPDIR: '/tmp' } };
  if (engineId === 'claude') {
    const i = args.indexOf('--mcp-config');
    const out = [...args];
    let cfg: { mcpServers?: Record<string, unknown> } = { mcpServers: {} };
    if (i >= 0) try { cfg = JSON.parse(args[i + 1]); } catch {}
    cfg.mcpServers = { ...(cfg.mcpServers || {}), [OWN_BROWSER_SERVER]: { type: 'stdio', ...server } };
    if (i >= 0) out[i + 1] = JSON.stringify(cfg);
    else out.push('--mcp-config', JSON.stringify(cfg));
    return out;
  }
  if (engineId === 'codex' && env.CODEX_HOME) {
    // the host rewrites config.toml before every spawn (codex.ts): appending here is per spawn too
    const f = path.join(env.CODEX_HOME, 'config.toml');
    const toml = `\n# the session's own browser, inside its sandbox (lib/sandbox.ts)\n[mcp_servers.${OWN_BROWSER_SERVER}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\nenv = { TMPDIR = "/tmp" }\n`;
    // CODEX_HOME is the session's own copy (session-writable): read and rewrite it through safe-fs, never append through a link
    try { const cur = safeReadFile(f, 1 << 20).toString('utf8'); if (!cur.includes(`[mcp_servers.${OWN_BROWSER_SERVER}]`)) safeWriteFile(env.CODEX_HOME, 'config.toml', cur + toml); } catch {}
  }
  return args;
}

/**
 * The spawn that actually runs: `built` itself for a Full session (or with the sandbox off), else the launcher that
 * starts the same engine argv in the session's container. The launcher carries no session env of its own (the
 * kit-direct probe and the host's process sweep find the ENGINE by ARIGAMI_SESSION_ID — inside the container).
 * `run` = a one-shot next to the session's engine: a container / codex home / process mark of its own, so neither ends
 * the other.
 */
export function wrapSpawn<T extends Built>(s: { id: string; profile?: { name?: string; egress?: string[] } | null; cwd?: string; metadata?: Record<string, any> } | null | undefined, built: T, engineId: string, run?: string): T | Built {
  // a Full session: the folder this spawn was BUILT for is judged too, not only what its record says
  if (s && !s.profile) {
    const refused = fullOnTaintedRefusal(s as FullSession, built.cwd);
    if (refused) throw Object.assign(new Error(refused), { status: 409 });
  }
  if (!s || !isSandboxed(s)) return built;
  if (sidecarMode()) return wrapSidecar(s as { id: string; profile: SProfile }, built, engineId, run);
  const spec = launchSpec(s as { id: string; profile: SProfile }, built, engineId);
  if (run) spec.name += `-${run}`;
  // everything it gets read-write is restricted-written from now on, whatever happens to the session (lib/taint.ts)
  if (!spec.error) recordWritten(s, spec.mounts.filter((m) => !m.ro).map((m) => m.target), 'docker sandbox read-write mount', plainStart(s, built.cwd));
  const dir = path.join(SANDBOX_DIR(), 'run');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, `${s.id}.${crypto.randomBytes(4).toString('hex')}.json`);
  fs.writeFileSync(f, JSON.stringify(spec), { mode: 0o600 }); // host-only: sandbox/run is never mounted
  const keep = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'LANG', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'TMPDIR', 'TEMP', 'TMP'];
  const env: Record<string, string> = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k]!;
  return { bin: process.execPath, args: [LAUNCHER(), f], env, cwd: SANDBOX_DIR() };
}

/** The session as this launch would run it: in `cwd` (the folder the engine was built for), whatever its record says. */
const asLaunched = <T extends { cwd?: string; metadata?: Record<string, any> }>(s: T, cwd: string): T => ({ ...s, cwd, metadata: { ...(s.metadata || {}), worktree: undefined } });

/** The fact recorded with its first launch on a plain folder (restricted-repo.ts keptPlain). */
const plainStart = (s: { id: string; cwd?: string; metadata?: Record<string, any> }, cwd: string): { plain?: string } => (rrepo.isPlainStart(asLaunched(s, cwd), cwd) ? { plain: cwd } : {});

/** The launch backstop's answer while a restricted session's own repo/folder is not made yet — and it starts making it. */
function ownPlaceWait(s: { id: string }): string {
  const r = rrepo.readiness(s.id);
  return `not started yet: ${'error' in r ? r.error : 'pending' in r ? r.pending : 'its own repo or folder is ready — send it a message'}`;
}

export function launchSpec(s: { id: string; profile: SProfile; cwd?: string; metadata?: Record<string, any> }, built: Built, engineId: string): LaunchSpec {
  const sb = cfg.sandbox || ({ mode: 'docker' } as const);
  const root = resourceRoot();
  const base: Omit<LaunchSpec, 'argv' | 'env' | 'mounts'> = {
    v: 1,
    sessionId: s.id,
    name: containerName(s.id),
    image: image(),
    infra: infraSpec(),
    user: userSpec(),
    cwd: built.cwd,
    forwardPort: hostPort(),
    limits: { memory: sb.memory || '4g', cpus: sb.cpus || '2', pids: Number(sb.pids) || 1024 },
  };
  // Container paths are POSIX and identical to the host's: a Windows host needs pathMap first (docs/SANDBOX.md).
  if (isWin && !(sb.pathMap || []).length) return { ...base, argv: [], env: {}, mounts: [], error: 'the sandbox on a Windows host needs sandbox.pathMap (docs/SANDBOX.md § Platforms)' };
  // backstop: a restricted engine never starts in a repo that is not solely its own (lib/restricted-repo.ts)
  const bad = rrepo.placeError(s) || rrepo.placeError(asLaunched(s, built.cwd));
  if (bad) return { ...base, argv: [], env: {}, mounts: [], error: bad };
  if (rrepo.needsOwnPlace(s) || rrepo.needsOwnPlace(asLaunched(s, built.cwd))) return { ...base, argv: [], env: {}, mounts: [], error: ownPlaceWait(s) };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(built.env)) if (v !== undefined && !DROP_ENV.includes(k)) env[k] = String(v);
  const workAreas = [cfg.reposDir, path.join(ARIGAMI_DIR, 'workspace'), path.join(ARIGAMI_DIR, 'repos'), path.join(ARIGAMI_DIR, 'worktrees')].filter(Boolean).map((p) => path.resolve(p));
  // The session's own codex home: a host-made copy, never the host's codex home itself. A one-shot's
  // throwaway home (lib/oneshot.ts, a fresh dir the host never reads back) keeps the planMounts path below.
  const ephemeral: string[] = [];
  const held: Record<string, string> = {};
  const extraMounts: Mount[] = [];
  let extraRo: string[] = [];
  if (engineId === 'codex' && env.CODEX_HOME && path.resolve(env.CODEX_HOME) === path.join(ARIGAMI_DIR, 'codex', s.id)) {
    const c = restrictedCodexHome(s.id, env.CODEX_HOME);
    if (c.error) return { ...base, argv: [], env: {}, mounts: [], error: c.error };
    env.CODEX_HOME = c.dir;
    extraMounts.push({ host: c.dir, target: c.dir, ro: false });
    extraRo = c.skillTargets;
    if (c.staged) ephemeral.push(c.staged);
    Object.assign(held, c.held);
  }
  // not started after all: its hold goes, and the login with it unless another run has it
  const refuse = (error: string): LaunchSpec => { for (const [f, h] of Object.entries(held)) releaseHeld(f, h); return { ...base, argv: [], env: {}, mounts: [], error }; };
  const plan = planMounts({ sessionId: s.id, cwd: built.cwd, args: built.args, env, root, arigamiDir: ARIGAMI_DIR, home: HOME, workAreas, extraRo, place: rrepo.placeOf(asLaunched(s, built.cwd)) || undefined, objectsRo: rrepo.objectsOf(s) }, realFs);
  if (plan.refused) return refuse(plan.refused);
  // Only this engine's own credential: the other engine's env key never enters the container.
  const keepCred = ENGINE_ENV_CREDENTIALS[engineId] || [];
  for (const k of ALL_ENV_CREDENTIALS) if (!keepCred.includes(k)) delete env[k];
  if (engineId === 'codex' && plan.codexAuth) {
    const staged = stageCodexAuth(s.id, plan.codexAuth.source);
    if (!staged) return refuse(`the codex login (${plan.codexAuth.source}) is unreadable or has no token — sign codex in again`);
    ephemeral.push(staged);
    extraMounts.push({ host: staged, target: plan.codexAuth.target, ro: true });
  }
  extraMounts.push(...hiddenSkills(s.profile as SessionProfile, plan.mounts));
  // Real host-owned chain, no session-planted symlink in any component: home and its parents are verified/rebuilt.
  const home = ensureDirChain(SANDBOX_DIR(), ['sessions', s.id, 'home']);
  seedGitIdentity(home);
  writePolicy(s.id, s.profile);
  const secret = secretOf(egressKey(), s.id);
  const cred = `${encodeURIComponent(s.id)}:${secret}`;
  const proxy = `http://${cred}@${infra.PROXY_ALIAS}:${infra.PROXY_PORT}`;
  Object.assign(env, {
    HOME: home,
    PATH: `${home}/.local/bin:${home}/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    USER: 'sandbox',
    SHELL: '/bin/bash',
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    ARIGAMI_SANDBOX: 'docker',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  const engine = sb.engines?.[engineId] || engineId;
  let args = built.args;
  if (s.profile.desktop === 'own' || s.profile.desktop === 'shared') {
    // its own browser, inside this container (a sandbox has no other: the host's browser/screen tools are denied)
    const conf = path.join(home, '.arigami-browser.json');
    const out = env.TMPDIR ? path.join(env.TMPDIR, 'browser') : path.join(home, 'browser');
    safeWriteFile(home, '.arigami-browser.json', JSON.stringify(ownBrowserConfig({ server: `http://${infra.PROXY_ALIAS}:${infra.PROXY_PORT}`, username: s.id, password: secret }, out)), 0o600);
    args = withOwnBrowser(engineId, args, env, conf);
  }
  return {
    ...base,
    argv: [engine, ...args],
    env,
    mounts: [...plan.mounts, ...extraMounts].map((m) => ({ source: daemonPath(m.host), target: m.target, ro: m.ro })),
    ...(ephemeral.length ? { ephemeral } : {}), ...(Object.keys(held).length ? { held } : {}),
  };
}

// ---- sidecar mode (a sandbox container in the host's own pod) ------------------------------------------------------
//
// The pod (Helm chart `isolation.sandbox`) has a `sandbox` container next to the host's: no secrets, no sudo, a
// different primary group that the pod's packet filter lets reach only the host's API port and the egress proxy on
// the pod's loopback, and only cfg.sandbox.workRoots of the shared disk (plus the per-session HOMEs under
// $ARIGAMI_DIR/sandbox/sessions). Its agent (docker/sandbox/sidecar-agent.ts) starts the engine there; the host's
// launcher (sandbox-sidecar-launch.ts) relays the engine's stdio. Same rules as a container per session: the
// restricted env, this engine's credential only, a per-session HOME and TMPDIR, the egress policy of its profile.

/** This host's own (pod) interface addresses — what a sidecar sandbox reaches as "itself". */
export function ownAddresses(ifaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) for (const a of list || []) if (!a.internal && a.family === 'IPv4') out.push(a.address);
  return [...new Set(out)];
}

/** The shared work root (cfg.sandbox.workRoots) a folder is in, or null. */
export function workRootOf(dir: string, roots: string[] = cfg.sandbox?.workRoots || []): string | null {
  let real = dir;
  try { real = fs.realpathSync(dir); } catch {}
  return roots.map((r) => path.resolve(r)).find((r) => within(real, r)) || null;
}

const SIDECAR_LAUNCHER = () => path.join(resourceRoot(), 'server', 'lib', 'sandbox-sidecar-launch.ts');

/** Why a restricted session's folder cannot run in the sidecar (it is not inside a shared work root), or null. */
export function sidecarCwdError(cwd: string, roots: string[], guard: { home: string; arigamiDir: string; root: string }, fsx: Pick<PlanFs, 'realpath' | 'git'> = realFs): string | null {
  if (!roots.length) return 'the sandbox sidecar has no shared work roots (sandbox.workRoots)';
  const real = fsx.realpath(cwd) || cwd;
  const g = fsx.git(real);
  for (const p of [real, g?.top, g?.common].filter(Boolean) as string[]) {
    if (!roots.some((r) => within(p, r))) return `${p} is not in a folder the sandbox shares (${roots.join(', ')}). Give the session a project folder there.`;
    for (const d of [guard.home, guard.arigamiDir, guard.root]) if (covers(p, d)) return `${p} would expose ${d}`;
  }
  return null;
}

/** codex in the sidecar: its own CODEX_HOME under the session's sandbox dir, with the config and a staged login. */
/** Copy a plugin / skill dir: no link that leads out of it, no .git, caches or dotenv files, no special files. */
function copyTree(src: string, dest: string, skip: string[] = []): void {
  const top = fs.realpathSync(src);
  fs.cpSync(top, dest, { // host-only: from a host plugin dir into the host-only build dir
    recursive: true,
    verbatimSymlinks: true,
    filter: (from) => {
      const name = path.basename(from);
      if (from !== top && (name === '.git' || name === '.cache' || /^\.env(\..*)?$/.test(name) || (path.dirname(from) === top && skip.includes(name)))) return false;
      const st = fs.lstatSync(from);
      if (!st.isSymbolicLink()) return st.isDirectory() || st.isFile();
      try { return within(fs.realpathSync(from), top) && !path.isAbsolute(fs.readlinkSync(from)); } catch { return false; }
    },
  });
}

interface Copies { of(skills: string): string; plugin(dir: string): string; place(): void }

/**
 * sidecar: the session's own copies of the plugins its argv names and of the skills its profile lets it use — the pod has
 * no other (the chart covers the image's skills). Made where no session can reach and moved in whole, under a name of
 * their own: a session in the pod can write under sandbox/sessions, so the host never writes file by file there.
 */
function sessionCopies(p: SessionProfile, sessDir: string, label: string): Copies {
  const id = `${label}-${crypto.randomBytes(6).toString('hex')}`;
  const build = path.join(SANDBOX_DIR(), 'build', id);
  const final = path.join(sessDir, id);
  fs.mkdirSync(build, { recursive: true, mode: 0o700 });
  const made = new Map<string, string>();
  const ownSkills = [path.join(ARIGAMI_DIR, 'skills'), path.join(ARIGAMI_DIR, 'user', 'skills')].flatMap((d) => { try { return [fs.realpathSync(d)]; } catch { return []; } });
  const of = (dir: string): string => {
    const src = fs.realpathSync(dir);
    const have = made.get(src);
    if (have) return path.join(final, have);
    const rel = `skills-${made.size}`;
    made.set(src, rel);
    fs.mkdirSync(path.join(build, rel), { mode: 0o700 });
    for (const e of fs.readdirSync(src, { withFileTypes: true }))
      if (e.isDirectory() && (e.name.startsWith('_') || skillAllowed(p, e.name))) copyTree(path.join(src, e.name), path.join(build, rel, e.name));
    return path.join(final, rel);
  };
  let n = 0;
  return {
    of,
    plugin(dir) {
      const rel = `plugin-${n++}`;
      const dest = path.join(build, rel);
      fs.mkdirSync(dest, { mode: 0o700 });
      // Arigami's own root, or an extension's: only the plugin's parts, never what else lives there
      const parts = path.resolve(dir) === path.resolve(resourceRoot()) || fs.existsSync(path.join(dir, 'manifest.json'));
      if (!parts) copyTree(dir, dest, ['skills']);
      else for (const sub of ['.claude-plugin', 'commands', 'agents', 'hooks']) if (fs.existsSync(path.join(dir, sub)) && within(fs.realpathSync(path.join(dir, sub)), fs.realpathSync(dir))) copyTree(path.join(dir, sub), path.join(dest, sub));
      const skills = path.join(dir, 'skills');
      if (fs.existsSync(skills) && (within(fs.realpathSync(skills), fs.realpathSync(dir)) || ownSkills.includes(fs.realpathSync(skills)))) fs.symlinkSync(of(skills), path.join(dest, 'skills')); // host-only: inside the host-only build dir
      return path.join(final, rel);
    },
    place() {
      for (const old of fs.readdirSync(sessDir)) if (old.startsWith(`${label}-`)) fs.rmSync(path.join(sessDir, old), { recursive: true, force: true }); // session-io: a child of a dir ensureDirChain just verified
      fs.renameSync(build, final); // session-io: the whole copy moves in at once; its parent was just verified by ensureDirChain
    },
  };
}

/** The engine's argv and env on those copies: claude's plugin dirs, the skill dirs named in the env. */
function onCopies(copies: Copies, args: string[], env: Record<string, string>): string[] {
  const out = args.map((a, i) => (args[i - 1] === '--plugin-dir' && fs.existsSync(a) ? copies.plugin(a) : a));
  for (const k of ['ARIGAMI_SKILLS', 'ARIGAMI_USER_SKILLS']) if (env[k] && fs.existsSync(env[k])) env[k] = copies.of(env[k]);
  return out;
}

/** Where a restricted codex session's own CODEX_HOME lives (a host-made copy; both sandbox modes). */
export const sandboxCodexHome = (sessionId: string): string => path.join(SANDBOX_DIR(), 'sessions', sessionId, 'codex');

/**
 * A restricted codex session's own CODEX_HOME: a COPY the host makes from its host-only codex home (plain files, the
 * skills links, a minimal login). The host's own codex home is never mounted into a sandbox — before this, docker mode
 * mounted it read-write, so a session could make the host write through a link in it, get a `.credentials.json`
 * copied back over the owner's shared codex MCP credential store, and plant a fifo where the host reads the
 * rollout. Nothing is ever copied back from here. `copies` (sidecar): skills come from the session's own copies;
 * without it (docker) the skills links keep their host targets, which the caller mounts read-only (`skillTargets`).
 */
function restrictedCodexHome(sessionId: string, hostCodexHome: string | undefined, run?: string, copies?: Copies): { dir: string; staged?: string; held?: Record<string, string>; error?: string; skillTargets: string[] } {
  // Verified host-owned chain, no session-planted symlink in any component, and every file written O_NOFOLLOW — so a
  // session cannot make the host overwrite a host file via a planted config.toml/auth.json link (b2/b3).
  const dir = ensureDirChain(SANDBOX_DIR(), ['sessions', sessionId, ...(run ? ['oneshot', run] : ['codex'])]);
  const skillTargets: string[] = [];
  let source: string | null = null;
  if (hostCodexHome && fs.existsSync(hostCodexHome)) {
    for (const e of fs.readdirSync(hostCodexHome, { withFileTypes: true })) {
      const from = path.join(hostCodexHome, e.name);
      if (e.name === 'auth.json') { try { source = fs.realpathSync(from); } catch {} continue; }
      // the host's config for this session (MCP servers, model, …): plain files only, refreshed at every launch
      if (e.isFile()) try { safeWriteFile(dir, e.name, fs.readFileSync(from)); } catch {} // host-only: reads `from`, the host's own codex home
      if (e.name === 'skills') {
        const skillsDir = ensureDirChain(dir, ['skills']);
        for (const ns of fs.readdirSync(from)) {
          const link = path.join(from, ns);
          if (!fs.lstatSync(link).isSymbolicLink() || !fs.existsSync(link)) continue;
          const target = copies ? copies.of(link) : fs.realpathSync(link);
          if (!copies) skillTargets.push(target);
          try { fs.rmSync(path.join(skillsDir, ns), { recursive: true, force: true }); } catch {} // session-io: a child of a dir ensureDirChain just verified
          fs.symlinkSync(target, path.join(skillsDir, ns)); // session-io: a link the host creates in a dir it just verified (ensureDirChain), after removing what was there
        }
      }
    }
  }
  if (!source) return { dir, skillTargets };
  const staged = stageCodexAuth(sessionId, source);
  if (!staged) return { dir, skillTargets, error: `the codex login (${source}) is unreadable or has no token — sign codex in again` };
  // its launcher removes it when it ends; a restart's, and a one-shot's, next to it have the same file: the last one to end does
  const hold = takeHold(path.join(SANDBOX_DIR(), 'run'), run ? `${sessionId}.${run}` : sessionId), file = path.join(dir, 'auth.json');
  safeWriteFile(dir, 'auth.json', fs.readFileSync(staged), 0o400); // host-only: `staged` is under sandbox/sessions/<id>/cred, just written by the host
  fs.rmSync(staged, { force: true }); // host-only: the staged login, under the dir ensureDirChain made this call
  return { dir, skillTargets, staged: file, held: { [file]: hold } };
}

export function sidecarSpec(s: { id: string; profile: SProfile; cwd?: string; metadata?: Record<string, any> }, built: Built, engineId: string, run?: string): import('./sandbox-sidecar-launch.js').SidecarSpec {
  const base = { v: 1 as const, sessionId: s.id, agent: SIDECAR_AGENT(), cwd: built.cwd };
  const shared = sharedSidecarRefusal(); // the backstop: nothing that reached this far starts either
  if (shared) return { ...base, argv: [], env: {}, error: shared };
  const bad = rrepo.placeError(s) || rrepo.placeError(asLaunched(s, built.cwd));
  if (bad) return { ...base, argv: [], env: {}, error: bad };
  const roots = (cfg.sandbox?.workRoots || []).map((r) => path.resolve(r));
  const why = sidecarCwdError(built.cwd, roots, { home: HOME, arigamiDir: ARIGAMI_DIR, root: resourceRoot() });
  if (rrepo.needsOwnPlace(s) || rrepo.needsOwnPlace(asLaunched(s, built.cwd))) return { ...base, argv: [], env: {}, error: ownPlaceWait(s) + (why ? ` (${why})` : '') };
  if (why) return { ...base, argv: [], env: {}, error: `the session's folder cannot be used in its sandbox: ${why}` };
  // a user of its own (sandbox.sessionUsers): its id, and an ancestor's group when it works in that one's folder
  const user = sidecarUser(s.id, built.cwd, Number(s.metadata?.port) > 0, Number(s.metadata?.port) || undefined);
  if (user && 'error' in user) return { ...base, argv: [], env: {}, error: `restricted session not started: ${user.error}` };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(built.env)) if (v !== undefined && !DROP_ENV.includes(k)) env[k] = String(v);
  const keepCred = ENGINE_ENV_CREDENTIALS[engineId] || [];
  for (const k of ALL_ENV_CREDENTIALS) if (!keepCred.includes(k)) delete env[k];
  const sessDir = ensureDirChain(SANDBOX_DIR(), ['sessions', s.id]);
  const home = ensureDirChain(sessDir, ['home']);
  const tmp = ensureDirChain(sessDir, ['tmp']);
  seedGitIdentity(home);
  const ephemeral: string[] = [];
  const held: Record<string, string> = {};
  const copies = sessionCopies(s.profile as SessionProfile, run ? path.join(sessDir, 'oneshot') : sessDir, run ? `${run}-plugins` : 'plugins');
  if (run) {
    const old = ensureDirChain(sessDir, ['oneshot']); // a planted link is replaced, never followed
    // what earlier one-shots left (none runs longer than 5 minutes)
    for (const e of fs.readdirSync(old)) if (Date.now() - fs.lstatSync(path.join(old, e)).mtimeMs > 15 * 60_000) safeRemove(old, [e]);
  }
  let args = onCopies(copies, built.args, env);
  if (engineId === 'codex') {
    const c = restrictedCodexHome(s.id, env.CODEX_HOME, run, copies);
    if (c.error) return { ...base, argv: [], env: {}, error: c.error };
    env.CODEX_HOME = c.dir;
    if (c.staged) ephemeral.push(c.staged);
    Object.assign(held, c.held);
  } else delete env.CODEX_HOME;
  copies.place();
  writePolicy(s.id, s.profile);
  const secret = secretOf(egressKey(), s.id);
  const cred = `${encodeURIComponent(s.id)}:${secret}`;
  const proxy = `http://${cred}@${SIDECAR_EGRESS()}`;
  // Its own addresses go direct, never through the proxy: loopback and this pod's own interface addresses (the sandbox
  // shares the pod's network) — so `vite --host 0.0.0.0`'s "Network" URL works like localhost. No other private range
  // is added; the pod's packet filter still allows only its own server ports there (sandbox.serverPorts).
  const direct = ['localhost', '127.0.0.1', '::1', ...ownAddresses()];
  Object.assign(env, {
    HOME: home,
    TMPDIR: tmp,
    PATH: `${home}/.local/bin:${home}/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    USER: 'sandbox',
    SHELL: '/bin/bash',
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    NO_PROXY: direct.join(','), no_proxy: direct.join(','),
    ARIGAMI_SANDBOX: 'sidecar',
    ...(run ? { ARIGAMI_SANDBOX_RUN: run } : {}),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  // Its own browser (desktop "own"/"shared"), exactly as in a container per session: Playwright MCP + a headless
  // browser inside the sandbox, every request through the egress proxy with this session's credentials. The sidecar
  // runs the host's image, so the browser is the image's own (CHROME_BIN), not the sandbox image's /usr/bin/chromium.
  if (s.profile.desktop === 'own' || s.profile.desktop === 'shared') {
    const conf = path.join(home, '.arigami-browser.json');
    let chrome = CHROMIUM;
    if (process.env.CHROME_BIN) try { chrome = fs.realpathSync(process.env.CHROME_BIN); } catch { chrome = process.env.CHROME_BIN; }
    safeWriteFile(home, '.arigami-browser.json', JSON.stringify(ownBrowserConfig({ server: `http://${SIDECAR_EGRESS()}`, username: s.id, password: secret }, path.join(tmp, 'browser'), chrome, direct)), 0o600);
    args = withOwnBrowser(engineId, args, env, conf);
  }
  // The engine binary: cfg.sandbox.engines, else the file the driver resolved, by its REAL path (an engine the host
  // installed in its home is a symlink into a versions dir the chart shares read-only — isolation.sandbox.engineDirs).
  let bin = cfg.sandbox?.engines?.[engineId] || built.bin;
  if (!cfg.sandbox?.engines?.[engineId]) try { bin = fs.realpathSync(built.bin); } catch {}
  // what the host made for it (its dir, HOME, TMPDIR, copies, codex home, staged login) becomes its group's; the walk stops at
  // what the session made itself, which is its own already
  // (in the pod the sandbox sees only sandbox/sessions, mounted; on one file system its parent must let it pass too)
  if (user) { passThrough(SANDBOX_DIR()); passThrough(path.dirname(sessDir)); grantTree(sessDir, user.id, { recursive: true }); }
  return { ...base, argv: [bin, ...args], env, ...(user ? { user } : {}), ...(ephemeral.length ? { ephemeral } : {}), ...(Object.keys(held).length ? { held } : {}) };
}

function wrapSidecar(s: { id: string; profile: SProfile; cwd?: string; metadata?: Record<string, any> }, built: Built, engineId: string, run?: string): Built {
  const spec = sidecarSpec(s, built, engineId, run);
  // the work roots are tainted as a whole (lib/taint.ts); record its own tree and dir too, so they stay known if the
  // configuration changes
  if (!spec.error) recordWritten(s, [locateRepo(built.cwd)?.top || built.cwd, path.join(SANDBOX_DIR(), 'sessions', s.id)], 'sidecar sandbox', plainStart(s, built.cwd));
  const dir = path.join(SANDBOX_DIR(), 'run');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, `${s.id}.${crypto.randomBytes(4).toString('hex')}.json`);
  fs.writeFileSync(f, JSON.stringify(spec), { mode: 0o600 }); // host-only: sandbox/run
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k]!;
  return { bin: process.execPath, args: [SIDECAR_LAUNCHER(), f], env, cwd: SANDBOX_DIR() };
}

// ---- running a host-side command IN a restricted session's sandbox ------------------------------------------------
//
// The host must never run `git` (or `bun install`, or any command) in a RESTRICTED session's work tree on the host:
// that tree's own `.git/config` / hooks / filters / `package.json` scripts would then execute as the host, with the
// host's whole environment (a full sandbox escape — reproduced via core.fsmonitor, a checkout hook, a preinstall
// script). Instead the host runs it in the session's own sandbox, where that same config/hook runs harmlessly —
// confined, no host env, no secrets. This is not a block-list (which misses filters/textconv/diff.external/
// sshCommand/include.path/attributes…): the session's config really runs, just inside its box.
//
// Engine-agnostic and mode-agnostic:
//   - sidecar: the confined agent already runs commands in the work roots on the pod loopback — reuse it.
//   - docker:  a throwaway `docker run` on the same image, network-less, with only this tree mounted rw.
// A Full session, or the sandbox off, is never routed here (the caller returns null → the host runs it exactly as
// before).

export interface ExecResult { code: number; out: string; err: string; unavailable?: string }

/**
 * Env a host-initiated command gets inside the sandbox: plumbing only, no host secret. For a command that needs the
 * network (a `bun install`), the session's OWN egress proxy — its allowlist + deny log apply, exactly as for the engine
 * — so an install reaches only what the profile's `egress` permits (e.g. the npm registry). git needs no network.
 */
function execEnv(id: string, home: string, needsNet: boolean): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: home,
    LANG: process.env.LANG || 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
  };
  if (needsNet && id !== '_exec') {
    // The session's egress policy file already exists (written at its launch); we only need its proxy credential. We
    // never rewrite the policy here — that would drop the session's own `egress`.
    const cred = `${encodeURIComponent(id)}:${secretOf(egressKey(), id)}`;
    const proxy = sidecarMode() ? `http://${cred}@${SIDECAR_EGRESS()}` : `http://${cred}@${infra.PROXY_ALIAS}:${infra.PROXY_PORT}`;
    Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy });
  }
  return env;
}

/** Connect to the sidecar agent, retrying briefly while it is still coming up (pod start ordering). */
function connectAgent(host: string, port: number, deadline: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, host);
      sock.once('connect', () => resolve(sock));
      sock.once('error', (e) => {
        sock.destroy();
        if (Date.now() < deadline) setTimeout(tryOnce, 100);
        else reject(e);
      });
    };
    tryOnce();
  });
}

/** Run `argv` in `cwd` inside the pod's sandbox sidecar (via its agent), returning the collected output. */
async function sidecarExec(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number, user?: SidecarUser): Promise<ExecResult> {
  const [host, port] = SIDECAR_AGENT().split(':');
  let sock: net.Socket;
  try { sock = await connectAgent(host, Number(port), Date.now() + 3000); }
  catch (e) { const why = `sandbox agent unreachable: ${(e as Error).message}`; return { code: 1, out: '', err: why, unavailable: why }; }
  return new Promise((resolve) => {
    const reader = new FrameReader();
    const out: Buffer[] = [], errs: Buffer[] = [];
    let size = 0, note = '', code = 1;
    // bytes until the end: a character split over two frames stays whole
    const done = () => { try { sock.destroy(); } catch {} const e = Buffer.concat(errs).toString('utf8'); resolve({ code: note ? (code || 1) : code, out: note.includes('output') ? '' : Buffer.concat(out).toString('utf8'), err: note ? `${e}\n[sandbox exec: ${note}]` : e, ...(note ? { unavailable: `sandbox exec: ${note}` } : {}) }); };
    const t = setTimeout(() => { note = 'timed out'; code = 1; done(); }, timeoutMs);
    sock.write(JSON.stringify({ argv, env, cwd, ...(user ? { user } : {}) }) + '\n');
    sock.write(encodeFrame(FRAME.STDIN_END, ''));
    sock.on('data', (d: Buffer) => {
      if (note) return;
      if ((size += d.length) > MAX_OUT) { note = `too much output (over ${MAX_OUT >> 20} MB)`; code = 1; clearTimeout(t); done(); return; }
      reader.push(d);
      for (const f of reader.drain()) {
        if (f.type === FRAME.STDOUT) out.push(Buffer.from(f.payload));
        else if (f.type === FRAME.STDERR || f.type === FRAME.ERROR) errs.push(Buffer.from(f.payload));
        else if (f.type === FRAME.EXIT) { try { code = JSON.parse(f.payload.toString('utf8')).code ?? 1; } catch { code = 1; } }
      }
    });
    sock.on('close', () => { clearTimeout(t); done(); });
    sock.on('error', () => { clearTimeout(t); done(); });
  });
}

/**
 * May a host-initiated exec in a restricted session's tree mount `dir`? It must be real work-area, never a host secret
 * store. A session's `.git` file can point `--git-common-dir` anywhere (locateRepo trusts the on-disk pointer), so an
 * attacker could otherwise widen the throwaway container's mounts to $ARIGAMI_DIR / the home / the checkout — refuse.
 */
export function execMountAllowed(dir: string): boolean {
  const workAreas = [cfg.reposDir, path.join(ARIGAMI_DIR, 'workspace'), path.join(ARIGAMI_DIR, 'repos'), path.join(ARIGAMI_DIR, 'worktrees'), ...(cfg.sandbox?.workRoots || [])]
    .filter(Boolean).map((p) => path.resolve(p as string));
  for (const prot of [HOME, ARIGAMI_DIR, resourceRoot()]) if (within(prot, dir)) return false; // dir is an ancestor of a protected dir
  if (within(dir, ARIGAMI_DIR) && !workAreas.some((w) => within(dir, w))) return false; // inside the state dir, outside the work areas
  return true;
}

/** Run `argv` in `cwd` in a throwaway container (docker mode): same image, only this tree + extras; network only if asked. */
// ── warm exec containers (docker mode) ─────────────────────────────────────────────────────────────────────────────
// A throwaway `docker run` per host git call costs a container start each time (the Changes tab makes several). One
// container per (session, mount set) stays up between calls instead — `sleep` under --init (git's children are
// reaped), at most an hour, `--rm` — and each call is a `docker exec` with that call's env. Same image, user, caps, limits, no network and
// the SAME mounts as the throwaway it replaces, so it reaches nothing more; it only ever serves the one session whose
// tree it mounts (anything a call leaves running there is that session's own). Removed after idle, on a timeout, when
// its session is reaped, when the host exits, and at boot. An install (network) stays a throwaway. ARIGAMI_SANDBOX_EXEC_WARM=0: off.
interface Warm { name: string; timer: ReturnType<typeof setTimeout> | null; until: number; inflight: number; doomed: boolean }
const warm = new Map<string, Warm>();
const starting = new Map<string, Promise<Warm | null>>();
/** Throwaways running now: the host going down takes them along. */
const running = new Set<string>();
const warmIdleMs = (): number => Number(process.env.ARIGAMI_SANDBOX_EXEC_IDLE_MS) || 300_000;
// A warm container lives at most this long (`--rm`, `sleep <s>`): one a dead host left behind goes by itself.
const WARM_MAX_S = 3600;
let exitHook = false;
/** This docker refuses `exec` (a docker gate, docs/SANDBOX.md): no warm containers on this host. */
let noExec = false;
const warmOn = (): boolean => process.env.ARIGAMI_SANDBOX_EXEC_WARM !== '0';
const EXEC_FLAGS = (): string[] => ['--user', userSpec(), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--pids-limit', '512', '--memory', '1g', '--cpus', cfg.sandbox?.cpus || '2', '--label', 'arigami.sandbox=1', '--label', `arigami.sandbox.instance=${instanceTag()}`,
  '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m'];
const execPrefix = (sessionId: string): string => `${prefix()}-exec-${sessionId.replace(/[^A-Za-z0-9_.-]/g, '_')}-`;
const execName = (sessionId: string): string => `${execPrefix(sessionId)}${crypto.randomBytes(6).toString('hex')}`;
const rmContainer = (name: string): Promise<unknown> => dockerRun(['rm', '-f', name], 20_000);

/** The most a host-started run may answer (a diff of a huge change still fits); beyond it the run ends with a reason. */
const MAX_OUT = 256 * 1024 * 1024;
interface Ran extends ExecResult { failed?: 'timeout' | 'output' | 'spawn' }

/** One docker CLI call, without blocking the host: output as bytes until the end (byte-exact), capped, timed. */
function dockerRun(args: string[], timeoutMs: number): Promise<Ran> {
  if (!exitHook) { // the host going down (orderly) takes its containers with it
    exitHook = true;
    // blocking on purpose: nothing async runs in an exit hook, and the host is done serving. One call, so one limit.
    process.on('exit', () => { const all = [...[...warm.values()].map((w) => w.name), ...running]; if (all.length) spawnSync(dockerBin(), ['rm', '-f', ...all], { timeout: 20_000, killSignal: 'SIGKILL', stdio: 'ignore' }); });
  }
  return new Promise((resolve) => {
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0, failed: Ran['failed'];
    const p = spawn(dockerBin(), args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    // killed, and its answer is final at once: what it left behind may hold the pipes open for good
    const stop = (f: Ran['failed']) => { if (failed) return; failed = f; p.kill('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); end(1); };
    const t = setTimeout(() => stop('timeout'), timeoutMs);
    const take = (to: Buffer[]) => (d: Buffer) => {
      if (size + d.length > MAX_OUT) { stop('output'); return; }
      size += d.length;
      to.push(d);
    };
    p.stdout.on('data', take(out));
    p.stderr.on('data', take(err));
    const end = (code: number, why = '') => {
      clearTimeout(t);
      const note = failed === 'timeout' ? 'timed out' : failed === 'output' ? `too much output (over ${MAX_OUT >> 20} MB)` : why;
      const e = Buffer.concat(err).toString('utf8');
      resolve({ code: failed === 'timeout' ? 124 : failed ? 1 : code, out: failed === 'output' ? '' : Buffer.concat(out).toString('utf8'), err: note ? `${e}${e && !e.endsWith('\n') ? '\n' : ''}[sandbox exec: ${note}]` : e, ...(failed ? { failed, unavailable: `sandbox exec: ${note || failed}` } : {}) });
    };
    p.on('error', (e) => { failed ??= 'spawn'; end(127, e.message); });
    p.on('close', (code) => end(code ?? 1));
  });
}

/** Out of use: no new call gets it; removed now, or by the last call still in it. */
function dropWarm(key: string): void {
  const w = warm.get(key);
  if (!w) return;
  warm.delete(key);
  if (w.timer) clearTimeout(w.timer);
  if (w.inflight) w.doomed = true;
  else void rmContainer(w.name);
}

/** Remove a session's warm exec containers (its session is reaped / deleted), one still starting included. */
export async function stopWarmExec(sessionId: string): Promise<void> {
  const mine = (k: string) => k.startsWith(`${sessionId}\0`);
  for (const [k, s] of starting) if (mine(k)) void s.then(() => dropWarm(k));
  const gone = [...warm].filter(([k]) => mine(k));
  for (const [k, w] of gone) { warm.delete(k); w.doomed = true; if (w.timer) clearTimeout(w.timer); }
  const runs = [...running].filter((n) => n.startsWith(execPrefix(sessionId)));
  await Promise.all([...gone.map(([, w]) => w.name), ...runs].map(rmContainer));
}

/**
 * The session's own containers (its engine, its one-shots) are gone when this returns: the launcher that ends with it only asks
 * docker to. False: docker says one is still there, or does not say.
 */
export async function stopSessionContainers(sessionId: string): Promise<boolean> {
  if (!enabled() || sidecarMode()) return true;
  const mine = async (): Promise<string[] | null> => {
    const r = await infra.dockerAsync(dockerBin(), ['ps', '-a', '-q', '--filter', `label=arigami.sandbox.instance=${instanceTag()}`, '--filter', `label=arigami.session=${sessionId}`], 20_000);
    return r.code === 0 ? r.out.split(/\s+/).filter(Boolean) : null; // an error is not "none"
  };
  const ids = await mine();
  if (!ids?.length) return !!ids;
  await infra.removeContainers(dockerBin(), ids);
  return (await mine())?.length === 0;
}

/** Exec containers a previous run of this instance left (by label), warm and throwaway — all orphans at boot. */
export async function removeWarmLeftovers(): Promise<number> {
  const spec = { docker: dockerBin(), tag: instanceTag() };
  const ids = [...await infra.containersOf(spec, 'exec-warm'), ...await infra.containersOf(spec, 'exec')];
  await infra.removeContainers(spec.docker, ids);
  return ids.length;
}

async function startWarm(key: string, sessionId: string, mounts: string[]): Promise<Warm | null> {
  const name = execName(sessionId), until = Date.now() + WARM_MAX_S * 1000;
  const r = await dockerRun(['run', '-d', '--rm', '--init', '--name', name, '--network', 'none', ...EXEC_FLAGS(),
    '--label', 'arigami.sandbox.role=exec-warm', '--label', `arigami.sandbox.session=${sessionId}`,
    ...mounts, '--entrypoint', 'sleep', image(), String(WARM_MAX_S)], 60_000);
  if (r.code !== 0) { await rmContainer(name); return null; }
  const w: Warm = { name, timer: null, until, inflight: 0, doomed: false };
  warm.set(key, w);
  return w;
}

/** Run argv in this session's warm container (started on first use); null → the caller runs a throwaway. */
async function warmExec(sessionId: string, mounts: string[], argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<ExecResult | null> {
  const key = `${sessionId}\0${mounts.join('\0')}`;
  if (timeoutMs + 10_000 > WARM_MAX_S * 1000 || noExec) return null; // a very long call, or no exec here: a throwaway
  let w: Warm | null | undefined = warm.get(key);
  // never start a call its container could outlive
  if (w && Date.now() + timeoutMs + 10_000 > w.until) { dropWarm(key); w = undefined; }
  if (!w) {
    let s = starting.get(key);
    if (!s) { s = startWarm(key, sessionId, mounts).finally(() => starting.delete(key)); starting.set(key, s); }
    w = await s;
    if (!w) return null;
  }
  if (w.timer) clearTimeout(w.timer);
  w.timer = null;
  w.inflight++;
  const r = await dockerRun(['exec', '-i', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--workdir', cwd, w.name, ...argv], timeoutMs);
  // the container went away under us (docker restarted, stopped, removed by hand): a throwaway answers instead, or says why it
  // cannot. What is written there may be the program's own words, so docker is asked: an exec of nothing that could say them. Not
  // for what git itself writes: a failed git call is the usual case, and docker does not start a line that way.
  let gone = false;
  if (!r.failed && r.code !== 0 && !r.out && r.err.trim() && !/^(fatal|error|warning|hint|usage): /.test(r.err)) {
    const probe = await dockerRun(['exec', '--workdir', '/', w.name, '/bin/true'], 15_000);
    gone = probe.code !== 0;
    if (gone && /exec is not allowed/.test(probe.err)) noExec = true;
  }
  w.inflight--;
  if (r.failed || gone) { if (warm.get(key) === w) warm.delete(key); w.doomed = true; } // the runaway goes with its container
  if (w.doomed) { if (!w.inflight) await rmContainer(w.name); }
  else if (!w.inflight) {
    const cur = w;
    cur.timer = setTimeout(() => { if (warm.get(key) === cur) dropWarm(key); }, warmIdleMs());
    cur.timer.unref?.();
  }
  return gone ? null : { code: r.code, out: r.out, err: r.err, ...(r.unavailable ? { unavailable: r.unavailable } : {}) };
}

async function dockerExec(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number, extraRw: string[], needsNet: boolean, extraRo: string[] = [], sessionId = ''): Promise<ExecResult> {
  await swept; // the boot's sweep takes every exec container of this instance
  const repo = locateRepo(cwd);
  const mounts: string[] = [];
  const seen = new Set<string>();
  // Only this session's own tree (and any named extra, e.g. a worktree target) — never a broad shared root, so the
  // throwaway container cannot read a sibling session's repo (no read from one session into another).
  // A folder of a session's is mounted as the whole the host recorded: a part of it could be swapped for a link before the
  // mount, and its .git may name any repo — what is outside that folder is not mounted.
  const given = taint.rootOf(cwd);
  if (taint.leadsOut(cwd)) { const why = `refused: ${cwd} leads out of the folder its session was given`; return { code: 1, out: '', err: why, unavailable: why }; } // swapped since routeRun looked
  // …and where only its git dir was written, that git dir's own `commondir` is its session's word as well
  const gitRoot = !given && repo && taint.isTainted(repo.gitDir, { recordedOnly: true }) ? taint.rootOf(repo.gitDir) || repo.gitDir : null;
  const common = repo && (!gitRoot || within(repo.commonDir, gitRoot)) ? repo.commonDir : gitRoot;
  const own = given ? [given] : [cwd, repo?.top || cwd, common];
  for (const [i, dir] of [...own, ...extraRw].filter(Boolean).entries()) {
    let realDir = dir as string;
    try { realDir = fs.realpathSync(dir as string); } catch { /* a not-yet-created worktree target: mount its path as given */ }
    if (!execMountAllowed(realDir)) {
      if (i === 0) { const why = `sandbox exec: cwd ${realDir} is not a work-area path`; return { code: 1, out: '', err: why, unavailable: why }; } // the cwd itself
      continue; // a .git pointer / extra that would widen the mounts beyond the session's tree — drop it
    }
    if (seen.has(realDir)) continue;
    seen.add(realDir);
    mounts.push('--mount', `type=bind,source=${daemonPath(realDir)},target=${realDir}`);
  }
  for (const dir of extraRo) {
    let realDir = dir;
    try { realDir = fs.realpathSync(dir); } catch { continue; }
    if (seen.has(realDir) || !execMountAllowed(realDir)) continue;
    seen.add(realDir);
    mounts.push('--mount', `type=bind,source=${daemonPath(realDir)},target=${realDir},readonly`);
  }
  if (!needsNet && sessionId && warmOn()) {
    const r = await warmExec(sessionId, mounts, argv, cwd, env, timeoutMs);
    if (r) return r;
  }
  // git needs no network (`--network none`). An install needs the egress proxy — same internal network and proxy as a
  // session's own container, so its allowlist/deny log apply; bring the networks + egress up first.
  let network = 'none';
  if (needsNet) {
    const spec = infraSpec();
    try { await infra.withLockAsync(spec.egressDir, async () => { await infra.ensureNetworksAsync(spec); await infra.ensureEgressAsync(spec); }); network = spec.internal; } catch { /* fall back to no network: an install will then fail closed, never on the host */ }
  }
  // the env by file (0600, gone once the container exists): an install's holds its proxy credential, and argv is everyone's
  const dir = path.join(SANDBOX_DIR(), 'run');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = execName(sessionId || '_exec'), envFile = path.join(dir, `${name}.env`), cidFile = path.join(dir, `${name}.cid`);
  fs.writeFileSync(envFile, Object.entries(env).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !/[\r\n]/.test(v)).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600, flag: 'wx' }); // host-only: sandbox/run is never mounted
  const drop = (f: string) => { try { fs.rmSync(f, { force: true }); } catch {} }; // host-only: sandbox/run
  const watch = setInterval(() => { if (fs.existsSync(cidFile)) { drop(envFile); clearInterval(watch); } }, 100);
  running.add(name);
  try {
    // byte-exact (dockerRun): the caller parses git's output byte for byte (`git status --porcelain` lines start with a space)
    const r = await dockerRun([
      'run', '--rm', '--name', name, '--cidfile', cidFile, '--env-file', envFile, '--network', network, ...EXEC_FLAGS(), '--label', 'arigami.sandbox.role=exec',
      ...mounts, '--workdir', cwd, '--entrypoint', argv[0], image(), ...argv.slice(1),
    ], timeoutMs);
    if (r.failed) await rmContainer(name); // killing the CLI does not stop the container
    // Not an answer of the program: docker made no container at all (no image, no daemon, a gate's refusal), so the words are
    // docker's own; or it made one and could not start it (125) — the words may be the program's then, which can end with 125 too.
    const none = r.code !== 0 && !r.out && !fs.existsSync(cidFile);
    const why = r.unavailable || (none ? r.err.trim().split('\n')[0].slice(0, 300) : '') || (none || (r.code === 125 && !r.out) ? 'docker could not start the container' : '');
    return { code: r.code, out: r.out, err: r.err, ...(why ? { unavailable: why } : {}) };
  } finally {
    clearInterval(watch);
    running.delete(name);
    drop(envFile); drop(cidFile);
  }
}

/**
 * Run a host-initiated command in the RESTRICTED session `s`'s sandbox (sidecar or docker). Caller guarantees `s` is
 * restricted + sandboxed and `cwd` is inside its tree. `extraRw`: extra dirs to expose (docker only; a sidecar already
 * shares the whole work root) — e.g. a `git worktree add` target. `needsNet`: give it the session's egress proxy (an
 * install); git gets no network. Never called for a Full session.
 */
export async function sandboxExec(s: { id: string }, argv: string[], cwd: string, opts: { timeoutMs?: number; extraRw?: string[]; extraRo?: string[]; needsNet?: boolean } = {}): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (sidecarMode()) {
    const who = execUser(s.id, cwd);
    if (who && 'error' in who) return { code: 1, out: '', err: who.error, unavailable: who.error };
    const id = who ? who.id : s.id;
    if (who) {
      try { grantTree(ensureDirChain(SANDBOX_DIR(), ['sessions', id, 'home']), who.user.id); grantTree(path.join(SANDBOX_DIR(), 'sessions', id), who.user.id); } catch {}
    }
    return sidecarExec(argv, cwd, execEnv(id, sessionHome(id), !!opts.needsNet && id === s.id), timeoutMs, who?.user);
  }
  const env = execEnv(s.id, sessionHome(s.id), !!opts.needsNet);
  return sidecarMode() ? sidecarExec(argv, cwd, env, timeoutMs) : dockerExec(argv, cwd, env, timeoutMs, opts.extraRw || [], !!opts.needsNet, opts.extraRo || [], s.id);
}

/**
 * Map `cwd` → the restricted+sandboxed session whose work tree contains it, for a host-initiated command. `sessions`
 * and `untildify` are injected at boot (server/index.ts) so this module stays free of a state import. Returns the
 * runner: null = run on the host unchanged (Full / unsandboxed, byte-identical).
 */
export interface SessionLite { id: string; profile?: unknown; cwd?: string; metadata?: Record<string, unknown> }
let sessionsOf: (() => SessionLite[]) | null = null;
let untildifyOf: ((p: string) => string) | null = null;
let chat: { running: (id: string) => boolean; say: (id: string, text: string) => void } | null = null;
export const setSandboxRunDeps = (sessions: () => SessionLite[], untildify: (p: string) => string, tell: typeof chat = null): void => { sessionsOf = sessions; untildifyOf = untildify; chat = tell; };

/**
 * Record what this launch gets read-write. A Full session RUNNING in such a folder keeps it, and is not stopped, but it is not
 * started there again (fullOnTaintedRefusal): both chats say so, once — when the folder becomes a written one. Neither line
 * names the other's title: it is that session's own text.
 */
function recordWritten(s: { id: string }, paths: string[], reason: string, extra: { plain?: string }): void {
  const full = chat && sessionsOf ? sessionsOf().filter((x) => !x.profile && x.id !== s.id && chat!.running(x.id) && !refusedFolder(x)) : [];
  taint.record(paths, s.id, reason, extra);
  const where = new Set<string>();
  for (const x of full) {
    const at = refusedFolder(x);
    if (!at) continue;
    where.add(at);
    chat!.say(x.id, `A restricted session (${s.id}) now writes in this session's folder, ${at}. This session keeps running, but it will not start here again until the owner opens it anyway.`);
  }
  if (where.size) chat!.say(s.id, `A Full session is running in a folder this restricted session now writes in (${[...where].join(', ')}). It keeps running, but it will not start there again until the owner opens it anyway.`);
}

/**
 * The restricted+sandboxed session whose work tree CONTAINS `cwd` (deepest match), or null. Containment is the routing
 * trigger: a Full session's checkout (e.g. a merge target) is never matched, so it runs on the host unchanged.
 */
export function restrictedSessionForPath(cwd: string, sessions: SessionLite[], untildify: (p: string) => string): SessionLite | null {
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  let best: { s: SessionLite; len: number } | null = null;
  for (const s of sessions) {
    if (!s.profile) continue;
    for (const r of [s.metadata?.worktree, s.cwd]) {
      if (typeof r !== 'string' || !r) continue;
      let rr = untildify(r) || r;
      if (taint.leadsOut(rr)) continue; // swapped for a link: what it leads to is not this session's
      try { rr = fs.realpathSync(rr); } catch {}
      if ((real === rr || real.startsWith(rr + path.sep)) && (!best || rr.length > best.len)) best = { s, len: rr.length };
    }
  }
  return best ? best.s : null;
}

/** A restricted session on the SAME git repo as `cwd` (its master) — used ONLY for the egress identity of a work-root
 *  path with no containing session (a child worktree being provisioned), never as a routing trigger. */
function sameRepoSession(cwd: string, sessions: SessionLite[], untildify: (p: string) => string): SessionLite | null {
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch {}
  const common = locateRepo(real)?.commonDir;
  if (!common) return null;
  for (const s of sessions) {
    if (!s.profile) continue;
    for (const r of [s.metadata?.worktree, s.cwd]) {
      if (typeof r !== 'string' || !r) continue;
      let rr = untildify(r) || r;
      try { rr = fs.realpathSync(rr); } catch {}
      if (locateRepo(rr)?.commonDir === common) return s;
    }
  }
  return null;
}

/**
 * The hook git.ts, merge.ts (and reap) call for a host-initiated `argv` in `cwd`. The rule is "what did a restricted
 * session EVER get to write" (lib/taint.ts), not "which sessions are alive": a tree written by a restricted session —
 * live, archived, deleted, restored, after a host restart, opened by a Full session or by the owner — never has its
 * git/installs run on the host. null = never written by a restricted session: the host runs it unchanged.
 * No sandbox available for a tainted tree → refused (fail closed), never the host.
 */
export async function routeRun(cwd: string, argv: string[], opts: { timeoutMs?: number; extraRw?: string[]; extraRo?: string[]; needsNet?: boolean } = {}): Promise<ExecResult | null> {
  // Before the session list is wired there are no live sessions to match; the registry alone still decides. With the
  // sandbox off no restricted session runs, so only what one WROTE counts (a mere record on an owner repo does not).
  const sessions = sessionsOf ? sessionsOf() : [], untildify = untildifyOf || ((p: string) => p);
  const live = enabled() ? restrictedSessionForPath(cwd, sessions, untildify) : null;
  if (!live && !taint.isTreeTainted(cwd)) return null;
  // the folder there now is not the session's: nothing of it is mounted, and nothing runs in it
  if (taint.leadsOut(cwd)) { const why = `refused: ${cwd} leads out of the folder its session was given`; return { code: 1, out: '', err: why, unavailable: why }; }
  if (!enabled()) { const why = `refused: ${cwd} was written by a restricted session, and no sandbox is configured to run ${argv[0]} in it`; return { code: 1, out: '', err: why, unavailable: why }; }
  // identity (egress proxy, HOME): the live owner, else a restricted session on the same repo, else a plain exec one
  let id = live?.id || sameRepoSession(cwd, sessions, untildify)?.id || '_exec';
  if (id === '_exec') try { ensureDirChain(SANDBOX_DIR(), ['sessions', '_exec', 'home']); } catch {}
  // a private repo made with --reference reads the owner's objects: mount them read-only (from the host's record)
  const ro = [...(opts.extraRo || []), ...taint.entriesFor(cwd).map((e) => e.objectsRo).filter((x): x is string => !!x)];
  return sandboxExec({ id }, argv, cwd, { ...opts, extraRo: [...new Set(ro)] });
}

/** Boot in sidecar mode: the egress proxy's key and config (it shares $ARIGAMI_DIR/sandbox/egress), no listener. */
export async function startSidecar(log: (m: string) => void = console.log): Promise<SandboxStatus> {
  try {
    fs.mkdirSync(egressDir(), { recursive: true, mode: 0o700 });
    const run = path.join(SANDBOX_DIR(), 'run');
    for (const f of fs.existsSync(run) ? fs.readdirSync(run) : []) try { fs.rmSync(path.join(run, f), { force: true }); } catch {} // host-only: sandbox/run is never mounted
    const sessDir = path.join(SANDBOX_DIR(), 'sessions');
    for (const sid of fs.existsSync(sessDir) ? fs.readdirSync(sessDir) : []) {
      for (const left of [['cred'], ['codex', 'auth.json'], ['oneshot']]) safeRemove(sessDir, [sid, ...left]);
    }
    fs.rmSync(path.join(SANDBOX_DIR(), 'build'), { recursive: true, force: true }); // host-only: sandbox/build
    egressKey();
    const [, port] = SIDECAR_EGRESS().split(':');
    const f = path.join(egressDir(), 'config.json');
    // relayPort 0: no relay — the sandbox shares the pod's loopback with the host and reaches its API directly
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ proxyPort: Number(port) || 3128, relayPort: 0, bind: '127.0.0.1', updatedAt: new Date().toISOString() }, null, 2), { mode: 0o640 }); // host-only: egress dir
    fs.renameSync(`${f}.tmp`, f); // host-only: egress dir
    if (!(cfg.sandbox?.workRoots || []).length) throw new Error('sandbox.workRoots is empty: the sidecar shares no folder with the host');
    Object.assign(status, { ready: true, listen: null, target: SIDECAR_AGENT(), error: null });
    log(`[sandbox] restricted sessions run in the pod's sandbox sidecar (agent ${SIDECAR_AGENT()}, egress ${SIDECAR_EGRESS()}, work roots ${(cfg.sandbox?.workRoots || []).join(', ')})`);
  } catch (e) {
    Object.assign(status, { ready: false, error: (e as Error).message });
    log(`[sandbox] NOT ready — restricted sessions will refuse to start: ${(e as Error).message}`);
  }
  return sandboxStatus();
}

// ---- the host's sandbox listener -----------------------------------------------------------------------------------

export interface SandboxStatus { enabled: boolean; ready: boolean; listen: string | null; target: string | null; error: string | null; /** it works, but holds less than it should */ warning: string | null; image: string; prefix: string }
const status: SandboxStatus = { enabled: false, ready: false, listen: null, target: null, error: null, warning: null, image: '', prefix: '' };
export const sandboxStatus = (): SandboxStatus => ({ ...status, enabled: enabled(), image: image(), prefix: prefix() });

/** Headers a client behind the relay must not be able to set (the host would read them as a proxy's). */
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip'];

export interface ListenerDeps {
  /** The session a request's bearer token belongs to (auth.sessionFromBearer). */
  sessionOf(req: IncomingMessage): string | null;
  getSession(id: string): { id: string; profile?: unknown } | null;
  /** The host's own request handler (server.emit('request')). */
  handle(req: IncomingMessage, res: ServerResponse): void;
}

/** A request arriving through the relay: only a sandboxed session's own token gets past this, never a cookie/admin. */
export function sandboxGate(req: IncomingMessage, res: ServerResponse, deps: Pick<ListenerDeps, 'sessionOf' | 'getSession'>): boolean {
  for (const h of FORWARDED) delete req.headers[h];
  delete req.headers.cookie;
  const sid = deps.sessionOf(req);
  const s = sid ? deps.getSession(sid) : null;
  if (s && isSandboxed(s)) return false;
  res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: 'sandbox relay: only a sandboxed session with its own token' }));
  return true;
}

function parseListen(v: string | undefined): { host: string | null; port: number } {
  if (!v) return { host: null, port: 0 };
  const m = /^(.*?)(?::(\d+))?$/.exec(v.trim())!;
  return { host: m[1] || null, port: Number(m[2] || 0) };
}

function writeEgressConfig(target: string): void {
  fs.mkdirSync(egressDir(), { recursive: true, mode: 0o700 });
  egressKey();
  const f = path.join(egressDir(), 'config.json');
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ hostTarget: target, proxyPort: infra.PROXY_PORT, relayPort: infra.RELAY_PORT, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 }); // host-only: egress dir
  fs.renameSync(`${f}.tmp`, f); // host-only: egress dir
}

let server: http.Server | null = null;
let swept: Promise<void> = Promise.resolve();

/**
 * Boot: sweep the previous run's session containers, make the networks, open the sandbox listener, point the egress
 * relay at it and start the egress container. Errors are kept in sandboxStatus() (a restricted spawn then fails with
 * the reason — it never falls back to running on the host). A docker that is not up yet is asked again (`again`), until it is.
 */
export async function startSandbox(deps: ListenerDeps, log: (m: string) => void = console.log, again = false): Promise<SandboxStatus> {
  if (!enabled()) return sandboxStatus();
  const spec = infraSpec();
  // What a launch or a run of THIS host may meet while the boot below waits for docker (it does not block the host): its
  // files are cleared before the first wait, a launcher waits for the new config.json, a host-started run for the sweep.
  let sweptNow = () => {};
  const sweep = () => { swept = new Promise((r) => { sweptNow = r; }); };
  if (!again) sweep();
  try {
    fs.mkdirSync(egressDir(), { recursive: true, mode: 0o700 });
    fs.rmSync(path.join(egressDir(), 'config.json'), { force: true }); // host-only: egress dir
    // launch specs / env files a launcher that died early left behind (they hold a session's env)
    const run = path.join(SANDBOX_DIR(), 'run');
    for (const f of !again && fs.existsSync(run) ? fs.readdirSync(run) : []) try { fs.rmSync(path.join(run, f), { force: true }); } catch {} // host-only: sandbox/run is never mounted
    // credentials staged for containers the previous run left (all of them are removed just below)
    const sessDir = path.join(SANDBOX_DIR(), 'sessions');
    for (const sid of !again && fs.existsSync(sessDir) ? fs.readdirSync(sessDir) : []) for (const left of [['cred'], ['codex', 'auth.json']]) safeRemove(sessDir, [sid, ...left]);
    const ver = await infra.dockerAsync(spec.docker, ['version', '--format', '{{.Server.Version}}'], 15_000);
    if (ver.code !== 0) {
      setTimeout(() => void startSandbox(deps, log, true), Number(process.env.ARIGAMI_SANDBOX_RETRY_MS) || 10_000).unref?.();
      const error = `docker is not reachable (${ver.err.split('\n')[0] || 'no daemon'})`;
      if (!again) log(`[sandbox] NOT ready — restricted sessions will refuse to start until it is: ${error}`);
      Object.assign(status, { ready: false, error });
      return sandboxStatus();
    }
    if (again) sweep();
    const img = await infra.dockerAsync(spec.docker, ['image', 'inspect', '-f', '{{.Id}}', spec.image], 15_000);
    if (img.code !== 0) throw new Error(`the sandbox image ${spec.image} is missing — build it: docker build -t ${spec.image} -f docker/sandbox/Dockerfile .`);
    const gone = await infra.removeContainers(spec.docker, await infra.containersOf(spec, 'session'));
    if (gone) log(`[sandbox] removed ${gone} session container(s) left from the previous run`);
    const goneWarm = await removeWarmLeftovers();
    if (goneWarm) log(`[sandbox] removed ${goneWarm} warm exec container(s) left from the previous run`);
    sweptNow();
    const warning = await infra.withLockAsync(egressDir(), () => infra.ensureNetworksAsync(spec));
    status.warning = warning || null;
    if (warning) log(`[sandbox] WARNING: ${warning}`);
    const want = parseListen(cfg.sandbox?.hostListen);
    const native = process.platform === 'linux';
    const bindHost = want.host || (native ? await infra.outsideGateway(spec) : '127.0.0.1');
    if (!bindHost) throw new Error(`cannot find the gateway of ${spec.outside}; set sandbox.hostListen`);
    server = http.createServer((req, res) => {
      if (sandboxGate(req, res, deps)) return;
      deps.handle(req, res);
    });
    server.on('upgrade', (_req, socket) => { try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch {} });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(want.port, bindHost, () => resolve());
    });
    const port = (server.address() as { port: number }).port;
    const target = cfg.sandbox?.hostTarget || (native ? `${bindHost}:${port}` : `host.docker.internal:${port}`);
    writeEgressConfig(target);
    await infra.withLockAsync(egressDir(), () => infra.ensureEgressAsync(spec));
    Object.assign(status, { ready: true, listen: `${bindHost}:${port}`, target, error: null });
    log(`[sandbox] restricted sessions run in containers (${spec.image}); host relay ${bindHost}:${port}, egress ${spec.egress}`);
    // The egress container is the only way out: bring it back if it dies (cheap: one inspect a minute).
    let checking = false;
    setInterval(async () => {
      if (checking) return; // a docker that does not answer: one check at a time
      checking = true;
      try { await infra.withLockAsync(egressDir(), () => infra.ensureEgressAsync(spec), 5_000); } catch (e) { status.error = (e as Error).message; }
      checking = false;
    }, Number(process.env.ARIGAMI_SANDBOX_EGRESS_CHECK_MS) || 60_000).unref?.();
  } catch (e) {
    Object.assign(status, { ready: false, error: (e as Error).message });
    log(`[sandbox] NOT ready — restricted sessions will refuse to start: ${(e as Error).message}`);
  } finally { sweptNow(); }
  return sandboxStatus();
}

/** For the API: where a sandboxed session lives (to enter it with `docker exec`). */
export function sessionSandbox(s: { id: string; profile?: unknown } | null | undefined) {
  if (!s || !isSandboxed(s)) return null;
  if (sidecarMode()) return { mode: 'sidecar', container: 'sandbox', home: sessionHome(s.id), agent: SIDECAR_AGENT(), proxyLog: proxyLog() };
  return { container: containerName(s.id), home: sessionHome(s.id), image: image(), network: `${prefix()}-int`, proxyLog: proxyLog(), docker: dockerBin() };
}
