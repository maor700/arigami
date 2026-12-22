// Session profiles — the opt-in "restricted" run mode (docs/SECURITY.md § Restricted sessions).
//
// A session WITHOUT a profile is a "Full" session and behaves exactly as before: nothing in this module touches it
// (every entry point returns early on `!s.profile`). A session WITH one carries an EFFECTIVE profile on the session
// record (`session.profile`, a host-owned field no PATCH can write) that the host enforces on every request:
//
//   - tools      an allowlist in the A3 vocabulary (families, host tools, built-ins, mcp__ patterns) — enforced by the
//                same four layers as an agent allowlist (--disallowedTools, the PreToolUse hook, the host MCP's hidden
//                set, the gateway), for claude and codex alike (agent-policy.ts);
//   - desktop    none | own (its own display + Chrome, never the owner's) | shared (the owner's desktop, but only
//                after a person allows it on a card);
//   - talkTo     parent / children — whom it may message (send_message, task_session, report_to_master);
//   - maySpawn   whether it may create sessions (always its own children, always inheriting this profile);
//   - triggers   whether it may create cron triggers and listeners: false | 'own-origin' (only a listener on the
//                session's own recorded origin — metadata.origin — waking only itself; 'own-thread' is the earlier
//                spelling, kept as written) | true;
//   - hostRoutes the host route groups it may reach besides its own session (memory, setup, agents…);
//   - egress     what its sandbox's egress proxy lets it reach besides the model API and its own host (package
//                registries, named domains) — enforced only when the host runs restricted sessions in a sandbox
//                (server/lib/sandbox.ts); absent = nothing more;
//   - limits     host-side caps: sessions of this profile working at once, and the spend of one session tree
//                (server/profile-limits.ts);
//   - grants     actions an extension performs FOR the session (`<ext>:<action>`, e.g. a gatekeeper's
//                `gatekeeper:github.push`). The host only stores and narrows them; the extension reads them from the
//                caller facts the MCP gateway attaches to each call and enforces them in its own code.
//
// The narrowing rule: a child's profile is its parent's profile narrowed by whatever else applies (folder, agent,
// trigger, an explicit pick) — never wider. Tool allowlists are kept as LAYERS (every layer must allow a tool), so
// narrowing is a structural append and needs no glob intersection; everything else is a min / intersection.
//
// Where a profile comes from (resolveForNewSession): the parent session's (metadata.master, or the creating session),
// the project folder's, the agent's, the trigger's, and an explicit `profile` on the create call. Bindings live in
// $ARIGAMI_DIR/session-profiles.json next to the named profiles (admin-only REST: /__api/session-profiles).
//
// Enforcement is the host's alone (the auth gate + the route handlers + the spawn), outside the agent process, and
// the same for every engine. A restricted session needs auth ON: with auth off any local caller without a token is
// the admin, so the host refuses to create one (and the gate still scopes a restricted session's own token).
import fs from 'node:fs';
import path from 'node:path';
import { ARIGAMI_DIR } from './lib/instance.js';
import { FAMILIES, expandTools, policyFor, toolAllowed, type Policy } from './agent-policy.js';
import { checkConnections, mergeConnections, type ConnectionPolicy } from './connection-policy.js';

export type DesktopMode = 'none' | 'own' | 'shared';
/**
 * false = none; 'own-origin' = only a listener on the session's own recorded origin (metadata.origin), whose listener
 * type says it matches (listeners-registry.ts `origin`); true = cron + listeners. 'own-thread' = 'own-origin'.
 */
export type Triggers = boolean | 'own-origin' | 'own-thread';
export const isOwnOrigin = (t: unknown): boolean => t === 'own-origin' || t === 'own-thread';
const TRIGGERS_RANK = (t: Triggers | undefined): number => (t === true ? 2 : isOwnOrigin(t) ? 1 : 0);
export const triggersOf = (v: unknown): Triggers => (v === true ? true : isOwnOrigin(v) ? (v as Triggers) : false);
export type TalkTo = 'parent' | 'children';

export const DESKTOP_MODES: readonly DesktopMode[] = ['none', 'own', 'shared'];
export const TALK_TO: readonly TalkTo[] = ['parent', 'children'];
const DESKTOP_RANK: Record<DesktopMode, number> = { none: 0, own: 1, shared: 2 };

/** Host route groups a profile may open, beyond its own session's routes. Each maps to the host tools it serves. */
export const HOST_ROUTE_GROUPS: Record<string, string[]> = {
  memory: ['memory_write', 'memory_search', 'memory_get'],
  skills: ['skill_propose'],
  setup: ['request_setup', 'report_setup', 'check_setup'],
  agents: ['list_agents'],
  'host-resources': ['host_resources'],
};

/** What a person defines (a named profile) or what narrows one. Absent fields: see normalizeSpec. */
export interface ProfileSpec {
  name?: string;
  /** Allowlist in the A3 vocabulary; null/absent = this layer adds no tool restriction. */
  tools?: string[] | null;
  /** Host MCP tools (short or mcp__arigami__ names) — merged into the same allowlist layer as `tools`. */
  hostTools?: string[] | null;
  /** open_tab / WebFetch / browser_* domain allowlist (A3 semantics); null/absent = none from this layer. */
  domains?: string[] | null;
  desktop?: DesktopMode;
  talkTo?: TalkTo[];
  maySpawn?: boolean;
  triggers?: Triggers;
  hostRoutes?: string[];
  /** false = not even reading the owner's shared memory; what it writes goes to its profile's own place either way. */
  readMemory?: boolean;
  /** Extension action grants (`<ext>:<action>`); absent = none. Narrowing intersects them. */
  grants?: string[];
  /** Egress groups (`npm`, `pypi`, `github` …) or host patterns (`example.com`, `*.example.com`); absent = none. */
  egress?: string[];
  /** Entries like those, on ports 80 and 443 only: what is left of a name when the other side has `internet`. */
  egressWeb?: string[];
  /** Any public host on ports 80 and 443 (never a private address). Absent = off. */
  internet?: boolean;
  /** Host-side caps (server/profile-limits.ts); absent = none. Narrowing takes the lower of each. */
  limits?: ProfileLimits;
  /** Named profiles only: the connections that are on (connection-policy.ts). One not listed, or named in `tools`, is off. */
  connections?: Record<string, ConnectionPolicy>;
  /** Named profiles only: the skills a session may use (directory names); absent = all of them. Read live. */
  skills?: string[];
}

/** Caps the host enforces on restricted sessions. Every field is optional; a missing one is "no cap". */
export interface ProfileLimits {
  /** Sessions of this profile (by name) working at once, host-wide. A turn beyond it waits for a free slot. */
  concurrent?: number;
  /** Model spend of one session tree (the top restricted session and every descendant), in USD (claude). */
  spendUsd?: number;
  /** Model tokens of one session tree (engines that report no cost, e.g. codex). */
  tokens?: number;
}

