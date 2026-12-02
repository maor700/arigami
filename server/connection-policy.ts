// What a restricted session may do through a connection (an MCP server behind the gateway). A named profile lists the
// connections that are ON; a call is allowed or blocked at once, with a reason. Enforced in lib/mcp-gateway.ts — where
// a call is forwarded — so it holds for every engine and for a caller that skips the engine's hook.
import fs from 'node:fs';
import path from 'node:path';
import { ARIGAMI_DIR } from './lib/instance.js';
import { serverTouched, type Verdict } from './agent-policy.js';
import { readStore, refsOf, specOf, type ProfileLayer, type SessionProfile } from './session-profile.js';

export type Kind = 'read' | 'write';
/** A condition the argument at `path` (dotted) must meet. An array argument: every element must meet it. `glob`: text
 *  with `*` wildcards. `regex`: the whole text, evaluated in the script isolate (a pattern cannot hang the host). */
export interface Rule { tool: string; path: string; op: 'eq' | 'in' | 'not' | 'glob' | 'regex'; value: unknown }
export interface ConnectionPolicy {
  /** Group switches; absent = open. */
  read?: boolean;
  write?: boolean;
  /** Per tool, over the group switch. */
  tools?: Record<string, 'allow' | 'block'>;
  /** The owner's read/write override; else the server's readOnlyHint; else write. */
  kind?: Record<string, Kind>;
  rules?: Rule[];
  /** "Don't ask again", set by the owner: tools that send to a person run without a card. Unset = they are blocked. */
  noAsk?: boolean;
  /** Per tool, one function `(call, session, lookup) => ({ allow, reason })` (lib/policy-script.ts). */
  scripts?: Record<string, string>;
}
export interface ToolDef { name: string; annotations?: { readOnlyHint?: boolean } }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o: unknown, k: string): any => (o !== null && typeof o === 'object' && Object.hasOwn(o, k) ? (o as any)[k] : undefined);

const isRegex = (v: unknown): boolean => { try { return typeof v === 'string' && v.length <= 1000 && !!new RegExp(`^(?:${v})$`); } catch { return false; } };

/** Strict: anything unreadable is refused (400) — dropping a bad rule would widen the policy. */
export function checkConnections(v: unknown): Record<string, ConnectionPolicy> {
  const bad = (why: string): never => { throw Object.assign(new Error(`connections: ${why}`), { status: 400 }); };
  if (!isObj(v)) return bad('not an object');
  for (const [name, c] of Object.entries(v)) {
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(name) || name === 'arigami' || !isObj(c)) return bad(`invalid connection ${name}`);
    for (const [k, x] of Object.entries(c)) {
      const ok = k === 'read' || k === 'write' || k === 'noAsk' ? typeof x === 'boolean'
        : k === 'tools' ? isObj(x) && Object.values(x).every((t) => t === 'allow' || t === 'block')
        : k === 'kind' ? isObj(x) && Object.values(x).every((t) => t === 'read' || t === 'write')
        : k === 'rules' ? Array.isArray(x) && x.every((r) => isObj(r) && !!r.tool && typeof r.tool === 'string' && !!r.path && typeof r.path === 'string'
          && (r.op === 'in' ? Array.isArray(r.value) : r.op === 'glob' ? typeof r.value === 'string' : r.op === 'regex' ? isRegex(r.value) : (r.op === 'eq' || r.op === 'not') && r.value !== undefined))
        : k === 'scripts' ? isObj(x) && Object.values(x).every((t) => typeof t === 'string' && !!t.trim() && t.length <= 20_000)
        : false;
      if (!ok) return bad(`${name}.${k} is invalid`);
    }
  }
  return v as Record<string, ConnectionPolicy>;
}

export const kindOf = (c: ConnectionPolicy, t: ToolDef): Kind => own(c.kind, t.name) ?? (t.annotations?.readOnlyHint === true ? 'read' : 'write');

/** Why this tool is closed whatever its arguments, or null. */
function closed(c: ConnectionPolicy, t: ToolDef): string | null {
  const per = own(c.tools, t.name);
  if (per === 'allow') return null;
  if (per === 'block') return `tool ${t.name} is blocked`;
  const kind = kindOf(c, t);
  return c[kind] === false ? `${kind} tools are off` : null;
}

/** `*` = any text. Left to right, no backtracking. */
function glob(pattern: string, v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const [first, ...rest] = pattern.split('*');
  const last = rest.pop();
  if (last === undefined) return v === first;
  if (!v.startsWith(first)) return false;
  let at = first.length;
  for (const part of rest) {
    const i = v.indexOf(part, at);
    if (i < 0) return false;
    at = i + part.length;
  }
  return v.length - at >= last.length && v.endsWith(last);
}

