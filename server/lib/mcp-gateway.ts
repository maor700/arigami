// The MCP gateway: every session's MCP servers served by the host over HTTP,
// instead of a stdio process per server per session.
//
//   /__mcp/s/arigami        the host tools — built in-process per request from
//                           mcp/host-mcp.js's createArigamiServer(), bound to the
//                           calling session
//   /__mcp/s/ext-<name>     an extension's tools — ONE process per extension,
//                           shared by every session; the caller rides along in
//                           each call's _meta (mcp/ext-mcp.js SHARED mode)
//   /__mcp/s/composio-mcp   Composio, in-process, with the host's key and the
//                           session owner's connected accounts (composio-mcp.ts)
//   /__mcp/s/<grant>        a vendor's remote MCP server (Linear, Notion…) through
//                           the host's own grant (mcp-grants.ts) — one login for
//                           every engine and account
//
// Names stay what they were (mcp__arigami__*, mcp__ext-<name>__*), so agent
// allowlists and skills do not change.
//
// Why: on a busy host each session ran three MCP processes of ~45 MB — about
// 150 MB a session for servers that hold no state of their own. It is also
// the one place a tool call passes through for every engine, which later
// stages build on (one login per service, shared across engines).
//
// Who is calling is the bearer token: a session's own token, which the host
// already issues (auth.tokenForSession) and every engine already carries in
// ARIGAMI_TOKEN. Nothing else may call these endpoints.
//
// Stateless on purpose (no MCP session ids): a host restart would otherwise
// leave every engine holding an id the new process never issued.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { cfg, getSession } from '../state.js';
import { auth } from '../auth.js';
import * as extensions from '../extensions.js';
import { extRemoteUrl, remoteEndpoint } from './ext-remote.js';
import { isRestrictive, serverReachable, toolAllowed, checkToolCall } from '../agent-policy.js';
import { policyForSession, refsOf } from '../session-profile.js';
import { checkConnection, recordBlocked, scriptsFor, kindOf, type ToolDef, type Cause } from '../connection-policy.js';
import { runScript } from './policy-script.js';
import { rootOf } from './taint.js';
import { isOutbound, isExtOutbound } from './outbound.js';
import { ownerStdioServers } from './mcp-servers.js';
import { composioKey } from './composio-mcp.js';
import { HOME } from './platform.js';
import {
  GEMINI_BRIDGE_TOOLS_NAME,
  GEMINI_BRIDGE_CALL_NAME,
  GEMINI_DIRECT_ARIGAMI_TOOLS,
  GEMINI_BRIDGE_TOOL_DEFS,
  isGeminiGatewayBridged,
  filterBridgeTools,
  type McpToolDef,
  type ServerToolsEntry,
} from './gemini-mcp-bridge.js';

export const GATEWAY_PREFIX = '/__mcp/s/';
export const COMPOSIO_SERVER = 'composio-mcp';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

// How a sender's call becomes a card. api.ts owns cards and registers this at
// load; the gateway only needs it for in-process servers (Composio).
type FileOutbound = import('./composio-mcp.js').FileOutbound;
let fileOutbound: FileOutbound | null = null;
export function setOutboundFiler(f: FileOutbound): void {
  fileOutbound = f;
}

/** On unless ARIGAMI_MCP_GATEWAY=0 — the switch back to stdio servers. */
export function gatewayEnabled(): boolean {
  return process.env.ARIGAMI_MCP_GATEWAY !== '0';
}

export function gatewayUrl(name: string, base = cfg.hostBase || 'http://127.0.0.1:3099'): string {
  return `${base.replace(/\/+$/, '')}${GATEWAY_PREFIX}${name}`;
}

/**
 * Claude's --mcp-config entry. The token is NOT in the config: Claude expands
 * ${ARIGAMI_TOKEN} from the session's own env (measured), so it never lands in
 * argv where any local user could read it.
 */
export function claudeEntry(name: string): Record<string, unknown> {
  return { type: 'http', url: gatewayUrl(name), headers: { Authorization: 'Bearer ${ARIGAMI_TOKEN}' } };
}