export interface ProfileLayer {
  name: string;
  tools: string[] | null;
  domains: string[] | null;
  /** The named profile this layer came from: its `connections` are read live (connection-policy.ts). */
  ref?: string;
}

/** The profile a session RUNS under — stored on the session, enforced by the host. */
export interface SessionProfile {
  name: string;
  layers: ProfileLayer[];
  desktop: DesktopMode;
  talkTo: TalkTo[];
  maySpawn: boolean;
  triggers: Triggers;
  hostRoutes: string[];
  /** Extension action grants (see ProfileSpec.grants). Absent on profiles stored before grants existed = none. */
  grants?: string[];
  /** Egress beyond the model API and the host (see ProfileSpec). Absent = none / off. */
  egress?: string[];
  egressWeb?: string[];
  internet?: true;
  /** false = the owner's shared memory is closed to it (see ProfileSpec.readMemory). */
  readMemory?: false;
  /** Host-side caps (see ProfileLimits). Absent = none. */
  limits?: ProfileLimits;
  /** The host-recorded parent (set at creation, never changed by the session). */
  parent: string | null;
  /** Built from named profiles only (its parent's too) — so it can be built again from them when one is edited. */
  named?: true;
  /** Its owner changed it for this session alone: it runs under a copy of its own (SessionCopy). */
  changed?: true;
  /** …and a profile that copy came from has been edited, or is gone, since. */
  stale?: true;
}

/** A changed session's own permissions: a profile like any other, named by the session (`@<session id>`). */
export interface SessionCopy {
  spec: ProfileSpec;
  /** What it ran under of its own before the change (its parent's layers left out) — to go back to. */
  was: SessionProfile;
  /** Its source profiles as they were then (id → fingerprint). */
  base: Record<string, string>;
}
export const copyRef = (sessionId: string): string => `@${sessionId}`;

/** `<ext>:<action>` — an extension name, then a dotted action (no wildcards: narrowing is a plain intersection). */
export const GRANT_RE = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9._-]{0,63}$/;
const grantsOf = (p: { grants?: string[] } | null | undefined): string[] => (Array.isArray(p?.grants) ? p!.grants! : []);
/** A named egress group or a host pattern: `name`, `host.tld`, `*.host.tld` (lower case, no scheme, no port). */
export const EGRESS_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))*$/;
export const egressOf = (p: { egress?: string[] } | null | undefined): string[] => (Array.isArray(p?.egress) ? p!.egress! : []);
type Net = { egress?: string[]; egressWeb?: string[]; internet?: boolean };
const webOf = (p: Net | null | undefined): string[] => (Array.isArray(p?.egressWeb) ? p!.egressWeb! : []);
/** What both networks allow. Without `internet` on either side: the names both list, as ever. */
export function meetNet(a: Net, b: Net): { egress: string[]; egressWeb?: string[]; internet?: true } {
  const egress = egressOf(a).filter((e) => egressOf(b).includes(e));
  if (a.internet && b.internet) return { egress, internet: true };
  const [x, y] = [a, b].map((n) => [...egressOf(n), ...webOf(n)]);
  const web = [...new Set([...x.filter((e) => b.internet || y.includes(e)), ...y.filter((e) => a.internet || x.includes(e))])].filter((e) => !egress.includes(e));
  return { egress, ...(web.length ? { egressWeb: web } : {}) };
}
/** Is network `c` within `p`? */
const netWithin = (c: Net, p: Net): boolean =>
  egressOf(c).every((e) => egressOf(p).includes(e)) && (!c.internet || !!p.internet) && webOf(c).every((e) => p.internet || egressOf(p).includes(e) || webOf(p).includes(e));
const netFields = (n: Net): { egressWeb?: string[]; internet?: true } => ({ ...(webOf(n).length ? { egressWeb: webOf(n) } : {}), ...(n.internet === true ? { internet: true as const } : {}) });
const LIMIT_KEYS = ['concurrent', 'spendUsd', 'tokens'] as const;
/** Positive numbers only; anything else is dropped (= no cap on that axis). */
export function cleanLimits(l: unknown): ProfileLimits | undefined {
  if (!l || typeof l !== 'object') return undefined;
  const out: ProfileLimits = {};
  for (const k of LIMIT_KEYS) {
    const v = Number((l as Record<string, unknown>)[k]);
    if (Number.isFinite(v) && v > 0) out[k] = k === 'concurrent' || k === 'tokens' ? Math.floor(v) : v;
  }
  return Object.keys(out).length ? out : undefined;
}
/** The lower of each cap (a cap on one side only stays). Never wider than either side. */
export function minLimits(a: ProfileLimits | undefined, b: ProfileLimits | undefined): ProfileLimits | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  const out: ProfileLimits = {};
  for (const k of LIMIT_KEYS) {
    const x = a[k], y = b[k];
    if (x !== undefined || y !== undefined) out[k] = x === undefined ? y : y === undefined ? x : Math.min(x, y);
  }
  return out;
}

/** The shipped profile: the narrowest useful one — read/write files and run commands, report up, nothing else. */
export const BUILTIN_PROFILES: Record<string, ProfileSpec> = {
  restricted: {
    name: 'Restricted',
    tools: ['git'],
    desktop: 'none',
    talkTo: ['parent', 'children'],
    maySpawn: false,
    triggers: false,
    hostRoutes: [],
  },
};

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const list = (v: unknown): string[] | null =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? '').trim()).filter(Boolean))] : null;

/** A spec with every field filled: absent = the restrictive default (a top-level profile starts closed). */
export function normalizeSpec(spec: ProfileSpec, fallbackName = 'restricted'): Required<Omit<ProfileSpec, 'hostTools' | 'limits' | 'connections' | 'skills' | 'readMemory' | 'egressWeb' | 'internet'>> & { tools: string[] | null; limits?: ProfileLimits; egressWeb?: string[]; internet?: true; readMemory?: false } {
  const tools = list(spec.tools);
  const host = list(spec.hostTools);
  const merged = tools || host ? [...(tools || []), ...(host || [])] : null;
  const desktop = DESKTOP_MODES.includes(spec.desktop as DesktopMode) ? (spec.desktop as DesktopMode) : 'none';
  const talkTo = (list(spec.talkTo) || ['parent', 'children']).filter((t): t is TalkTo => (TALK_TO as readonly string[]).includes(t));
  const hostRoutes = (list(spec.hostRoutes) || []).filter((g) => g in HOST_ROUTE_GROUPS);
  const domains = list(spec.domains);
  const grants = (list(spec.grants) || []).filter((g) => GRANT_RE.test(g));
  const names = (v: unknown) => (list(v) || []).map((e) => e.toLowerCase()).filter((e) => EGRESS_RE.test(e));
  const egress = names(spec.egress);
  const net = netFields({ egressWeb: names(spec.egressWeb), internet: spec.internet === true });
  const limits = cleanLimits(spec.limits);
  return {
    name: String(spec.name || fallbackName).slice(0, 80),
    tools: merged,
    domains: domains ? domains.map((d) => d.toLowerCase()) : null,
    desktop,
    talkTo,
    maySpawn: spec.maySpawn === true,
    triggers: triggersOf(spec.triggers),
    hostRoutes,
    grants,
    egress,
    ...net,
    ...(spec.readMemory === false ? { readMemory: false as const } : {}),
    ...(limits ? { limits } : {}),
  };
}