function meets(r: Rule, v: unknown): boolean {
  if (Array.isArray(v) && v.length) return v.every((x) => meets(r, x));
  const is = (x: unknown) => JSON.stringify(x) === JSON.stringify(v);
  if (r.op === 'glob') return glob(r.value as string, v);
  if (r.op === 'not') return !(Array.isArray(r.value) ? r.value : [r.value]).some(is);
  return r.op === 'in' ? (r.value as unknown[]).some(is) : is(r.value);
}

/** The first rule the call breaks, or null. An absent argument breaks `eq` / `in`. */
function broken(c: ConnectionPolicy, tool: string, args: unknown): string | null {
  for (const r of c.rules || []) {
    if ((r.tool !== tool && r.tool !== '*') || r.op === 'regex') continue;
    if (!meets(r, r.path.split('.').reduce(own, args))) return `${r.path} must ${r.op === 'not' ? 'not be' : r.op === 'in' ? 'be one of' : r.op === 'glob' ? 'match' : 'be'} ${JSON.stringify(r.value)}`;
  }
  return null;
}

/** Two scripts of one tool as one: both must allow. */
const both = (a: string, b: string): string => `async (call, session, lookup) => {\n  const first = await (${a}\n  )(call, session, lookup);\n  if (!first || first.allow !== true) return first;\n  return (${b}\n  )(call, session, lookup);\n}`;

/** Connection policies of several layers as one: on only where all have it, every restriction kept. */
export function mergeConnections(layers: Record<string, ConnectionPolicy>[]): Record<string, ConnectionPolicy> {
  const out: Record<string, ConnectionPolicy> = {};
  for (const name of Object.keys(layers[0] || {})) {
    const each = layers.map((l) => own(l, name) as ConnectionPolicy | undefined);
    if (each.some((c) => !c)) continue;
    const c = each as ConnectionPolicy[];
    const tools: Record<string, 'allow' | 'block'> = {};
    const scripts: Record<string, string> = {};
    for (const t of new Set(c.flatMap((x) => Object.keys(x.tools || {})))) {
      if (c.some((x) => own(x.tools, t) === 'block')) tools[t] = 'block';
      else if (c.every((x) => own(x.tools, t) === 'allow')) tools[t] = 'allow';
      else if (c.some((x) => x.read === false || x.write === false)) tools[t] = 'block'; // allowed in one, a closed group in another
    }
    for (const x of c) for (const [t, code] of Object.entries(x.scripts || {})) {
      scripts[t] = !scripts[t] || scripts[t] === code ? code : both(scripts[t], code);
    }
    const rules = c.flatMap((x) => x.rules || []);
    // a write override wins where layers differ: it is the narrower reading of a tool
    const kind = Object.assign({}, ...c.map((x) => x.kind || {}), ...c.map((x) => Object.fromEntries(Object.entries(x.kind || {}).filter(([, k]) => k === 'write'))));
    out[name] = {
      ...(c.some((x) => x.read === false) ? { read: false } : {}), ...(c.some((x) => x.write === false) ? { write: false } : {}),
      ...(Object.keys(tools).length ? { tools } : {}), ...(Object.keys(kind).length ? { kind } : {}), ...(rules.length ? { rules } : {}),
      ...(Object.keys(scripts).length ? { scripts } : {}), ...(c.every((x) => x.noAsk) ? { noAsk: true } : {}),
    };
  }
  return out;
}

/** One layer's policy for a connection: 'open' (its tool list names the server), null = off. Read live, so an edit of
 *  the profile reaches every session that runs under it; a deleted profile closes everything. */
function policyOf(l: ProfileLayer, server: string): ConnectionPolicy | 'open' | null {
  if (!l.ref) return 'open'; // an inline narrowing: only its tool list counts
  const spec = specOf(l.ref);
  if (!spec) return null;
  return own(spec.connections, server) ?? (l.tools && serverTouched({ slug: '', tools: l.tools, domains: null, autoApprove: [] }, server) ? 'open' : null);
}

/** What said no — the Permissions page offers "allow from now on" by it. */
export type Cause = 'off' | 'group' | 'tool' | 'rule' | 'script' | 'ask' | 'allowlist';