/** Codex's [mcp_servers] entry: bearer_token_env_var reads the same env var. */
export function codexEntry(name: string): Record<string, unknown> {
  return { url: gatewayUrl(name), bearerEnv: 'ARIGAMI_TOKEN' };
}

export const ownerOf = (s: any): string => {
  const slug = typeof s?.metadata?.agent === 'string' && s.metadata.agent ? s.metadata.agent : null;
  return slug ? `agent:${slug}` : 'global';
};

// ---- shared extension processes ------------------------------------------------

type McpClient = import('@modelcontextprotocol/sdk/client/index.js').Client;
const extClients = new Map<string, Promise<McpClient>>();

/**
 * The one process for this extension server (keyed by its spec, so a changed
 * setting or a reloaded extension gets a fresh one and the old one is closed).
 */
async function extClient(name: string, spec: { command: string; args: string[]; cwd: string; env: Record<string, string> }): Promise<McpClient> {
  const key = name + ':' + createHash('sha1').update(JSON.stringify(spec)).digest('hex').slice(0, 12);
  const have = extClients.get(key);
  if (have) return have;
  for (const [k, p] of extClients) {
    if (k.startsWith(name + ':')) {
      extClients.delete(k);
      p.then((c) => c.close()).catch(() => {});
    }
  }
  const made = (async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    // An extension served by a sidecar (lib/ext-remote.ts): no child process here, the remote one holds the code and
    // whatever it needs. The caller still rides in each call's _meta, exactly as with a local shared process.
    const remote = extRemoteUrl(String(spec.env?.EXT_NAME || ''));
    if (remote) {
      const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const transport = new StreamableHTTPClientTransport(remoteEndpoint(remote, 'shared'));
      const client = new Client({ name: 'arigami-gateway', version: '0.1.0' }, (await import('./mcp-validator.js')).mcpClientOptions());
      transport.onclose = () => extClients.delete(key);
      await client.connect(transport);
      return client;
    }
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    // The host's own env minus any session identity; the caller comes per call.
    const { ARIGAMI_SESSION_ID: _s, ARIGAMI_TOKEN: _t, ...base } = process.env as Record<string, string>;
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, cwd: spec.cwd, env: { ...base, ...spec.env, EXT_SHARED: '1' } });
    const client = new Client({ name: 'arigami-gateway', version: '0.1.0' }, (await import('./mcp-validator.js')).mcpClientOptions());
    transport.onclose = () => extClients.delete(key); // it died — the next call starts a new one
    await client.connect(transport);
    return client;
  })();
  extClients.set(key, made);
  made.catch(() => extClients.delete(key));
  return made;
}

/** Close every shared extension process (host shutdown, tests). */
export async function closeShared(): Promise<void> {
  const all = [...extClients.values()];
  extClients.clear();
  await Promise.all(all.map((p) => p.then((c) => c.close()).catch(() => {})));
}

/** A server's tools. Every page for a restricted session — its policy knows a tool by its definition; for a Full one the
 *  first page, as always. */
async function toolsOf(client: McpClient, session: any): Promise<any[]> {
  const out: any[] = [];
  const seen = new Set<string>();
  for (let cursor: string | undefined; ; ) {
    const r = (await client.listTools(cursor ? { cursor } : undefined)) as any;
    out.push(...(r.tools || []));
    cursor = r.nextCursor;
    if (!session.profile || !cursor || seen.has(cursor) || seen.size >= 50) return out;
    seen.add(cursor);
  }
}

// ---- the connection policy of a restricted session -----------------------------------------------------------------

const TOOLS_MS = 60_000;
const toolLists = new Map<string, { at: number; tools: ToolDef[] }>();
const blocked = (reason: string) => ({ content: [{ type: 'text', text: `[arigami policy] blocked: ${reason}. It stays blocked for this session: do not wait or ask — continue another way, or report what you could not do.` }], isError: true });