const layerOf = (n: { name: string; tools: string[] | null; domains: string[] | null }, ref?: string): ProfileLayer | null =>
  n.tools === null && n.domains === null && !ref ? null : { name: n.name, tools: n.tools ? expandTools(n.tools) : null, domains: n.domains, ...(ref ? { ref } : {}) };

/** A top-level profile from a spec (no parent). */
export function fromSpec(spec: ProfileSpec, parent: string | null = null, ref?: string): SessionProfile {
  const n = normalizeSpec(spec);
  const layer = layerOf(n, ref);
  return { name: n.name, layers: layer ? [layer] : [], desktop: n.desktop, talkTo: n.talkTo, maySpawn: n.maySpawn, triggers: n.triggers, hostRoutes: n.hostRoutes, grants: n.grants, egress: n.egress, ...netFields(n), ...(n.readMemory === false ? { readMemory: false as const } : {}), ...(n.limits ? { limits: n.limits } : {}), parent };
}

/**
 * `base` narrowed by `by` (a spec or another effective profile). Never wider than either: layers append, desktop is
 * the lower mode, talkTo / hostRoutes intersect, flags AND. A null side is "Full" — the other side wins as-is.
 */
export function narrow(base: SessionProfile | null, by: SessionProfile | ProfileSpec | null, parent: string | null = base?.parent ?? null): SessionProfile | null {
  if (!by) return base ? { ...base, parent } : null;
  const other: SessionProfile = 'layers' in by ? (by as SessionProfile) : fromSpec(by as ProfileSpec);
  if (!base) return { ...other, parent };
  const keep = new Set(base.layers.map((l) => JSON.stringify(l)));
  return {
    name: other.name || base.name,
    layers: [...base.layers, ...other.layers.filter((l) => !keep.has(JSON.stringify(l)))],
    desktop: DESKTOP_RANK[other.desktop] < DESKTOP_RANK[base.desktop] ? other.desktop : base.desktop,
    talkTo: base.talkTo.filter((t) => other.talkTo.includes(t)),
    maySpawn: base.maySpawn && other.maySpawn,
    triggers: triggersOf(TRIGGERS_RANK(base.triggers) <= TRIGGERS_RANK(other.triggers) ? base.triggers : other.triggers),
    hostRoutes: base.hostRoutes.filter((g) => other.hostRoutes.includes(g)),
    grants: grantsOf(base).filter((g) => grantsOf(other).includes(g)),
    ...meetNet(base, other),
    ...(base.readMemory === false || other.readMemory === false ? { readMemory: false as const } : {}),
    ...(base.limits || other.limits ? { limits: minLimits(base.limits, other.limits) } : {}),
    parent,
  };
}

/** Is `child` within `parent` on every axis? (null = Full: everything is within Full; nothing but Full is Full.) */
export function isWithin(child: SessionProfile | null, parent: SessionProfile | null): boolean {
  if (!parent) return true;
  if (!child) return false;
  const prefix = parent.layers.every((l) => child.layers.some((c) => JSON.stringify(c) === JSON.stringify(l)));
  return (
    prefix &&
    DESKTOP_RANK[child.desktop] <= DESKTOP_RANK[parent.desktop] &&
    child.talkTo.every((t) => parent.talkTo.includes(t)) &&
    (!child.maySpawn || parent.maySpawn) &&
    TRIGGERS_RANK(child.triggers) <= TRIGGERS_RANK(parent.triggers) &&
    child.hostRoutes.every((g) => parent.hostRoutes.includes(g)) &&
    grantsOf(child).every((g) => grantsOf(parent).includes(g)) &&
    netWithin(child, parent) &&
    (parent.readMemory !== false || child.readMemory === false) &&
    withinLimits(child.limits, parent.limits)
  );
}

/** Every cap the parent sets is also set on the child, no higher. */
function withinLimits(child: ProfileLimits | undefined, parent: ProfileLimits | undefined): boolean {
  if (!parent) return true;
  return LIMIT_KEYS.every((k) => parent[k] === undefined || (child?.[k] !== undefined && child[k]! <= parent[k]!));
}

// ---- the store: named profiles + where they are attached ------------------------------------------------------

export interface ProfileStore {
  profiles: Record<string, ProfileSpec>;
  /** `folder:<id>` | `agent:<slug>` | `trigger:<id>` → a profile id, or an effective snapshot. */
  attach: Record<string, string | SessionProfile>;
  /** Session id → the copy a changed session owns. Not in the library; no session can pick one. */
  sessions?: Record<string, SessionCopy>;
  /** Why the file could not be read: what is bound is unknown then — nothing that may be starts, nothing is written over it. */
  broken?: string;
}

const STORE_FILE = () => path.join(ARIGAMI_DIR, 'session-profiles.json');
let cache: { mtime: number; store: ProfileStore } | null = null;

export function readStore(): ProfileStore {
  const f = STORE_FILE();
  let mtime = -1; // no file = no profiles beyond the built-in
  try {
    mtime = fs.statSync(f).mtimeMs;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return broken(e as Error);
  }
  if (cache && cache.mtime === mtime) return cache.store;
  let store: ProfileStore = { profiles: {}, attach: {} };
  if (mtime >= 0) {
    try {
      const isMap = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x);
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (![raw, raw?.profiles ?? {}, raw?.attach ?? {}, raw?.sessions ?? {}].every(isMap)) throw new Error('not a profile store');
      store = { profiles: raw.profiles || {}, attach: raw.attach || {}, sessions: raw.sessions || {} };
    } catch (e) {
      return broken(e as Error); // not kept: read again until it is fixed
    }
  }
  cache = { mtime, store };
  return store;
}

let said = '';
function broken(e: Error): ProfileStore {
  if (said !== e.message) console.error('[profiles] unreadable session-profiles.json:', (said = e.message));
  return { profiles: {}, attach: {}, broken: e.message };
}
/** Throws while the file cannot be read. */
export function readable(): ProfileStore {
  const s = readStore();
  if (s.broken) throw Object.assign(new Error(`the permission profiles cannot be read (session-profiles.json: ${s.broken}) — fix the file, or restore it from a backup`), { status: 409 });
  return s;
}