/** Every layer of the profile must allow. `args` undefined = may the tool be offered at all (tools/list)? */
export function checkConnection(p: SessionProfile, server: string, tool: ToolDef, args?: unknown, asks = false, trying?: ConnectionPolicy): Verdict & { cause?: Cause; profileId?: string } {
  for (const l of p.layers) {
    const c = trying ?? policyOf(l, server);
    // `asks`: for a Full session this tool files a card. Nobody may be there to press Send, so it runs or is blocked.
    if (c && asks && (l.ref || trying) && (c === 'open' || !c.noAsk)) return { allow: false, reason: `${tool.name} sends to a person and "don't ask again" is not set for ${server} (profile ${l.name})`, cause: 'ask', profileId: l.ref };
    const shut = c && c !== 'open' ? closed(c, tool) : null;
    const why = c === 'open' ? null : !c ? `connection ${server} is off` : shut || (args === undefined ? null : broken(c, tool.name, args));
    if (why) return { allow: false, reason: `${why} (profile ${l.name})`, cause: !c ? 'off' : shut ? (shut.endsWith('tools are off') ? 'group' : 'tool') : 'rule', profileId: l.ref };
  }
  // a say-so of the owner's, in a named profile: one narrowed inline, or with no layer at all, carries none
  if (asks && !trying && !p.layers.some((l) => l.ref)) return { allow: false, reason: `${tool.name} sends to a person and no named profile of this session says "don't ask again" for ${server}`, cause: 'ask' };
  return { allow: true };
}

/** The layer's regex rules for a tool, as a policy script. */
const regexScript = (rules: Rule[]): string => `(call) => {
  for (const r of ${JSON.stringify(rules)}) {
    const v = r.path.split('.').reduce((o, k) => (o !== null && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), call.args);
    const all = Array.isArray(v) ? v : [v];
    if (!all.length || !all.every((x) => typeof x === 'string' && new RegExp('^(?:' + r.value + ')$').test(x))) return { allow: false, reason: r.path + ' must match /' + r.value + '/' };
  }
  return { allow: true };
}`;

/** A policy's regex rules for a tool, as scripts (none = []). */
export const regexRules = (c: ConnectionPolicy, tool: string): string[] => {
  const r = (c.rules || []).filter((x) => x.op === 'regex' && (x.tool === tool || x.tool === '*'));
  return r.length ? [regexScript(r)] : [];
};

/** What this call must also pass in the isolate: per layer, its regex rules and its script for the tool. */
export function scriptsFor(p: SessionProfile, server: string, tool: string): { code: string; policy: ConnectionPolicy; profile: string; profileId?: string }[] {
  return p.layers.flatMap((l) => {
    const c = policyOf(l, server);
    if (!c || c === 'open') return [];
    return [...regexRules(c, tool), ...(own(c.scripts, tool) ? [own(c.scripts, tool)] : [])].map((code) => ({ code, policy: c, profile: l.name, profileId: l.ref }));
  });
}

// ---- blocked calls (for the Permissions tab): who, what, why — never the arguments ---------------------------------

const FILE = () => path.join(ARIGAMI_DIR, 'blocked-calls.jsonl');
const KEEP = 1 << 20;

export function recordBlocked(s: { id: string; title?: string; profile?: SessionProfile | null }, tool: string, reason = '', cause: Cause = 'allowlist', profileId?: string): void {
  try {
    if ((fs.statSync(FILE(), { throwIfNoEntry: false })?.size || 0) > KEEP) fs.renameSync(FILE(), `${FILE()}.1`);
    // the library profiles behind it, kept now: a session (and a copy of its own) may be gone when this is read
    const copies = readStore().sessions || {};
    const library = (id?: string) => (!id ? [] : id.startsWith('@') ? Object.keys(copies[id.slice(1)]?.base || {}) : [id]);
    const by = library(profileId);
    const row = { ts: new Date().toISOString(), session: s.id, title: s.title?.slice(0, 120), profile: s.profile?.name, tool: tool.slice(0, 200), reason: reason.slice(0, 300), cause, profileId, by: by.length === 1 ? by[0] : undefined, profiles: [...new Set(refsOf(s.profile).flatMap(library))] };
    fs.appendFileSync(FILE(), JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch (e) {
    console.error('[policy] blocked call not recorded:', (e as Error).message);
  }
}

/** Newest first, sessions that are gone included; `profile`: only those that came from that library profile. */
export function readBlocked(limit = 300, profile = ''): any[] {
  const read = (f: string): any[] => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return [...read(`${FILE()}.1`), ...read(FILE())].filter((b) => !profile || (b.profiles || [b.profileId]).includes(profile)).slice(-limit).reverse();
}
