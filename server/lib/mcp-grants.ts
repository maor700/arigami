// Remote MCP grants held by the HOST, not by an engine.
//
// Before: connecting Linear meant `claude mcp login linear` — the token lived in
// Claude Code's own credentials for that account, and Codex needed a second
// `codex mcp login`. Each engine (and each Claude account) held its own grant,
// and the calls went straight from the engine to the vendor, past the host.
//
// Now the host runs the OAuth itself (MCP SDK `auth()`: discovery, dynamic
// client registration, PKCE, refresh) and keeps ONE grant per name here. Every
// session of every engine reaches the vendor through the MCP gateway
// (/__mcp/s/<name>), which holds the only live client for that grant — so a
// login serves Claude and Codex alike, survives an account switch, and every
// call passes the host (where the outbound gate lives).
//
// The file is $ARIGAMI_DIR/mcp-grants.json, 0600, and machine-local: tokens,
// the registered client, the PKCE verifier while a login is open. Nothing here
// is ever returned by an API — callers get names, states and authorize URLs.
//
// Names are the grant names the catalog already uses (`linear`,
// `linear--<agent>`), so tools stay `mcp__linear__*`; a gateway entry of the
// same name in --mcp-config replaces a CLI-configured one (measured on Claude
// Code: the dynamic server wins and the user-scope one is never contacted).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ARIGAMI_DIR } from './instance.js';
import { mcpOAuthClientMetadata } from './mcp-oauth-client.js';

export interface Grant {
  name: string;
  slug: string;
  owner: string;
  url: string;
  auth: 'oauth' | 'bearer';
  at: string;
  /** OAuth: the redirect the client was registered with. */
  redirect?: string;
  clientMetadataUrl?: string;
  scope?: string;
  client?: Record<string, unknown>;
  tokens?: Record<string, unknown>;
  verifier?: string;
  discovery?: Record<string, unknown>;
  /** bearer: the header the vendor wants. */
  header?: { name: string; value: string };
  /** The vendor refused the refresh — a person has to sign in again. */
  needsLogin?: boolean;
}

export const grantsFile = (): string => path.join(ARIGAMI_DIR, 'mcp-grants.json');

function readAll(): Record<string, Grant> {
  try {
    const j = JSON.parse(fs.readFileSync(grantsFile(), 'utf8'));
    return j && typeof j.grants === 'object' ? j.grants : {};
  } catch {
    return {};
  }
}
function writeAll(grants: Record<string, Grant>): void {
  const file = grantsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, grants }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function patch(name: string, fn: (g: Grant) => Grant | null): void {
  const all = readAll();
  const next = all[name] ? fn(all[name]) : null;
  if (next) all[name] = next;
  else delete all[name];
  writeAll(all);
}

export const getGrant = (name: string): Grant | null => readAll()[name] ?? null;
export const listGrants = (): Grant[] => Object.values(readAll());

/** A grant the host can call with right now. */
export function isLive(name: string): boolean {
  const g = getGrant(name);
  if (!g || g.needsLogin) return false;
  if (g.auth === 'bearer') return !!g.header?.value;
  return !!(g.tokens && (g.tokens.access_token || g.tokens.refresh_token));
}

/** Is this name held by the host (live or not)? Then no engine should hold it. */
export const isHostHeld = (name: string): boolean => !!getGrant(name);

/** Grants a session acting as `owner` may use: its own, then the shared ones. */
export function grantsFor(owner: string): Grant[] {
  const all = listGrants().filter((g) => isLive(g.name));
  const bySlug = new Map<string, Grant>();
  for (const g of all) if (g.owner === 'global') bySlug.set(g.slug, g);
  if (owner !== 'global') for (const g of all) if (g.owner === owner) bySlug.set(g.slug, g);
  return [...bySlug.values()];
}

/**
 * How the host's own grants read in a server list (the /mcp panel, a session's
 * health map). `claude mcp list` cannot see them — it reports a CLI grant of the
 * same name instead, often a stale one — so these entries replace it.
 */