/** A profile as it is stored: cleaned, its connections checked (400 when one cannot be read). */
export function cleanSpec(spec: ProfileSpec, id: string): ProfileSpec {
  const n = normalizeSpec(spec, id);
  return { name: n.name, tools: n.tools, domains: n.domains, desktop: n.desktop, talkTo: n.talkTo, maySpawn: n.maySpawn, triggers: n.triggers, hostRoutes: n.hostRoutes, ...(n.grants.length ? { grants: n.grants } : {}), ...(n.egress.length ? { egress: n.egress } : {}), ...netFields(n), ...(n.readMemory === false ? { readMemory: false } : {}), ...(n.limits ? { limits: n.limits } : {}), ...(spec.connections !== undefined ? { connections: checkConnections(spec.connections) } : {}), ...(Array.isArray(spec.skills) ? { skills: list(spec.skills)! } : {}) };
}

/** `sessions` left out = kept as they are (the library's editor never sends them). */
export function writeStore(next: ProfileStore): ProfileStore {
  const have = readable();
  const clean: ProfileStore = { profiles: {}, attach: {}, sessions: next.sessions || have.sessions || {} };
  for (const [id, spec] of Object.entries(next.profiles || {})) {
    if (!ID_RE.test(id) || !spec || typeof spec !== 'object') throw Object.assign(new Error(`invalid profile id: ${id}`), { status: 400 });
    clean.profiles[id] = cleanSpec(spec, id);
  }
  for (const [key, v] of Object.entries(next.attach || {})) {
    if (!/^(folder|agent|trigger):[A-Za-z0-9_-]{1,80}$/.test(key)) throw Object.assign(new Error(`invalid attach key: ${key}`), { status: 400 });
    if (typeof v === 'string') {
      if (v === 'full') continue; // Full = no binding
      if (!clean.profiles[v] && !BUILTIN_PROFILES[v]) throw Object.assign(new Error(`unknown profile: ${v}`), { status: 400 });
      clean.attach[key] = v;
    } else if (v && typeof v === 'object' && Array.isArray((v as SessionProfile).layers)) clean.attach[key] = v as SessionProfile;
    else if (v !== null) throw Object.assign(new Error(`invalid binding: ${key}`), { status: 400 });
  }
  const f = STORE_FILE();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
  cache = null;
  return readStore();
}

/** Attach (or detach with null) one binding — used for snapshots the host takes itself (a restricted trigger). */
export function setAttachment(key: string, v: string | SessionProfile | null): void {
  const s = readStore();
  const attach = { ...s.attach };
  if (v === null) delete attach[key];
  else attach[key] = v;
  writeStore({ profiles: s.profiles, attach });
}

/** A named profile (store first, then built-in) as an effective profile; 'full' / unknown → null. */
export function namedProfile(id: string | null | undefined): SessionProfile | null {
  if (!id || id === 'full') return null;
  const spec = specOf(id);
  return spec ? fromSpec({ name: id, ...spec }, null, id) : null;
}

export const attachedProfile = (key: string): SessionProfile | null => attached(key);
const attached = (key: string): SessionProfile | null => {
  const v = readable().attach[key];
  if (!v) return null;
  if (typeof v === 'string' && !knownProfile(v)) throw Object.assign(new Error(`${key} is bound to a profile that is gone: ${v}`), { status: 409 });
  return typeof v === 'string' ? namedProfile(v) : (v as SessionProfile);
};

/** An explicit pick ('<id>' | 'full' | an inline spec | an effective profile) as an effective profile. */
export function asProfile(x: unknown): SessionProfile | null {
  if (!x) return null;
  if (typeof x === 'string') return namedProfile(x);
  if (typeof x === 'object' && Array.isArray((x as SessionProfile).layers)) return x as SessionProfile;
  return typeof x === 'object' ? fromSpec(x as ProfileSpec) : null;
}

/** The named profiles a session runs under (its layers' own). */
export const refsOf = (p: SessionProfile | null | undefined): string[] => [...new Set((p?.layers || []).flatMap((l) => (l.ref ? [l.ref] : [])))];
/** The profile a layer names: a library one, a built-in, or a changed session's own copy. */
export const specOf = (ref: string): ProfileSpec | undefined => (ref.startsWith('@') ? readStore().sessions?.[ref.slice(1)]?.spec : readStore().profiles[ref] || BUILTIN_PROFILES[ref]);
/** The profiles of the library a layer stands for: its own, or those a changed session's copy was made from (every one counts); an inline layer: its name. */
export function libraryOf(l: ProfileLayer, depth = 0): string[] {
  if (!l.ref?.startsWith('@')) return [l.ref || l.name];
  const was = depth < 8 ? readStore().sessions?.[l.ref.slice(1)]?.was.layers : null;
  return was?.length ? was.flatMap((x) => libraryOf(x, depth + 1)) : [l.ref];
}
/** What an edit changes. */
export const fingerprint = (id: string): string => JSON.stringify(specOf(id) ?? null);

/**
 * Where a restricted session's memory goes: the place of the profile its family runs under (the first layer — a child may
 * name another profile, but works on what its parent's was given), a changed session's the profile it came from. One
 * narrowed inline has no profile to share a place with: it has its own.
 */
export function memoryPlace(s: { id: string; profile?: SessionProfile | null } | null | undefined): { id: string; read: boolean } | null {
  if (!s?.profile) return null;
  const from = (p: SessionProfile | undefined, depth = 0): string | null => {
    const ref = p?.layers[0]?.ref;
    return !ref || !ref.startsWith('@') ? ref || null : depth < 8 ? from(readStore().sessions?.[ref.slice(1)]?.was, depth + 1) : null;
  };
  return { id: from(s.profile) || `@${s.id}`, read: s.profile.readMemory !== false };
}

/** Every layer that names its skills must name this one. */
export const skillAllowed = (p: SessionProfile, name: string): boolean =>
  refsOf(p).every((id) => { const s = specOf(id); return !!s && (!s.skills || s.skills.includes(name.slice(name.lastIndexOf(':') + 1))); }); // a profile that is gone allows none

/** The layers a session has of its own, beside the ones its parent has. */
export function ownLayers(p: SessionProfile, parent: SessionProfile | null): ProfileLayer[] {
  const above = new Set((parent?.layers || []).map((l) => l.ref || JSON.stringify(l)));
  return p.layers.filter((l) => !above.has(l.ref || JSON.stringify(l)));
}

/**
 * A session's profile built again from its named profiles as they are NOW (an edit reaches running sessions; `pick`
 * replaces its own named profiles), under its parent's. `own`: the layers it has beside its parent's. A layer that is
 * not a named profile keeps the session within what it had, and so does one whose profile is gone.
 */
export function reapply(old: SessionProfile, own: ProfileLayer[], parent: SessionProfile | null, pick?: string): SessionProfile {
  let p: SessionProfile | null = parent;
  for (const l of pick ? [...own.filter((x) => !x.ref), { ref: pick } as ProfileLayer] : own) {
    const named = l.ref ? namedProfile(l.ref) : null;
    p = narrow(p, named || { ...old, layers: [l] }, old.parent);
  }
  // something inline narrowed it once (maybe only a flag, which leaves no layer): stay within what it had
  if (p && !old.named) p = narrow(p, { ...old, layers: [] }, old.parent);
  return { ...(p || old), parent: old.parent, ...(old.named ? { named: true as const } : {}) };
}