/** Puts the session's policy in front of one server's tools (connection-policy.ts). A Full session: `list` and `call`
 *  themselves. Every server of this gateway except the host's own goes through here. */
export function guard<R>(session: any, name: string, list: () => Promise<any[]>, call: (tool: string, args: any) => Promise<R>, asks: (tool: string) => boolean = () => false) {
  if (!session.profile) return { list, call };
  const full = (tool: string) => `mcp__${name}__${tool}`;
  type No = { reason: string; cause?: Cause; profileId?: string };
  const refusal = (t: ToolDef, args?: unknown): No | null => {
    // the connection first: it names the profile that said no
    const w = checkConnection(session.profile, name, t, args, asks(t.name));
    const v = w.allow ? checkToolCall(policyForSession(session), full(t.name), args) : w;
    return v.allow ? null : { reason: v.reason || 'not allowed', ...(w.allow ? {} : { cause: w.cause, profileId: w.profileId }) };
  };
  const tools = async (fresh = false): Promise<ToolDef[]> => {
    const key = `${name} ${ownerOf(session)}`;
    const have = toolLists.get(key);
    if (have && !fresh && Date.now() - have.at < TOOLS_MS) return have.tools;
    const got = await list();
    toolLists.set(key, { at: Date.now(), tools: got });
    return got;
  };
  // Every script of the tool must say allow. Its lookup reaches the READ tools of this same connection only.
  const scripted = async (tool: string, args: any, defs: ToolDef[]): Promise<No | null> => {
    const scripts = scriptsFor(session.profile, name, tool);
    if (!scripts.length) return null;
    const facts = { id: session.id, profile: session.profile.name, ...Object.fromEntries(Object.entries(await callerFacts(session)).filter(([k]) => /lineage|cwd|createdAt|origin/.test(k)).map(([k, v]) => [k.slice(8), v])) };
    for (const s of scripts) {
      const v = await runScript(s.code, { connection: name, tool, args }, facts, async (t, a) => {
        const def = defs.find((d) => d.name === t);
        if (!def || kindOf(s.policy, def) !== 'read' || isOutbound(t)) throw new Error(`lookup: ${t} is not a read tool of ${name}`);
        const r = (await call(t, a)) as any;
        const text = (r?.content || []).map((x: any) => x?.text || '').join('');
        if (r?.isError) throw new Error(`lookup: ${text.slice(0, 200)}`);
        try { return JSON.parse(text); } catch { return text; }
      });
      if (!v.allow) return { reason: `${v.reason} (profile ${s.profile})`, cause: 'script', profileId: s.profileId };
    }
    return null;
  };
  return {
    list: async () => (await tools(true)).filter((t) => !refusal(t)) as any[],
    call: async (tool: string, args: any): Promise<R | ReturnType<typeof blocked>> => {
      let why: No | null;
      try {
        const defs = await tools();
        const def = defs.find((t) => t.name === tool);
        why = def ? refusal(def, args) || (await scripted(tool, args, defs)) : { reason: `${name} has no tool ${tool}`, cause: 'tool' };
      } catch (e) {
        why = { reason: `the policy could not be checked (${(e as Error).message})`, cause: 'tool' };
      }
      if (why === null) return call(tool, args);
      recordBlocked(session, full(tool), why.reason, why.cause, why.profileId);
      return blocked(why.reason);
    },
  };
}