export function statusOverlay(owner: string): Record<string, { status: string; statusText: string; source: 'arigami' }> {
  const out: Record<string, { status: string; statusText: string; source: 'arigami' }> = {};
  for (const g of listGrants()) {
    if (g.owner !== 'global' && g.owner !== owner) continue;
    out[g.name] = isLive(g.name)
      ? { status: 'connected', statusText: 'connected via Arigami', source: 'arigami' }
      : { status: 'needs-auth', statusText: 'sign in again (Settings › Connections)', source: 'arigami' };
  }
  return out;
}

export function remove(name: string): boolean {
  const had = !!getGrant(name);
  patch(name, () => null);
  dropClient(name);
  return had;
}

/** bearer: store the header the vendor wants (GitHub: `Authorization: Bearer <token>`). */
export function saveBearer(g: { name: string; slug: string; owner: string; url: string }, header: { name: string; value: string }): void {
  const all = readAll();
  all[g.name] = { ...g, auth: 'bearer', at: new Date().toISOString(), header };
  writeAll(all);
  dropClient(g.name);
}

// ---- OAuth -----------------------------------------------------------------------

/** One open sign-in, keyed by its `state` (the only thing the callback carries). */
interface Flow {
  name: string;
  state: string;
  status: 'awaiting' | 'done' | 'error';
  url: string | null;
  error: string | null;
  at: number;
  /** the consent runner's attempt at this sign-in (lib/consent-runner.ts) */
  auto?: AutoState;
}

export interface AutoState {
  status: 'running' | 'approved' | 'needs-person' | 'failed';
  reason?: string;
  at?: string;
  workspace?: string | null;
}

/** Record how the automatic attempt at `name`'s open sign-in is going. */
export function setAuto(name: string, auto: AutoState): void {
  const f = flowOf(name);
  if (f) f.auto = auto;
}
const flows = new Map<string, Flow>(); // by state
const FLOW_MS = 15 * 60_000;
const flowOf = (name: string): Flow | null => {
  let best: Flow | null = null;
  for (const f of flows.values()) if (f.name === name && (!best || f.at > best.at)) best = f;
  return best;
};
function sweepFlows(): void {
  for (const [k, f] of flows) if (Date.now() - f.at > FLOW_MS) flows.delete(k);
}

class HostProvider {
  constructor(
    private name: string,
    private redirect: string,
    private flow: Flow | null = null
  ) {}
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata() {
    return mcpOAuthClientMetadata(this.redirect) as any;
  }
  get clientMetadataUrl() {
    return getGrant(this.name)?.clientMetadataUrl;
  }
  state() {
    return this.flow?.state || randomBytes(16).toString('hex');
  }
  clientInformation() {
    const g = getGrant(this.name);
    return g?.client && g.redirect === this.redirect ? (g.client as any) : undefined;
  }
  saveClientInformation(info: any) {
    patch(this.name, (g) => ({ ...g, client: info, redirect: this.redirect }));
  }
  tokens() {
    // During a sign-in the vendor must be asked afresh; the grant's current
    // tokens stay in place (and keep working) until the new ones arrive.
    if (this.flow) return undefined;
    return getGrant(this.name)?.tokens as any;
  }
  saveTokens(tokens: any) {
    const scope = getGrant(this.name)?.scope;
    if (scope && tokens.scope !== undefined) {
      const allowed = new Set(scope.split(' '));
      const returned = tokens.scope.trim().split(/\s+/).filter(Boolean);
      if (returned.some((permission: string) => !allowed.has(permission))) {
        throw new Error('The vendor returned OAuth permissions outside the requested scopes');
      }
    }
    patch(this.name, (g) => ({ ...g, tokens, needsLogin: false, verifier: undefined, at: new Date().toISOString() }));
  }
  redirectToAuthorization(url: URL) {
    if (this.flow) this.flow.url = url.toString();
    // Outside a sign-in (a live client whose refresh was refused) the grant is
    // gone: mark it, and let the host try to sign in again by itself.
    else {
      patch(this.name, (g) => ({ ...g, needsLogin: true }));
      try {
        needsLoginHook?.(this.name);
      } catch {
        /* the hook must never break a tool call */
      }
    }
  }
  saveCodeVerifier(v: string) {
    patch(this.name, (g) => ({ ...g, verifier: v }));
  }
  codeVerifier() {
    const v = getGrant(this.name)?.verifier;
    if (!v) throw new Error('no sign-in in progress');
    return v;
  }
  saveDiscoveryState(d: any) {
    patch(this.name, (g) => ({ ...g, discovery: d }));
  }
  discoveryState() {
    return getGrant(this.name)?.discovery as any;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    patch(this.name, (g) => {
      const n = { ...g };
      if (scope === 'all' || scope === 'client') delete n.client;
      if (scope === 'all' || scope === 'tokens') delete n.tokens;
      if (scope === 'all' || scope === 'verifier') delete n.verifier;
      if (scope === 'all' || scope === 'discovery') delete n.discovery;
      return n;
    });
  }
}