/** Whole families of tools by their name, as the editor shows them. */
function byFamily(tools: string[]): string[] {
  let out = tools;
  for (const [id, members] of Object.entries(FAMILIES)) {
    if (!['git', 'web', 'publish'].includes(id) && !id.startsWith('ext:')) continue;
    const m = expandTools(members);
    if (m.every((t) => tools.includes(t))) out = [id, ...out.filter((t) => !m.includes(t))];
  }
  return out;
}

/** What a session may do, as ONE profile: exactly its named profile when that is all there is, else its layers folded —
 *  every restriction kept, never more than it has now. */
export function flatten(p: SessionProfile): ProfileSpec {
  const only = p.named && p.layers.length === 1 && p.layers[0].ref ? specOf(p.layers[0].ref) : undefined;
  if (only) return { name: p.name, ...only };
  const layers = p.layers.filter((l) => l.tools);
  const in_ = (l: ProfileLayer, t: string) => l.tools!.includes(t) || toolAllowed({ slug: '', tools: l.tools, domains: null, autoApprove: [] }, t);
  const tools = layers.length ? [...new Set(layers.flatMap((l) => l.tools!))].filter((t) => layers.every((l) => in_(l, t))) : null;
  const specs = refsOf(p).map((id) => specOf(id) || { connections: {} });
  const domains = p.layers.flatMap((l) => (l.domains ? [l.domains] : []));
  const skills = specs.flatMap((s) => (s.skills ? [s.skills] : []));
  return {
    name: p.name, tools: tools && byFamily(tools), desktop: p.desktop, talkTo: p.talkTo, maySpawn: p.maySpawn, triggers: p.triggers, hostRoutes: p.hostRoutes, grants: grantsOf(p), egress: egressOf(p), ...netFields(p),
    ...(p.readMemory === false ? { readMemory: false } : {}),
    ...(p.limits ? { limits: p.limits } : {}),
    ...(domains.length ? { domains: domains.reduce((a, b) => a.filter((d) => b.includes(d))) } : {}),
    ...(skills.length ? { skills: skills.reduce((a, b) => a.filter((x) => b.includes(x))) } : {}),
    connections: mergeConnections(specs.map((s) => s.connections || {})),
  };
}

/** Does `now` have something a running engine was not started with? Its tools, servers, skills and desktop are set at
 *  launch; its network is read per request; what was taken away the host refuses at once. */
export function gained(was: ProfileSpec, now: ProfileSpec): boolean {
  const more = (a?: string[] | null, b?: string[] | null) => !!a && (!b || b.some((x) => !a.includes(x)));
  const wider = (a: ConnectionPolicy | undefined, b: ConnectionPolicy) =>
    !a || (a.read === false && b.read !== false) || (a.write === false && b.write !== false) || (!a.noAsk && !!b.noAsk) || JSON.stringify(a.kind || {}) !== JSON.stringify(b.kind || {}) ||
    Object.entries(b.tools || {}).some(([t, v]) => v === 'allow' && a.tools?.[t] !== 'allow') || Object.entries(a.tools || {}).some(([t, v]) => v === 'block' && b.tools?.[t] !== 'block');
  return (
    more(was.tools, now.tools) || more(was.skills, now.skills) || more(was.hostRoutes || [], now.hostRoutes || []) ||
    DESKTOP_RANK[now.desktop || 'none'] > DESKTOP_RANK[was.desktop || 'none'] || (!!now.maySpawn && !was.maySpawn) || TRIGGERS_RANK(now.triggers) > TRIGGERS_RANK(was.triggers) ||
    Object.entries(now.connections || {}).some(([n, c]) => wider(was.connections?.[n], c))
  );
}

/** Is `id` a profile the host knows ('full' included)? */
export const knownProfile = (id: string): boolean => id === 'full' || !!readStore().profiles[id] || !!BUILTIN_PROFILES[id];

// ---- which profile a new session gets ---------------------------------------------------------------------------

type SessionLike = { id: string; profile?: SessionProfile | null; metadata?: Record<string, unknown> | null; folderId?: string | null };

export interface NewSessionInputs {
  /** The parent session (metadata.master, or the restricted session creating it). */
  parent?: SessionLike | null;
  folderId?: string | null;
  agent?: string | null;
  triggerId?: string | null;
  /** An explicit pick on the create call: a profile id ('full' = none of its own) or an inline spec. */
  explicit?: string | ProfileSpec | SessionProfile | null;
}

/** Fold every source that applies — each can only narrow. null = a Full session (no source applies). */
export function resolveForNewSession(i: NewSessionInputs): SessionProfile | null {
  // Never fall back to Full: a picked profile that is gone (a queued session started later) is an error.
  if (typeof i.explicit === 'string' && !knownProfile(i.explicit)) throw Object.assign(new Error(`unknown profile: ${i.explicit}`), { status: 400 });
  // A cron run has no parent session; a trigger a restricted session created carries its creator as the parent.
  const trig = i.triggerId ? attached(`trigger:${i.triggerId}`) : null;
  const parentId = i.parent?.id ?? trig?.parent ?? null;
  let p: SessionProfile | null = i.parent?.profile ? { ...i.parent.profile, parent: parentId } : null;
  if (i.folderId) p = narrow(p, attached(`folder:${i.folderId}`), parentId);
  if (i.agent) p = narrow(p, attached(`agent:${i.agent}`), parentId);
  if (trig) p = narrow(p, trig, parentId);
  if (i.explicit) p = narrow(p, asProfile(i.explicit), parentId);
  const isNamed = (x: unknown) => !x || typeof x === 'string';
  const at = readStore().attach;
  const named = isNamed(i.explicit) && isNamed(i.folderId && at[`folder:${i.folderId}`]) && isNamed(i.agent && at[`agent:${i.agent}`]) && isNamed(i.triggerId && at[`trigger:${i.triggerId}`]) && (!i.parent?.profile || !!i.parent.profile.named);
  return p ? { ...p, parent: parentId, ...(named ? { named: true as const } : {}) } : null;
}

// ---- the policy the A3 layers enforce for a session --------------------------------------------------------------

const SCREEN_TOOLS = ['capture_screen', 'request_screen', 'desktop_screenshot', 'desktop_pointer', 'desktop_keyboard', 'desktop_launch', 'desktop_quit'];
/** Everything that reaches the OWNER's desktop / Chrome / vault — the sign-in ladder and the shared lease. */
export const SHARED_TOOLS = [
  'shared_desktop_acquire', 'shared_desktop_release', 'sign_in', 'vault_fields', 'vault_collect', 'vault_fill',
  'browser_logins', 'request_login', 'sso_login', 'sso_look', 'sso_click', 'sso_navigate', 'sso_done', 'request_credentials',
  'save_login', 'save_browser_logins',
];
/** Never for a restricted session: they change the host, an agent, or another session's standing. */
export const NEVER_TOOLS = ['host_restart', 'create_agent', 'update_agent', 'permission_prompt_answer', 'propose_permission_script'];