async function extProxy(name: string, session: any, token: string) {
  const specs = extensions.extServersFor(ownerOf(session), session) as Record<string, { command: string; args: string[]; cwd: string; env: Record<string, string> }>;
  const spec = specs[name];
  if (!spec) return null;
  const client = await extClient(name, spec);
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name, version: '0.1.0' }, { capabilities: { tools: {} } });
  // Restricted run mode: the caller's host-recorded profile rides along, so an extension that acts FOR a restricted
  // session (a gatekeeper) decides on what the host enforces, not on anything the session says. Full sessions: unchanged.
  const extra = session.profile ? await callerFacts(session) : null;
  const owner = extensions.enabledExtensions().find((e) => name === `ext-${e.name}` || name.startsWith(`ext-${e.name}-`));
  const mayRecordOrigin = !!session.profile && ((owner?.manifest as any)?.permissions || []).includes('session:origin');
  const g = guard(session, name, () => toolsOf(client, session), async (tool, args) => {
    const r = (await client.callTool({
      name: tool,
      arguments: args,
      // the guard let a sender through only with the owner's "don't ask again": no card
      _meta: { 'arigami/session': session.id, 'arigami/token': token, ...(extra ? { ...extra, 'arigami/noAsk': true } : {}) },
    } as any)) as any;
    // `session:origin`: an extension that acts for restricted sessions may record, ONCE, what a session works on
    // (metadata.origin — host-protected, so the session itself never can). Opaque to the host: `{kind, target, …}`
    // (plain strings); a listener type of that kind can then match it (triggers:'own-origin'). Never changes an origin
    // that is already set.
    const o = r?._meta?.['arigami/origin'];
    if (r?._meta) delete r._meta['arigami/origin'];
    const rec = mayRecordOrigin ? cleanOrigin(o) : null;
    if (rec) {
      const cur = getSession(session.id) as any;
      if (cur && !cur.metadata?.origin) {
        const { patchSession } = await import('../state.js');
        patchSession(session.id, { metadata: { origin: { ...rec, recordedBy: name } } } as any);
      }
    }
    return r;
  }, (t) => isExtOutbound(t, (owner?.manifest as any)?.outbound));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await g.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (req: any) => g.call(req.params.name, req.params.arguments || {}));
  return server;
}

/** An origin an extension hands over: `kind` (a listener-type-like name) + `target`, and a few more plain strings. */
function cleanOrigin(o: unknown): Record<string, string> | null {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const src = o as Record<string, unknown>;
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(String(src.kind || '')) || typeof src.target !== 'string' || !src.target || src.target.length > 300) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src).slice(0, 8)) if (/^[A-Za-z_][\w]{0,40}$/.test(k) && k !== 'recordedBy' && typeof v === 'string' && v.length <= 300) out[k] = v;
  return out;
}

/** What the host knows about a restricted caller: its effective profile, its ancestors (host-recorded), its cwd. */
export async function callerFacts(session: any): Promise<Record<string, unknown>> {
  const { describe } = await import('../session-profile.js');
  const lineage: string[] = [];
  const seen = new Set<string>([session.id]);
  for (let p = session.profile?.parent as string | null; p && !seen.has(p) && lineage.length < 16; ) {
    lineage.push(p);
    seen.add(p);
    p = (getSession(p) as any)?.profile?.parent ?? null;
  }
  // Where the session (or its nearest ancestor) was started from, as its creator recorded it: `metadata.origin` is a
  // host-protected key (a restricted session can neither set nor change it). And what its family watches through host
  // listeners, as `{session, kind, target}` (the listener type names the target, listeners-registry.ts) —
  // self-registered, so an extension treats them as a claim to verify, not as authority.
  const family = [session.id, ...lineage];
  let origin: unknown = null;
  for (const id of family) {
    const o = (getSession(id) as any)?.metadata?.origin;
    if (o && typeof o === 'object') { origin = o; break; }
  }
  let watching: { session: string; kind: string; target: string }[] = [];
  try {
    const { listListeners } = await import('../state.js');
    const { originInfoOf } = await import('../listeners-registry.js');
    watching = family.flatMap((id) =>
      listListeners({ sessionId: id })
        .filter((l: any) => l.status !== 'stopped')
        .map((l: any) => ({ session: id, kind: String(l.type), target: originInfoOf(String(l.type))?.ofParams(l.params || {}) || '' }))
        .filter((w) => w.target)
    );
  } catch {
    /* no listeners module in this process */
  }
  // the folder as the host judged it just now, a real path (an extension may read or write there, as the host); '' when it
  // leads out of what the session was given
  const { rootNow, objectsOf } = await import('./restricted-repo.js');
  const at = rootNow(session, String(session.cwd || ''));
  const cwd = 'root' in at ? at.root : '';
  return {
    'arigami/profile': describe(session.profile),
    'arigami/lineage': lineage,
    'arigami/cwd': cwd,
    // where its git data may lie: the whole folder the host recorded it in, and the objects its own repo borrows
    'arigami/roots': cwd ? [rootOf(cwd) || cwd] : [],
    'arigami/objects': [objectsOf(session)].filter(Boolean),
    'arigami/createdAt': String(session.createdAt || ''),
    'arigami/origin': origin,
    'arigami/watching': watching,
  };
}

