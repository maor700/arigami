#!/usr/bin/env bun
// Generic MCP wrapper for an extension's `kind:'module'` tools.
//
//   bun mcp/ext-mcp.js /abs/path/to/extension/tools/module.ts
//
// The module exports plain functions with a schema; this file turns them into
// an MCP stdio server so the author never has to learn the protocol:
//
//   export const tools = [
//     { name, description, inputSchema, async run(args, ctx) { … } }
//   ];
//   // or: export default defineTools([...])
//
// ctx = { extDir, settings, secrets, fetch, host: { api(method, path, body) } }.
// `host.api` talks to the host's REST over ARIGAMI_URL with ARIGAMI_TOKEN — the
// same internal bearer every session tool uses; it is never printed.
//
// Structural copy of mcp/host-mcp.js (ListTools/CallTool over stdio). A tool
// that throws becomes `isError:true` with the message — the server itself never
// dies, because a crashed MCP server would silently remove every tool of the
// extension from a live session.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.argv[2];
if (!modulePath) {
  console.error('usage: bun mcp/ext-mcp.js <abs path to the tools module>');
  process.exit(2);
}

const EXT_DIR = process.env.EXT_DIR || path.dirname(path.dirname(modulePath));
const EXT_NAME = process.env.EXT_NAME || path.basename(EXT_DIR);
// INTERNAL only — never echoed into a tool result (test/no-localhost-urls).
const HOST = process.env.ARIGAMI_URL || 'http://127.0.0.1:3099';
const TOKEN = process.env.ARIGAMI_TOKEN || '';

// Senders (server/lib/outbound.ts): when an AGENT calls one, it does not run —
// the host shows the owner the exact message and runs it only on their Send.
// A host call (EXT_HOST_CALL, after that approval) runs normally.
const SESSION_ID = process.env.ARIGAMI_SESSION_ID || '';
const HOST_CALL = process.env.EXT_HOST_CALL === '1';
// SHARED: one process per extension, owned by the host's MCP gateway and used by
// every session (server/lib/mcp-gateway.ts). The calling session then arrives
// with each call, in _meta, instead of in this process's env. Honoured ONLY in
// that mode: this process's stdin is the host there, never an agent.
const SHARED = process.env.EXT_SHARED === '1';
let DECLARED_OUTBOUND = [];
try { DECLARED_OUTBOUND = JSON.parse(process.env.EXT_OUTBOUND || '[]'); } catch { DECLARED_OUTBOUND = []; }
const OUTBOUND_RE = /(^|_)(send|post|reply|comment|publish|tweet|email|dm|notify)(_|$)/i; // same rule as server/lib/outbound.ts
const isOutbound = (name) => DECLARED_OUTBOUND.includes(name) || OUTBOUND_RE.test(name);

let settings = {};
try { settings = JSON.parse(process.env.EXT_SETTINGS || '{}'); } catch { settings = {}; }

// Secrets reach a tool module as env (the loader puts extensions.json
// secrets[<ext>] there). They are NOT enumerated into ctx — read the ones you
// declared by name, e.g. process.env.MY_API_KEY.
const makeCtx = (token) => ({
  extDir: EXT_DIR,
  extName: EXT_NAME,
  settings,
  secrets: new Proxy({}, { get: (_t, k) => (typeof k === 'string' ? process.env[k] : undefined) }),
  fetch: globalThis.fetch,
  host: {
    async api(method, apiPath, body) {
      const res = await fetch(HOST + apiPath, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json;
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
      if (!res.ok) throw new Error(json.error || `${res.status} ${text.slice(0, 300)}`);
      return json;
    },
  },
});
const ctx = makeCtx(TOKEN);

function pickTools(mod) {
  const t = mod?.tools ?? mod?.default ?? null;
  if (Array.isArray(t)) return t;
  if (t && Array.isArray(t.tools)) return t.tools;
  return [];
}

let TOOLS = [];
let loadError = null;
try {
  const mod = await import(pathToFileURL(modulePath).href);
  TOOLS = pickTools(mod).filter((t) => t && typeof t.name === 'string' && typeof t.run === 'function');
  if (!TOOLS.length) loadError = `${modulePath} exports no tools (expected \`export const tools = [{name, description, inputSchema, run}]\`)`;
} catch (e) {
  loadError = `failed to import ${modulePath}: ${e?.message || e}`;
  // The loader knows WHY when it is the extension's own package.json that is not
  // installed — say that, not just "Cannot find package". (A later install gives
  // this server a new spec, so the gateway starts a fresh process: Bun keeps a
  // failed import for the life of this one.)
  if (process.env.EXT_DEPS_ERROR) loadError = `${process.env.EXT_DEPS_ERROR} (${loadError})`;
}
if (loadError) console.error(`[ext-mcp:${EXT_NAME}] ${loadError}`);

const server = new Server({ name: `ext-${EXT_NAME}`, version: '0.1.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((t) => ({
    name: t.name,
    description: t.description || `${t.name} (${EXT_NAME} extension)`,
    inputSchema: t.inputSchema || { type: 'object', properties: {} },
  })),
}));