/**
 * Engine-NATIVE scheduling and remote execution — tools the CLI itself ships that schedule work or run it somewhere the
 * host does not see: Claude Code's cloud routines (RemoteTrigger), its session cron (CronCreate/Delete/List) and its
 * self-paced wake-ups (ScheduleWakeup). Denied for EVERY restricted profile, whatever `triggers` says: a restricted
 * session's only wake-ups are the host's own (cron triggers, listeners), which the profile governs and the host can see.
 * Codex ships no such model tool (its built-ins are shell, apply_patch, update_plan, view_image, web_search), so there is
 * no codex name to add; the same names are denied for a codex session by the shared PreToolUse hook all the same.
 * An explicit list on purpose: a new engine tool of this kind must be added here, not guessed.
 */
export const ENGINE_NATIVE_SCHEDULING = ['RemoteTrigger', 'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup'];

/**
 * The session's OWN browser: the Playwright MCP the sandbox runs inside the session's container (lib/sandbox.ts) —
 * a headless Chromium behind the same egress proxy, never the owner's Chrome. Allowed with desktop "own" (and
 * "shared"), denied with "none".
 */
export const OWN_BROWSER_MCP = ['mcp__playwright__*'];
/**
 * In a sandbox the host's own browser / screen tools would act OUTSIDE the container (a Chrome and a desktop terminal
 * on the host, with the host's network): a sandboxed session gets its browser inside its container instead.
 */
export const HOST_SIDE_DESKTOP_TOOLS = [...SCREEN_TOOLS, ...FAMILIES.browser];

/** Whether the host runs this session in a sandbox — wired by the host (claude.js → lib/sandbox.ts isSandboxed). */
let sandboxedCheck: ((s: { profile?: unknown }) => boolean) | null = null;
export const setSandboxedCheck = (fn: ((s: { profile?: unknown }) => boolean) | null) => { sandboxedCheck = fn; };

/** The tools a profile's flags take away, whatever its allowlist says (they beat CORE_TOOLS too). */
export function deniedByFlags(p: SessionProfile, opts: { sandboxed?: boolean } = {}): string[] {
  const out = new Set<string>([...NEVER_TOOLS, ...ENGINE_NATIVE_SCHEDULING]);
  if (p.desktop === 'none') for (const t of OWN_BROWSER_MCP) out.add(t);
  if (opts.sandboxed) for (const t of HOST_SIDE_DESKTOP_TOOLS) out.add(t);
  if (p.desktop === 'none') for (const t of [...SCREEN_TOOLS, ...SHARED_TOOLS, ...FAMILIES.browser]) out.add(t);
  if (p.desktop === 'own') for (const t of SHARED_TOOLS) out.add(t);
  if (!p.maySpawn) out.add('create_session');
  // 'own-origin' keeps register_listener (the host then allows only a listener on the session's own origin);
  // cron — the host's and the CLI's own — stays out.
  if (p.triggers !== true) for (const t of FAMILIES.triggers) if (t !== 'list_listeners' && t !== 'cancel_listener' && !(isOwnOrigin(p.triggers) && t === 'register_listener')) out.add(t);
  for (const [g, tools] of Object.entries(HOST_ROUTE_GROUPS)) if (!p.hostRoutes.includes(g)) for (const t of tools) out.add(t);
  return [...out];
}

/**
 * Tools a profile FLAG decides (desktop mode, maySpawn, triggers, host route groups): the flags layer alone allows or
 * denies them, so an allowlist layer does not have to repeat them (desktop:'own' means the screen tools, whatever
 * `tools` lists).
 */
export const FLAG_TOOLS = [...new Set([...SCREEN_TOOLS, ...SHARED_TOOLS, ...FAMILIES.browser, 'create_session', ...FAMILIES.triggers, ...Object.values(HOST_ROUTE_GROUPS).flat()])];

/** The connections a layer's named profile turns on, as allowlist entries (read live). */
const onConnections = (l: ProfileLayer): string[] => Object.keys((l.ref && specOf(l.ref)?.connections) || {}).map((c) => `mcp__${c}__*`);

/** The profile as A3 policy layers (every one must allow). */
export function profilePolicies(p: SessionProfile, opts: { sandboxed?: boolean } = {}): Policy[] {
  const flags: Policy = { slug: `profile:${p.name}`, tools: null, domains: null, autoApprove: [], deny: deniedByFlags(p, opts) };
  // the flags layer decides the own browser too: an allowlist layer does not have to name it
  const flagTools = p.desktop === 'none' ? FLAG_TOOLS : [...FLAG_TOOLS, ...OWN_BROWSER_MCP];
  return [flags, ...p.layers.map((l) => ({ slug: `profile:${l.name}`, tools: l.tools ? [...l.tools, ...flagTools, ...onConnections(l)] : null, domains: l.domains, autoApprove: [] }))];
}

/**
 * THE policy for a session: its agent's (A3, unchanged) plus its profile's layers. A Full session without an agent
 * → null, exactly as policyFor(null) always was; an agent session without a profile → policyFor(slug) as-is.
 */
export function policyForSession(s: { metadata?: Record<string, unknown> | null; profile?: SessionProfile | null } | null | undefined): Policy | null {
  const slug = typeof s?.metadata?.agent === 'string' && s.metadata.agent ? (s.metadata.agent as string) : null;
  const agentPolicy = policyFor(slug);
  if (!s?.profile) return agentPolicy;
  const layers = profilePolicies(s.profile, { sandboxed: !!sandboxedCheck?.(s) });
  if (!agentPolicy) {
    const [head, ...rest] = layers;
    return { ...head, and: rest };
  }
  return { ...agentPolicy, and: [...(agentPolicy.and || []), ...layers] };
}

// ---- per-session API scope ---------------------------------------------------------------------------------------

type Lookup = (id: string) => (SessionLike & { profile?: SessionProfile | null }) | null;
type ToolCheck = (tool: string) => boolean;