/** A host-held remote grant, for a session whose owner may use it. */
async function remoteProxy(name: string, session: any) {
  const grants = await import('./mcp-grants.js');
  const g = grants.getGrant(name);
  if (!g || (g.owner !== 'global' && g.owner !== ownerOf(session))) return null;
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name, version: '0.1.0' }, { capabilities: { tools: {} } });
  const fail = (e: unknown) => ({ content: [{ type: 'text', text: `${name}: ${(e as Error).message}` }], isError: true });
  const guarded = guard<any>(session, name, async () => toolsOf(await grants.clientFor(name), session), async (tool, args) => {
    if (isOutbound(tool) && !session.profile) {
      if (!fileOutbound) return fail(new Error('outbound cards are not wired'));
      const r = await fileOutbound(session.id, { via: 'mcp', server: name, tool, args });
      return { content: [{ type: 'text', text: JSON.stringify(r) }] };
    }
    try {
      return (await grants.callTool(name, tool, args)) as any;
    } catch (e) {
      return fail(e);
    }
  }, (t) => isOutbound(t));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await guarded.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (req: any) =>
    guarded.call(String(req.params?.name || ''), req.params?.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {})
  );
  return server;
}

/** The owner's own stdio servers, for a restricted session: the host runs them (one process each), so their credentials
 *  stay on the host and every call is judged. A Full session's engine starts them itself, as always. */
async function stdioProxy(name: string, session: any) {
  const spec = session.profile ? ownerStdioServers()[name] : undefined;
  if (!spec) return null;
  const client = await extClient(`stdio:${name}`, { command: spec.command, args: (spec.args || []).map(String), cwd: HOME, env: spec.env || {} });
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name, version: '0.1.0' }, { capabilities: { tools: {} } });
  const g = guard<any>(session, name, () => toolsOf(client, session), (tool, args) => client.callTool({ name: tool, arguments: args }), (t) => name !== COMPOSIO_SERVER && isOutbound(t));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await g.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (req: any) => g.call(String(req.params?.name || ''), req.params?.arguments || {}));
  return server;
}

async function arigamiServer(session: any, token: string) {
  const { createArigamiServer } = (await import('../../mcp/host-mcp.js')) as any;
  const md = session.metadata || {};
  return createArigamiServer({
    ARIGAMI_URL: cfg.hostBase,
    ARIGAMI_PUBLIC_PATH: '/__host/',
    ARIGAMI_TOKEN: token,
    ARIGAMI_SESSION_ID: session.id,
    ...(typeof md.agent === 'string' && md.agent ? { ARIGAMI_AGENT: md.agent } : {}),
    ...(session.engine === 'codex' || session.engine === 'gemini' ? { ARIGAMI_ENGINE: session.engine } : {}),
    // Restricted run mode: the host server asks /policy for its hidden tools (as it does for an agent).
    ...(session.profile ? { ARIGAMI_PROFILE: String(session.profile.name || 'restricted') } : {}),
  });
}

/** The connections a profile can turn on, for its editor. */
export function connectionNames(): { name: string; kind: 'grant' | 'extension' | 'stdio' | 'composio' }[] {
  const { grantsFor } = require('./mcp-grants.js') as typeof import('./mcp-grants.js');
  const out = new Map<string, 'grant' | 'extension' | 'stdio' | 'composio'>();
  for (const n of Object.keys(ownerStdioServers())) out.set(n, 'stdio');
  for (const n of Object.keys(extensions.extServersFor('global', { profile: true }))) out.set(n, 'extension');
  for (const g of grantsFor('global')) out.set(g.name, 'grant');
  if (composioKey()) out.set(COMPOSIO_SERVER, 'composio');
  return [...out].map(([name, kind]) => ({ name, kind })).sort((a, b) => a.name.localeCompare(b.name));
}