let needsLoginHook: ((name: string) => void) | null = null;
/** api.ts: called when a grant's refresh was refused (a silent re-consent starts there). */
export function onNeedsLogin(fn: (name: string) => void): void {
  needsLoginHook = fn;
}

export type FetchFn = (url: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Start a sign-in. Returns the vendor's authorize URL for a person to open;
 * `status:'done'` when the grant was still good and nothing had to be asked.
 */
export async function startLogin(
  g: { name: string; slug: string; owner: string; url: string },
  redirect: string,
  opts: { fetchFn?: FetchFn; clientMetadataUrl?: string; scope?: string } = {}
): Promise<{ status: Flow['status']; url: string | null; error: string | null }> {
  sweepFlows();
  if (opts.clientMetadataUrl && new URL(opts.clientMetadataUrl).protocol !== 'https:') {
    return { status: 'error', url: null, error: 'Open the cockpit on its public HTTPS address to connect this server' };
  }
  const all = readAll();
  const prev = all[g.name];
  // A sign-in that is started but never finished must not cost the grant it
  // replaces unless it changes the permitted scopes. A client
  // registered for this same redirect is kept (re-registering every time would
  // litter the vendor); a different redirect means a new registration.
  const keepClient = prev?.redirect === redirect && prev?.clientMetadataUrl === opts.clientMetadataUrl && prev?.client;
  const keepTokens = prev?.scope === opts.scope;
  all[g.name] = {
    ...(prev || {}),
    ...g,
    auth: 'oauth',
    clientMetadataUrl: opts.clientMetadataUrl,
    scope: opts.scope,
    ...(keepTokens ? {} : { tokens: undefined }),
    ...(keepClient ? { client: prev!.client, redirect } : { client: undefined, redirect }),
  };
  writeAll(all);
  if (!keepTokens) dropClient(g.name);
  for (const [k, f] of flows) if (f.name === g.name) flows.delete(k);
  const flow: Flow = { name: g.name, state: randomBytes(24).toString('hex'), status: 'awaiting', url: null, error: null, at: Date.now() };
  flows.set(flow.state, flow);
  const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js');
  try {
    const r = await auth(new HostProvider(g.name, redirect, flow) as any, {
      serverUrl: g.url,
      scope: opts.scope,
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn as any } : {}),
    });
    if (r === 'AUTHORIZED') flow.status = 'done';
  } catch (e) {
    flow.status = 'error';
    flow.error = (e as Error).message;
  }
  return { status: flow.status, url: flow.url, error: flow.error };
}

/** The vendor redirected back: exchange the code. Unknown or stale state → refused. */
export async function finishLogin(state: string, code: string, opts: { fetchFn?: FetchFn } = {}): Promise<{ ok: boolean; name: string | null; error?: string }> {
  sweepFlows();
  const flow = flows.get(state);
  if (!flow) return { ok: false, name: null, error: 'this sign-in is unknown or expired — start it again' };
  if (flow.status === 'done') return { ok: true, name: flow.name };
  const g = getGrant(flow.name);
  if (!g?.redirect) return { ok: false, name: flow.name, error: 'no sign-in in progress' };
  const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js');
  try {
    const r = await auth(new HostProvider(flow.name, g.redirect, flow) as any, {
      serverUrl: g.url,
      authorizationCode: code,
      scope: g.scope,
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn as any } : {}),
    });
    if (r !== 'AUTHORIZED') throw new Error('the vendor did not issue a token');
    flow.status = 'done';
    dropClient(flow.name);
    return { ok: true, name: flow.name };
  } catch (e) {
    flow.status = 'error';
    flow.error = (e as Error).message;
    return { ok: false, name: flow.name, error: flow.error };
  }
}