/** Own-session sub-routes → the host tool each one serves ('*' = plumbing every session keeps). */
const OWN_ROUTES: [RegExp, string | ((m: string, sub: string) => string | null)][] = [
  [/^$/, (m) => (m === 'GET' || m === 'PATCH' ? '*' : null)],
  [/^(policy|policy\/check|mods\/tool-post|mods\/notice)$/, '*'],
  [/^report$/, 'report_to_master'],
  [/^restart$/, 'restart_session'],
  [/^allocate-port$/, 'allocate_port'],
  [/^tabs$/, 'open_tab'],
  [/^tabs\/[^/]+$/, (m) => (m === 'DELETE' ? 'close_tab' : 'update_tab')],
  [/^activate-tab$/, 'activate_tab'],
  [/^artifacts$/, 'publish_artifact'],
  [/^artifacts\/[^/]+\/share$/, (m) => (m === 'DELETE' ? 'unshare_artifact' : 'share_artifact')],
  [/^ui$/, 'render_ui'],
  [/^panel-cards\/[^/]+$/, 'panel_card'],
  [/^action$/, 'request_action'],
  [/^pull-request$/, (m) => (m === 'POST' ? '*' : null)], // a card for the owner; nothing counts until they confirm it
  [/^summary\/result$/, 'set_status_summary'],
  [/^outcome$/, (m) => (m === 'POST' ? 'turn_outcome' : null)],
  [/^changes\/explanation$/, 'set_changes_explanation'],
  // where its auto-review and inbox-draft runs deliver: suggestions a person accepts or sends
  [/^(review\/suggestions|inbox\/enrich)$/, (m) => (m === 'POST' ? 'set_changes_explanation' : null)],
  [/^listeners$/, (m) => (m === 'POST' ? 'register_listener' : 'list_listeners')],
  [/^listeners\/[^/]+$/, 'cancel_listener'],
  [/^screenshot$/, 'capture_screen'],
  [/^(screen\/allocate|screens)$/, 'capture_screen'],
  [/^desktop\/screenshot$/, 'desktop_screenshot'],
  [/^desktop\/act$/, 'desktop_pointer'],
  [/^desktop\/(type|clipboard|selection)$/, 'desktop_keyboard'],
  [/^desktop\/launch$/, 'desktop_launch'],
  [/^desktop\/quit$/, 'desktop_quit'],
  [/^shared-desktop\/acquire$/, 'shared_desktop_acquire'],
  [/^shared-desktop\/release$/, 'shared_desktop_release'],
  [/^sign-in$/, 'sign_in'],
  [/^vault\/(fields|collect|fill)$/, (_m, sub) => `vault_${sub.slice(6)}`],
  [/^logins$/, 'browser_logins'],
  [/^login-request$/, 'request_login'],
  [/^credentials\/request$/, 'request_credentials'],
  [/^sso-request$/, 'sso_login'],
  [/^sso\/(look|click|navigate|done)$/, (_m, sub) => `sso_${sub.slice(4)}`],
  [/^login-save$/, 'save_login'],
  [/^browser\/sync-logins$/, 'save_browser_logins'],
  [/^browser\/(open|navigate|snapshot|click|type|scroll|close)$/, (_m, sub) => `browser_${sub.slice(8)}`],
];

/** Lifecycle routes a parent keeps on its own children. Messaging (task/send) is judged by talkTo. */
const CHILD_ROUTES = /^(|restart|merge|merge\/status|orchestration)$/;

/** Host routes outside /__api/sessions/<id> → the tool each serves ('*' = always). */
function hostRouteTool(method: string, p: string): string | null {
  if ((p === '/__api/listener-types' || p === '/__api/states') && method === 'GET') return '*';
  if (p === '/__mcp/wait' || p === '/__mcp/permission') return '*';
  if (p === '/__api/sessions') return method === 'POST' ? 'create_session' : method === 'GET' ? '*' : null; // the list is filtered to the family
  if (p === '/__api/triggers' || p.startsWith('/__api/triggers/')) return 'cronjob';
  if (p === '/__api/memory/write' && method === 'POST') return 'memory_write';
  if (p === '/__api/memory/search' && method === 'GET') return 'memory_search';
  if (p === '/__api/memory/get' && method === 'GET') return 'memory_get';
  if (p === '/__api/skill-proposals' && method === 'POST') return 'skill_propose';
  if (p === '/__api/agents' && method === 'GET') return 'list_agents';
  if (p.startsWith('/__api/setup/capabilities/') && method === 'GET') return 'check_setup';
  if (p === '/__mcp/setup-request') return 'request_setup';
  if (p === '/__mcp/setup-report') return 'report_setup';
  if (p === '/__mcp/screen-request') return 'request_screen';
  if (p === '/__api/host/resources' && method === 'GET') return 'host_resources';
  if (p === '/__api/whatsapp/tool' && method === 'POST') return 'whatsapp';
  if (p === '/__api/voice/call' && method === 'POST') return 'call_contact';
  if (p === '/__api/voice/sms' && method === 'POST') return 'send_sms';
  return null;
}

/**
 * Why a request from restricted session `callerId` must be refused (403), or null. Called by the auth gate for every
 * request whose bearer is a session token. A Full caller (no profile) → null, always: today's behaviour exactly.
 */
export function scopeRefusal(callerId: string, method: string, pathname: string, deps: { getSession: Lookup; toolAllowed: (caller: SessionLike, tool: string) => boolean; upgrade?: boolean }): string | null {
  const me = deps.getSession(callerId);
  if (!me?.profile) return null;
  const prof = me.profile;
  const no = (what: string) => `restricted session (profile "${prof.name}"): ${what}. It stays blocked: continue another way, or report what you could not do`;
  if (deps.upgrade) return no('no WebSocket / desktop stream access');
  const allowed: ToolCheck = (t) => t === '*' || deps.toolAllowed(me, t);
  const m = String(method || 'GET').toUpperCase();

  // The MCP gateway: the host server always; other servers are judged in the gateway against the same policy.
  if (pathname.startsWith('/__mcp/s/')) return null;

  const sm = /^\/__api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (sm && sm[1] !== 'reorder') {
    const target = sm[1];
    const sub = sm[2] || '';
    if (target === callerId) {
      for (const [re, tool] of OWN_ROUTES) {
        if (!re.test(sub)) continue;
        const t = typeof tool === 'function' ? tool(m, sub) : tool;
        if (t && allowed(t)) return null;
        return no(`${m} ${sub || '(session)'} is not in its profile`);
      }
      return no(`${m} ${sub} on its own session is not allowed`);
    }
    const other = deps.getSession(target);
    if (!other) return null; // the route answers 404 itself
    const isChild = other.profile?.parent === callerId;
    const isParent = prof.parent === target;
    if (isChild && CHILD_ROUTES.test(sub) && (sub !== '' || m === 'GET' || m === 'DELETE')) return null;
    if (isChild && (sub === 'task' || sub === 'send') && m === 'POST' && prof.talkTo.includes('children')) return null;
    if (isParent && sub === 'send' && m === 'POST' && prof.talkTo.includes('parent')) return null;
    return no(isChild || isParent ? `${m} ${sub || '(session)'} on ${isChild ? 'its child' : 'its parent'} is not in its profile` : `it may only reach its own session, its parent and its children`);
  }

  const t = hostRouteTool(m, pathname);
  if (t && allowed(t)) return null;
  return no(`${m} ${pathname} is not in its profile`);
}