/** A connection's own tools and a way to call one, with no session and no policy — for an admin's editor only. */
export async function adminConnection(name: string): Promise<{ tools: any[]; call(tool: string, args: any): Promise<any>; sends(tool: string): boolean } | null> {
  const known = connectionNames().find((c) => c.name === name);
  if (!known) return null;
  if (known.kind === 'composio') {
    const { toolsFor } = await import('./composio-mcp.js');
    return { tools: (await toolsFor('global')).tools, call: async () => { throw new Error('not for Composio'); }, sends: () => false };
  }
  const all = { profile: true };
  if (known.kind === 'grant') {
    const grants = await import('./mcp-grants.js');
    return { tools: await toolsOf(await grants.clientFor(name), all), call: (t, a) => grants.callTool(name, t, a), sends: (t) => isOutbound(t) };
  }
  const own = ownerStdioServers()[name];
  const client = known.kind === 'stdio'
    ? await extClient(`stdio:${name}`, { command: own.command, args: (own.args || []).map(String), cwd: HOME, env: own.env || {} })
    : await extClient(name, (extensions.extServersFor('global', { profile: true }) as any)[name]);
  const ext = extensions.enabledExtensions().find((e) => name === `ext-${e.name}` || name.startsWith(`ext-${e.name}-`));
  return {
    tools: await toolsOf(client, all), call: (tool, args) => client.callTool({ name: tool, arguments: args }),
    sends: (t) => (known.kind === 'stdio' ? name !== COMPOSIO_SERVER && isOutbound(t) : isExtOutbound(t, (ext?.manifest as any)?.outbound)),
  };
}

const deny = (res: ServerResponse, status: number, error: string) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
};

/** Build the underlying MCP Server instance for one gateway server name, without Gemini bridge wrapping. */
async function buildRawServer(name: string, session: any, token: string): Promise<any> {
  if (name === 'arigami') return arigamiServer(session, token);
  if (name === COMPOSIO_SERVER && (composioKey() || !session.profile || !ownerStdioServers()[name])) {
    if (!fileOutbound) throw new Error('outbound cards are not wired');
    const { createComposioServer } = await import('./composio-mcp.js');
    return createComposioServer(session, ownerOf(session), fileOutbound, guard);
  }
  if (name.startsWith('ext-')) return extProxy(name, session, token);
  return (await remoteProxy(name, session)) || stdioProxy(name, session);
}

const slugOf = (s: any): string | null => (typeof s?.metadata?.agent === 'string' && s.metadata.agent ? s.metadata.agent : null);

/** Gateway server names this Gemini session may access (same source + A3 filter as geminiMcpServers). */
async function geminiSessionGatewayServers(session: any): Promise<string[]> {
  const { mcpServersFor } = await import('../claude.js');
  const servers: Record<string, any> = mcpServersFor(session, { claudeGrants: false });
  const policy = policyForSession(session);
  const out: string[] = [];
  for (const [name, sv] of Object.entries(servers || {})) {
    const url = typeof sv?.url === 'string' ? sv.url : '';
    if (!url.includes(GATEWAY_PREFIX)) continue;
    if (isRestrictive(policy) && !serverReachable(policy, name)) continue;
    out.push(name);
  }
  return out;
}

/** Run `fn` against an in-process MCP Server over an InMemoryTransport pair, closing both sides on exit. */
async function withInMemoryClient<T>(server: any, fn: (client: McpClient) => Promise<T>): Promise<T> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'arigami-bridge', version: '0.1.0' }, (await import('./mcp-validator.js')).mcpClientOptions());
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