/** A person pasted the URL their browser landed on (the redirect could not reach the host). */
export async function finishFromPaste(name: string, pasted: string, opts: { fetchFn?: FetchFn } = {}): Promise<{ ok: boolean; error?: string }> {
  let code = '';
  let state = '';
  try {
    const u = new URL(pasted.trim());
    code = u.searchParams.get('code') || '';
    state = u.searchParams.get('state') || '';
  } catch {
    // A bare code (what some vendors show on their own page): it belongs to the
    // latest sign-in this host opened for this name.
    code = pasted.trim().split('#')[0];
    state = flowOf(name)?.state || '';
    if (!/^[\w.~-]{4,}$/.test(code)) return { ok: false, error: 'paste the whole address the browser ended on (it contains ?code=…&state=…)' };
  }
  const flow = flows.get(state);
  if (!code || !flow || flow.name !== name) return { ok: false, error: 'that address does not belong to this sign-in — start it again' };
  const r = await finishLogin(state, code, opts);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

export function loginStatus(name: string): { status: Flow['status'] | 'none'; url: string | null; error: string | null; auto?: AutoState } {
  const f = flowOf(name);
  // An open sign-in that has not finished yet is what the caller is waiting on,
  // even when an older grant of the same name is still live underneath it.
  if (f && f.status === 'awaiting') return { status: 'awaiting', url: f.url, error: null, ...(f.auto ? { auto: f.auto } : {}) };
  if (isLive(name) && (!f || f.status !== 'error')) return { status: 'done', url: null, error: null, ...(f?.auto ? { auto: f.auto } : {}) };
  return f ? { status: f.status, url: f.url, error: f.error, ...(f.auto ? { auto: f.auto } : {}) } : { status: 'none', url: null, error: null };
}

export function cancelLogin(name: string): void {
  for (const [k, f] of flows) if (f.name === name) flows.delete(k);
}

// ---- the one live client per grant ----------------------------------------------

type McpClient = import('@modelcontextprotocol/sdk/client/index.js').Client;
const clients = new Map<string, Promise<McpClient>>();

export function dropClient(name: string): void {
  const p = clients.get(name);
  clients.delete(name);
  p?.then((c) => c.close()).catch(() => {});
}

/** The host's client for this grant (refreshes its token as needed). */
export async function clientFor(name: string): Promise<McpClient> {
  const have = clients.get(name);
  if (have) return have;
  const g = getGrant(name);
  if (!g || !isLive(name)) throw new Error(`${name} is not connected — a person has to sign in again (Settings › Connections)`);
  const made = (async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const transport = new StreamableHTTPClientTransport(new URL(g.url), {
      ...(g.auth === 'oauth' ? { authProvider: new HostProvider(name, g.redirect || '') as any } : {}),
      ...(g.auth === 'bearer' && g.header ? { requestInit: { headers: { [g.header.name]: g.header.value } } } : {}),
    });
    const client = new Client({ name: 'arigami', version: '0.1.0' }, (await import('./mcp-validator.js')).mcpClientOptions());
    transport.onclose = () => clients.delete(name);
    await client.connect(transport);
    return client;
  })();
  clients.set(name, made);
  made.catch(() => clients.delete(name));
  return made;
}

/** Call one tool through the host's client; a dropped connection is retried once. */
export async function callTool(name: string, tool: string, args: Record<string, unknown>): Promise<any> {
  try {
    return await (await clientFor(name)).callTool({ name: tool, arguments: args || {} });
  } catch (e) {
    if (getGrant(name)?.needsLogin) throw e;
    dropClient(name);
    return await (await clientFor(name)).callTool({ name: tool, arguments: args || {} });
  }
}

/** An approved send: the connection is checked first, then the call is made exactly ONCE — a retry after a timeout could send twice. */
export async function callToolOnce(name: string, tool: string, args: Record<string, unknown>): Promise<any> {
  await (await clientFor(name)).ping({ timeout: 10_000 }).catch(() => dropClient(name));
  return await (await clientFor(name)).callTool({ name: tool, arguments: args || {} });
}

/** Close every client (host shutdown, tests). */
export async function closeAll(): Promise<void> {
  const all = [...clients.values()];
  clients.clear();
  await Promise.all(all.map((p) => p.then((c) => c.close()).catch(() => {})));
}