/** A session's origin: its own `metadata.origin`, else its nearest ancestor's (host-recorded parents). Opaque to the
 * host: `{ kind, target, … }` as its creator — or an extension with the `session:origin` permission — recorded it. */
export function originOf(id: string, getSession: (id: string) => { profile?: SessionProfile | null; metadata?: Record<string, unknown> | null } | null): Record<string, unknown> | null {
  const seen = new Set<string>();
  for (let cur: string | null = id; cur && !seen.has(cur) && seen.size < 32; ) {
    seen.add(cur);
    const s = getSession(cur);
    const o = s?.metadata?.origin;
    if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>;
    cur = s?.profile?.parent ?? null;
  }
  return null;
}

/** What a listener type says about origins (listeners-registry.ts): how it names one, and which target it watches. */
export interface OriginInfo {
  /** "a <listener> on its own <noun>" */
  listener: string;
  noun: string;
  /** the target a register call would watch (null = it names none) */
  target(args: Record<string, unknown>): string | null;
  /** the target an origin of this kind names */
  ofOrigin(origin: Record<string, unknown>): string | null;
}

/**
 * triggers:'own-origin' — the only listener such a session may arm: one of its origin's own kind, on that very target
 * (the listener type's `origin.target` must equal its `origin.ofOrigin`), on itself. Anything else is refused with the
 * reason. (It dies with the session like every listener.) null = allowed.
 */
export function ownOriginListenerRefusal(p: SessionProfile, type: string, target: string | null, origin: Record<string, unknown> | null, infoOf: (kind: string) => OriginInfo | null): string | null {
  const no = (what: string) => `restricted session (profile "${p.name}", triggers: ${p.triggers}): ${what}`;
  if (p.triggers === true) return null;
  if (!isOwnOrigin(p.triggers)) return no('no listeners or cron jobs');
  if (!origin) return no(`this session has no recorded ${infoOf(type)?.noun || 'origin'} (its creator sets metadata.origin, or an extension records it)`);
  const kind = String(origin.kind || '');
  const info = infoOf(kind);
  if (!info) return no(`its origin (${kind || 'no kind'}) is not something a listener can watch`);
  if (type !== kind) return no(`only a ${info.listener} on its own ${info.noun} — not a "${type}" listener`);
  const own = info.ofOrigin(origin);
  if (!own) return no(`its origin names no ${info.noun}`);
  if (!target) return no(`name the ${info.noun}`);
  if (target !== own) return no(`only its own ${info.noun} ${own} — not ${target}`);
  return null;
}

/** May restricted `from` deliver a message to `to`? (send_message / task_session / a cron 'existing:' target) */
export function mayMessage(from: SessionLike, to: SessionLike): boolean {
  const p = from.profile;
  if (!p) return true;
  if (to.id === from.id) return true;
  if (p.parent === to.id) return p.talkTo.includes('parent');
  if (to.profile?.parent === from.id) return p.talkTo.includes('children');
  return false;
}

/** The sessions a restricted caller may see in a list: itself, its parent, its children. */
export function inFamily(me: SessionLike, s: SessionLike): boolean {
  return s.id === me.id || s.id === me.profile?.parent || s.profile?.parent === me.id;
}

/**
 * A restricted session's PATCH of its own record: cockpit fields only, and none of the metadata keys the host reads
 * as identity or authority (agent → its A3 policy, master → whom it reports to, cron/role pointers …).
 */
export const PROTECTED_METADATA = ['screen', 'agent', 'adoptedFrom', 'master', 'role', 'kind', 'subtask', 'agentHome', 'cronTriggerId', 'fromCronTrigger', 'cronDeliver', 'worktree', 'branch', 'base', 'repo', 'cleanup', 'review', 'prompts', 'profile', 'origin', 'trialUntil', 'fromTrigger',
  // where its own repo or folder is, and whose folders it may be given: the host mounts, fetches from and deletes by these
  'fork', 'forkPending', 'ownFolder', 'boundTo',
  // the pull request the owner's Approve / Merge acts on, the base the host diffs against, what proves a worktree may go
  'pr', 'prNumber', 'prBase', 'reviewedSha', 'merged', 'mergeConflict',
  // the host's own notes: the owner's voice chat, the queue's slot, the supervisor's state
  'voiceHome', 'fromQueue', 'supervisor', 'waitingOn',
  'port']; // the dev-server slot: the host hands it out (allocate_port, needs_server), so no session takes another's
/** Of those, the pull request: proposed (POST …/pull-request) and confirmed by the owner, so naming it here is an error. */
export const PR_METADATA = ['pr', 'prNumber', 'prBase', 'reviewedSha'];
export const prRefusal = (md: unknown): string | null => {
  const named = md && typeof md === 'object' ? PR_METADATA.filter((k) => k in md) : [];
  return named.length ? `restricted session: ${named.join(', ')} cannot be set. Propose the pull request you opened with propose_pull_request({url}); it counts once the owner confirms it` : null;
};
const OWN_PATCHABLE = ['title', 'color', 'status', 'progress', 'metadata'];

export function sanitizeOwnPatch(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of OWN_PATCHABLE) if (k in body) out[k] = body[k];
  if (out.metadata && typeof out.metadata === 'object') {
    const md = { ...(out.metadata as Record<string, unknown>) };
    for (const k of PROTECTED_METADATA) delete md[k];
    out.metadata = md;
  }
  return out;
}

/** The short, wire-safe description of a session's profile (cockpit badge, /policy). */
export const describe = (p: SessionProfile | null | undefined) =>
  p ? { name: p.name, desktop: p.desktop, talkTo: p.talkTo, maySpawn: p.maySpawn, triggers: p.triggers, hostRoutes: p.hostRoutes, grants: grantsOf(p), egress: egressOf(p), ...netFields(p), ...(p.limits ? { limits: p.limits } : {}), ...(p.changed ? { changed: true } : {}), parent: p.parent, layers: p.layers.map((l) => l.name) } : null;

// ---- shared desktop by approval -----------------------------------------------------------------------------------

/** Live grants: a person allowed restricted session <id> onto the shared desktop until <ms>. */
const sharedGrants = new Map<string, number>();
export const SHARED_GRANT_MS = 30 * 60_000;
export const grantShared = (sessionId: string, now = Date.now()) => sharedGrants.set(sessionId, now + SHARED_GRANT_MS);
export const revokeShared = (sessionId: string) => sharedGrants.delete(sessionId);
export const hasSharedGrant = (sessionId: string, now = Date.now()) => (sharedGrants.get(sessionId) || 0) > now;

// ---- the environment a restricted session is spawned with: server/lib/session-env.ts (no imports, so the spawn
// helpers — oneshot, desktops — can use it without an import cycle through agent-policy). Re-exported here.
export { ENV_ALLOW, ENGINE_CREDENTIALS, restrictedEnv, spawnEnvFor } from './lib/session-env.js';