const BRIDGE_CALL_TIMEOUT_MS = 30 * 60 * 1000;

async function listServerTools(name: string, session: any, token: string, timeoutMs = 5000): Promise<McpToolDef[]> {
  const server = await buildRawServer(name, session, token);
  if (!server) return [];
  const res = await withInMemoryClient(server, (c) => c.listTools(undefined, { timeout: timeoutMs }));
  return (Array.isArray(res?.tools) ? res.tools : []).map((t: any) => ({
    name: String(t.name || ''),
    description: typeof t.description === 'string' ? t.description : '',
    inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
  }));
}

async function listSessionGatewayTools(
  session: any,
  token: string,
  opts: { onlyServer?: string; timeoutMs?: number } = {}
): Promise<ServerToolsEntry[]> {
  const allowedServers = await geminiSessionGatewayServers(session);
  const targets = opts.onlyServer ? allowedServers.filter((s) => s === opts.onlyServer) : allowedServers;
  const policy = policyForSession(session);
  const timeoutMs = opts.timeoutMs ?? 5000;
  return Promise.all(
    targets.map(async (server): Promise<ServerToolsEntry> => {
      try {
        const raw = await listServerTools(server, session, token, timeoutMs);
        const tools = raw.filter((t) => toolAllowed(policy, server === 'arigami' ? t.name : `mcp__${server}__${t.name}`));
        return { server, tools };
      } catch (e) {
        return { server, tools: [], error: (e as Error).message };
      }
    })
  );
}

/**
 * Gemini-specific `/__mcp/s/arigami` wrapper: exposes core everyday arigami tools directly (~24 KB)
 * plus `mcp_tools` and `mcp_call` to discover and invoke overflow arigami tools and all other
 * gateway MCP servers without overflowing `agy acp`'s internal eager schema budget.
 */