// A tool that returns `{ error }` instead of throwing has still failed: report it
// as an error, or a host call (the owner's Send) would read it as delivered.
function reportsError(result) {
  return !!result && typeof result === 'object' && result.ok !== true && result.error != null && result.error !== '';
}

// The arguments the tool's schema requires, checked before anything runs — and
// before an outbound card is filed, so the owner never approves a call that
// cannot work.
function missingArgs(tool, args) {
  const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
  return required.filter((name) => args[name] === undefined || args[name] === null);
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = TOOLS.find((t) => t.name === req.params.name);
  if (!tool)
    return { content: [{ type: 'text', text: loadError || `unknown tool: ${req.params.name}` }], isError: true };
  // Who is calling: in shared mode the host names the session per call.
  const meta = SHARED ? req.params._meta || {} : {};
  const callSession = SHARED ? String(meta['arigami/session'] || '') : SESSION_ID;
  const callCtx = SHARED ? makeCtx(String(meta['arigami/token'] || '')) : ctx;
  // Who is calling, as the HOST recorded it (shared mode only — this process's stdin is the host there): the session id
  // and, for a restricted session, its effective profile, its ancestors and its cwd. `hostCall`: a person's tab / the
  // owner's Send (callExtTool), not a session. A tool that acts on someone's behalf decides on these, never on its args.
  callCtx.caller = {
    session: callSession || null,
    shared: SHARED,
    hostCall: HOST_CALL,
    profile: SHARED && meta['arigami/profile'] && typeof meta['arigami/profile'] === 'object' ? meta['arigami/profile'] : null,
    lineage: SHARED && Array.isArray(meta['arigami/lineage']) ? meta['arigami/lineage'].map(String) : [],
    cwd: SHARED && typeof meta['arigami/cwd'] === 'string' ? meta['arigami/cwd'] : null,
    roots: SHARED && Array.isArray(meta['arigami/roots']) ? meta['arigami/roots'].map(String) : [],
    objects: SHARED && Array.isArray(meta['arigami/objects']) ? meta['arigami/objects'].map(String) : [],
    createdAt: SHARED && typeof meta['arigami/createdAt'] === 'string' ? meta['arigami/createdAt'] : null,
    origin: SHARED && meta['arigami/origin'] && typeof meta['arigami/origin'] === 'object' ? meta['arigami/origin'] : null,
    watching: SHARED && Array.isArray(meta['arigami/watching']) ? meta['arigami/watching'] : [],
  };
  const missing = missingArgs(tool, req.params.arguments || {});
  if (missing.length)
    return { content: [{ type: 'text', text: `missing required argument(s): ${missing.join(', ')}` }], isError: true };
  if (callSession && !HOST_CALL && meta['arigami/noAsk'] !== true && isOutbound(tool.name)) {
    try {
      const r = await callCtx.host.api('POST', `/__api/sessions/${callSession}/outbound`, {
        via: 'ext',
        ext: EXT_NAME,
        tool: tool.name,
        args: req.params.arguments || {},
      });
      return { content: [{ type: 'text', text: JSON.stringify(r) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `not sent — could not ask the owner: ${e?.message || e}` }], isError: true };
    }
  }
  try {
    let result = await tool.run(req.params.arguments || {}, callCtx);
    // A tool may hand the HOST something besides its answer: `{ ..., _meta: {...} }` leaves the text and rides as the
    // MCP result's _meta, which only the host's gateway reads (e.g. `arigami/origin`, see server/lib/mcp-gateway.ts).
    let meta;
    if (SHARED && result && typeof result === 'object' && !Array.isArray(result) && result._meta && typeof result._meta === 'object') {
      ({ _meta: meta, ...result } = result);
    }
    return {
      content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? { ok: true }) }],
      ...(reportsError(result) ? { isError: true } : {}),
      ...(meta ? { _meta: meta } : {}),
    };
  } catch (e) {
    return { content: [{ type: 'text', text: `error: ${e?.message || e}` }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
