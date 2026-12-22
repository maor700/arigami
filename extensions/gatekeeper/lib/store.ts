// The gatekeeper's own store — and the ONLY place its bot credentials live.
//
//   $ARIGAMI_DIR/gatekeeper/            (0700)
//     identities.json   0600  the bot credentials (GitHub App key, Slack bot token, Linear key, Sentry tokens)
//     config.json       0600  scope: the repo, the incident channel, operators, the Linear team, the Sentry project…
//     state.json        0600  thread bindings per session, approvals already used, branches pushed
//     audit.log         0600  one JSON line per decision (allowed / refused / failed) — what an auditor reads
//     git/<session>.git       bare mirrors the gatekeeper pushes from (never the session's own repo)
//
// Credentials never go into a session's env, argv, files or tool results, nor into extensions.json (whose secrets
// become a tool server's env). This process reads them per call; a status view shows only which ones are set.
import fs from 'node:fs';
import path from 'node:path';
import type { Binding } from './decide.ts';
import { SERVICES } from '../services/index.ts';

// NEVER default to $HOME/.arigami: a test (or any caller) that loaded this before setting its own dir would read/write
// — and append audit lines to — the operator's LIVE gatekeeper state. The product always sets one of these: the host
// and tests set ARIGAMI_DIR (server/lib/instance.ts), the sidecar chart sets GATEKEEPER_DIR. If neither is set, refuse.
function resolveDir(): string {
  const d = process.env.GATEKEEPER_DIR || (process.env.ARIGAMI_DIR ? path.join(process.env.ARIGAMI_DIR, 'gatekeeper') : '');
  if (!d) throw new Error('gatekeeper: set GATEKEEPER_DIR or ARIGAMI_DIR — refusing to default to $HOME/.arigami (would touch live state)');
  return d;
}
export const DIR = resolveDir();
const f = (n: string) => path.join(DIR, n);

/** The bot credentials, by service (each service declares its fields). */
export type Identities = Record<string, Record<string, string | undefined> | undefined>;

export interface Operator { id: string; name?: string }

/** The scope: one section per service (its defaults are the service's), plus the core's own `approvals`. */
export interface Config {
  approvals: { maxAgeMin: number; verbs: Record<string, string[]> };
  [service: string]: any;
}

export const DEFAULT_CONFIG: Config = {
  ...Object.fromEntries(SERVICES.map((sv) => [sv.name, JSON.parse(JSON.stringify(sv.defaults))])),
  approvals: { maxAgeMin: 240, verbs: {} },
};

export interface GkState {
  bindings: Record<string, Binding>;
  consumed: Record<string, { action: string; target: string; session: string; at: string }>;
}

function ensureDir(): void {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DIR, 0o700); } catch { /* not ours to fix */ }
}

function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(f(name), 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(name: string, v: unknown): void {
  ensureDir();
  const tmp = `${f(name)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f(name));
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
function deepMerge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over === undefined ? base : (over as T));
  const out: Record<string, any> = { ...(base as any) };
  for (const [k, v] of Object.entries(over)) out[k] = k in out && isObj(out[k]) && isObj(v) ? deepMerge(out[k], v) : v;
  return out as T;
}

// MANAGED mode — the gatekeeper runs as a sidecar (Helm chart `isolation.gatekeeper`): the identities and the scope come
// from files the deployment mounts read-only into this container only (a Secret and a ConfigMap), and nothing inside the
// pod can change them — not the tab, not a session that reaches this process over the pod's loopback. State, the audit
// log and the push mirrors stay in DIR. Read per call, so a test (or a remount) needs no restart.
export const managedFiles = () => ({ identities: process.env.GATEKEEPER_IDENTITIES_FILE || '', config: process.env.GATEKEEPER_CONFIG_FILE || '' });
export const isManaged = (): boolean => { const m = managedFiles(); return !!(m.identities || m.config); };
export class ManagedError extends Error {
  constructor(what: string) { super(`${what} is managed by the deployment (read-only here)`); }
}
function readFileJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}

export const readConfig = (): Config => {
  const file = managedFiles().config;
  return deepMerge(DEFAULT_CONFIG, file ? readFileJson(file, {}) : readJson('config.json', {}));
};
export const readIdentities = (): Identities => {
  const file = managedFiles().identities;
  return file ? readFileJson<Identities>(file, {}) : readJson<Identities>('identities.json', {});
};
export const readState = (): GkState => {
  const s = readJson<Partial<GkState>>('state.json', {});
  return { bindings: isObj(s.bindings) ? (s.bindings as any) : {}, consumed: isObj(s.consumed) ? (s.consumed as any) : {} };
};

export function writeConfig(c: Config): Config {
  if (managedFiles().config) throw new ManagedError('the gatekeeper configuration');
  writeJson('config.json', c);
  return readConfig();
}
export function writeIdentities(i: Identities): void {
  if (managedFiles().identities) throw new ManagedError('the bot identities');
  writeJson('identities.json', i);
}
export function updateState(fn: (s: GkState) => void): GkState {
  const s = readState();
  fn(s);
  writeJson('state.json', s);
  return s;
}

/** Which credentials are set — never their values. */
export function identityStatus(i: Identities = readIdentities()) {
  return Object.fromEntries(SERVICES.map((sv) => [sv.name, Object.fromEntries(sv.identity.fields.map((f) => [f, !!i[sv.name]?.[f]]))]));
}

// ---- the audit log -------------------------------------------------------------------------------------------------

export interface AuditEntry {
  session: string | null;
  profile?: string | null;
  tool: string;
  action?: string;
  target?: string;
  decision: 'allowed' | 'refused' | 'failed' | 'config';
  reason?: string;
  approval?: Record<string, unknown>;
  result?: Record<string, unknown>;
}

const SECRETISH = /(xox[abposr]-[A-Za-z0-9-]{8,}|gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lin_api_[A-Za-z0-9]{20,}|sntrys_[A-Za-z0-9_=-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;
/** Belt and braces: whatever an upstream error echoes, a token shape never reaches the log or a tool result. */
export const redact = (s: string): string => String(s).replace(SECRETISH, '[redacted]');

export function audit(e: AuditEntry): void {
  try {
    ensureDir();
    const line = JSON.stringify({ ts: new Date().toISOString(), ...e, reason: e.reason ? redact(e.reason).slice(0, 500) : undefined });
    fs.appendFileSync(f('audit.log'), line + '\n', { mode: 0o600 });
  } catch {
    /* an audit failure must not turn into an allowed call — callers decide before they log */
  }
}

export function auditTail(n = 200): Record<string, unknown>[] {
  try {
    const lines = fs.readFileSync(f('audit.log'), 'utf8').trim().split('\n').slice(-Math.max(1, Math.min(2000, n)));
    return lines.map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
  } catch {
    return [];
  }
}

export const mirrorDir = (session: string) => path.join(DIR, 'git', `${session.replace(/[^A-Za-z0-9_-]/g, '_')}.git`);
export const AUDIT_FILE = () => f('audit.log');