async function createGeminiBridgeArigamiServer(session: any, token: string) {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server(
    { name: 'arigami', version: '0.1.0' },
    { capabilities: { tools: {} }, instructions: "Arigami's tools and MCP bridge. Use mcp_tools + mcp_call for additional arigami and external MCP tools." }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const raw = await listServerTools('arigami', session, token, 5000);
    const direct = raw.filter((t) => GEMINI_DIRECT_ARIGAMI_TOOLS.has(t.name));
    return { tools: [...direct, ...GEMINI_BRIDGE_TOOL_DEFS] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req: any) => {
    const toolName = String(req.params?.name || '');
    const args = req.params?.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};

    if (toolName === GEMINI_BRIDGE_TOOLS_NAME) {
      const onlyServer = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined;
      const entries = await listSessionGatewayTools(session, token, { onlyServer, timeoutMs: 10_000 });
      const payload = filterBridgeTools(entries, {
        server: onlyServer,
        query: typeof args.query === 'string' ? args.query : undefined,
        names: Array.isArray(args.names) ? args.names : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    }

    if (toolName === GEMINI_BRIDGE_CALL_NAME) {
      const targetServer = typeof args.server === 'string' ? args.server.trim() : '';
      const targetTool = typeof args.tool === 'string' ? args.tool.trim() : '';
      const targetArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments : {};
      if (!targetServer || !NAME_RE.test(targetServer)) {
        return { content: [{ type: 'text', text: `error: invalid MCP server name "${targetServer}"` }], isError: true };
      }
      if (!targetTool) {
        return { content: [{ type: 'text', text: 'error: missing tool name' }], isError: true };
      }
      if (targetServer === 'arigami' && (targetTool === GEMINI_BRIDGE_CALL_NAME || targetTool === GEMINI_BRIDGE_TOOLS_NAME)) {
        return { content: [{ type: 'text', text: `error: call "${targetTool}" directly instead of nesting through mcp_call` }], isError: true };
      }
      const allowedServers = await geminiSessionGatewayServers(session);
      if (!allowedServers.includes(targetServer)) {
        return { content: [{ type: 'text', text: `error: MCP server "${targetServer}" is not available in this session` }], isError: true };
      }
      const canonical = targetServer === 'arigami' ? targetTool : `mcp__${targetServer}__${targetTool}`;
      const verdict = checkToolCall(policyForSession(session), canonical, targetArgs, session.id);
      if (!verdict.allow) {
        return { content: [{ type: 'text', text: `[arigami policy] ${(verdict as any).reason || `${canonical} is not allowed for this agent`}` }], isError: true };
      }
      const { noteMcpResult } = await import('../claude.js');
      try {
        const target = await buildRawServer(targetServer, session, token);
        if (!target) return { content: [{ type: 'text', text: `error: MCP server "${targetServer}" could not be started` }], isError: true };
        const result = (await withInMemoryClient(target, (c) => c.callTool({ name: targetTool, arguments: targetArgs }, undefined, { timeout: BRIDGE_CALL_TIMEOUT_MS }))) as any;
        const summary = Array.isArray(result?.content) ? result.content.map((c: any) => (c?.type === 'text' ? String(c.text || '') : '')).join('\n') : '';
        if (targetServer !== 'arigami') noteMcpResult(session.id, targetServer, { content: summary, is_error: !!result?.isError });
        return { content: Array.isArray(result?.content) ? result.content : [{ type: 'text', text: JSON.stringify(result ?? { ok: true }) }], ...(result?.isError ? { isError: true } : {}) };
      } catch (e) {
        const msg = `${targetServer}.${targetTool}: ${(e as Error).message}`;
        if (targetServer !== 'arigami') noteMcpResult(session.id, targetServer, { content: msg, is_error: true });
        return { content: [{ type: 'text', text: `error: ${msg}` }], isError: true };
      }
    }

    // Direct arigami tool call
    try {
      const raw = await arigamiServer(session, token);
      const result = (await withInMemoryClient(raw, (c) => c.callTool({ name: toolName, arguments: args }, undefined, { timeout: BRIDGE_CALL_TIMEOUT_MS }))) as any;
      return { content: Array.isArray(result?.content) ? result.content : [{ type: 'text', text: JSON.stringify(result ?? { ok: true }) }], ...(result?.isError ? { isError: true } : {}) };
    } catch (e) {
      return { content: [{ type: 'text', text: `error: ${(e as Error).message}` }], isError: true };
    }
  });

  return server;
}

/** Serve one gateway request. `principal` is the host's auth result for it. */
export async function handle(req: IncomingMessage, res: ServerResponse, name: string, principal: any): Promise<void> {
  if (!NAME_RE.test(name)) return deny(res, 404, `no such MCP server: ${name}`);
  // The session is the bearer token's, in every auth mode: with auth off every
  // principal is 'off', and that cannot say which session is calling.
  const sessionId = principal?.kind === 'session' ? principal.sessionId : auth.sessionFromBearer(req);
  if (!sessionId) return deny(res, 403, 'the MCP gateway serves sessions only — call it with a session token');
  const session = getSession(sessionId);
  if (!session) return deny(res, 404, 'no such session');
  // Restricted run mode: a server no layer of the session's profile reaches is not served at all (the spawn did not
  // list it either; this holds for a caller that names it anyway). Full sessions never get here.
  if (session.profile && name !== 'arigami') {
    if (!serverReachable(policyForSession(session as any), name)) {
      recordBlocked(session, `mcp__${name}`, 'connection is not in its profile', 'off', refsOf(session.profile)[0]);
      return deny(res, 403, `restricted session: MCP server ${name} is not in its profile`);
    }
  }
  const token = auth.tokenForSession(session.id);
  let server: any;
  try {
    if (name === 'arigami' && session.engine === 'gemini' && isGeminiGatewayBridged()) {
      server = await createGeminiBridgeArigamiServer(session, token);
    } else {
      server = await buildRawServer(name, session, token);
    }
  } catch (e) {
    return deny(res, 502, `could not start ${name}: ${(e as Error).message}`);
  }
  if (!server) return deny(res, 404, `this session has no MCP server ${name}`);
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req as any, res);
}
