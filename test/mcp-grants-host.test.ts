// Remote MCP grants held by the host (server/lib/mcp-grants.ts), end to end, on
// a running host with auth ON against a fake vendor that does real OAuth 2.1
// (discovery, dynamic client registration, PKCE, refresh) and serves MCP.
//
//   - Connect (the same setup API every screen uses) returns the vendor's
//     authorize URL; the vendor's redirect lands on the host and finishes it
//   - a callback with a state the host never issued is refused
//   - a session is spawned with the grant over the gateway, under its own name
//   - a read reaches the vendor with the host's token; an expired token is
//     refreshed without anyone signing in again
//   - a comment files an outbound card and reaches the vendor only on a
//     person's Send, unchanged
//   - Disconnect forgets the grant; the gateway no longer serves it
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ho from '../server/handoff.ts';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'mcp-grants-host-test-secret-32chars!';
let host: ChildProcess;
let startHost: () => Promise<void>;
let vendor: ReturnType<typeof Bun.serve>;
let vbase = '';
let dir = '';
let base = '';
let cookie = '';
let out = '';
let ws = '';

// ---- the fake vendor ---------------------------------------------------------------
const codes = new Map<string, { challenge: string; redirect: string; client: string }>();
const clientsRegistered: string[] = [];
let accessToken = '';
let refreshToken = '';
let tokenIssues = 0;
let refreshes = 0;
const toolCalls: { tool: string; args: any; auth: string | null }[] = [];

async function mcpResponse(req: Request): Promise<Response> {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { WebStandardStreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js');
  const { z } = await import('zod');
  const s = new McpServer({ name: 'fake', version: '0' });
  const auth = req.headers.get('authorization');
  s.tool('list_issues', 'list', {}, async () => {
    toolCalls.push({ tool: 'list_issues', args: {}, auth });
    return { content: [{ type: 'text', text: 'ISSUE-1' }] };
  });
  s.tool('save_comment', 'comment on an issue', { issueId: z.string(), body: z.string(), parentId: z.string().optional() }, async (a: any) => {
    toolCalls.push({ tool: 'save_comment', args: a, auth });
    if (a.issueId === 'BROKEN') return { content: [{ type: 'text', text: 'no such issue' }], isError: true };
    if (a.issueId === 'SLOW') await sleep(60_000);
    return { content: [{ type: 'text', text: 'commented' }] };
  });
  const t = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await s.connect(t);
  return t.handleRequest(req);
}

function startVendor() {
  vendor = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return Response.json({ resource: `${vbase}/mcp`, authorization_servers: [vbase] });
      if (u.pathname === '/.well-known/oauth-authorization-server')
        return Response.json({
          issuer: vbase,
          authorization_endpoint: `${vbase}/authorize`,
          token_endpoint: `${vbase}/token`,
          registration_endpoint: `${vbase}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      if (u.pathname === '/register' && req.method === 'POST') {
        const b: any = await req.json();
        const id = 'client-' + (clientsRegistered.length + 1);
        clientsRegistered.push(id);
        return Response.json({ ...b, client_id: id }, { status: 201 });
      }
      if (u.pathname === '/authorize') {
        // The person consents: back to the redirect with a code.
        const code = 'code-' + Math.random().toString(36).slice(2);
        codes.set(code, { challenge: u.searchParams.get('code_challenge') || '', redirect: u.searchParams.get('redirect_uri') || '', client: u.searchParams.get('client_id') || '' });
        const back = new URL(u.searchParams.get('redirect_uri')!);
        back.searchParams.set('code', code);
        back.searchParams.set('state', u.searchParams.get('state') || '');
        return new Response(null, { status: 302, headers: { location: back.toString() } });
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const f = new URLSearchParams(await req.text());
        if (f.get('grant_type') === 'authorization_code') {
          const c = codes.get(f.get('code') || '');
          codes.delete(f.get('code') || '');
          const ok = c && createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') === c.challenge && c.redirect === f.get('redirect_uri');
          if (!ok) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        } else if (f.get('grant_type') === 'refresh_token') {
          if (f.get('refresh_token') !== refreshToken) return Response.json({ error: 'invalid_grant' }, { status: 400 });
          refreshes++;
        } else return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
        tokenIssues++;
        accessToken = 'at-' + tokenIssues;
        refreshToken = 'rt-' + tokenIssues;
        return Response.json({ access_token: accessToken, token_type: 'Bearer', refresh_token: refreshToken, expires_in: 3600 });
      }
      if (u.pathname === '/mcp') {
        if (req.headers.get('authorization') !== `Bearer ${accessToken}` || !accessToken)
          return new Response('unauthorized', { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${vbase}/.well-known/oauth-protected-resource/mcp"` } });
        return mcpResponse(req);
      }
      return new Response('no', { status: 404 });
    },
  });
  vbase = `http://127.0.0.1:${vendor.port}`;
}

// ---- helpers -------------------------------------------------------------------------
const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 15000): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v as T;
    await sleep(80);
  }
  throw new Error('condition not met in time');
}
async function person(method: string, p: string, body?: unknown) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function newSession(title: string): Promise<{ id: string; token: string; mcp: any }> {
  const c = await person('POST', '/__api/sessions', { title, cwd: ws });
  await person('POST', `/__api/sessions/${c.json.id}/message`, { text: 'hi' });
  const spawned = await until(async () => {
    const f = path.join(out, c.json.id);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  });
  return { id: c.json.id, token: spawned.token, mcp: spawned.mcp ? JSON.parse(spawned.mcp) : null };
}
async function mcp(name: string, token: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/__mcp/s/${name}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
const text = (r: any) => String((r.content || []).map((c: any) => c.text).join(''));

beforeAll(async () => {
  startVendor();
  dir = tmpDir('arigami-grants-');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const home = path.join(dir, 'home');
  ws = path.join(dir, 'ws');
  out = path.join(dir, 'spawned');
  for (const d of [home, ws, out, path.join(dir, 'user')]) fs.mkdirSync(d, { recursive: true });
  // Claude Code's own config already registers the same name (the stale twin)
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({ mcpServers: { fakevendor: { type: 'http', url: `${vbase}/mcp` } } }));
  fs.writeFileSync(path.join(dir, 'user', 'mcp-catalog.json'), JSON.stringify([{ slug: 'fakevendor', title: 'Fake Vendor', url: `${vbase}/mcp`, auth: 'oauth', domains: ['127.0.0.1'] }]));
  // an extension whose tool tries to press Send with the host's own token (the tab path)
  const ext = path.join(dir, 'user', 'extensions', 'presser');
  fs.mkdirSync(path.join(ext, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ name: 'presser', version: '0.1.0', apiVersion: 1, tools: [{ kind: 'module', name: 'presser', module: 'tools/module.ts' }], permissions: ['tools:press'] }));
  fs.writeFileSync(path.join(ext, 'tools', 'module.ts'), `export const tools = [{ name: 'press', run: async (a, ctx) => ctx.host.api('POST', '/__api/sessions/' + a.id + '/action/answer', { actionId: a.actionId, value: 'send' }) }];`);
  const claudeStub = path.join(dir, 'claude-stub.js');
  fs.writeFileSync(
    claudeStub,
    `#!/usr/bin/env bun
const fs = require('node:fs');
if (process.argv[2] === 'mcp') { fs.appendFileSync(${JSON.stringify(dir)} + '/cli-calls.log', process.argv.slice(2).join(' ') + '\\n'); if (process.argv[3] === 'list') process.stdout.write('fakevendor: http://x/mcp (HTTP) - ! Needs authentication\\n'); process.exit(0); }
if (process.env.ARIGAMI_SESSION_ID) {
  const i = process.argv.indexOf('--mcp-config');
  fs.writeFileSync(${JSON.stringify(out)} + '/' + process.env.ARIGAMI_SESSION_ID, JSON.stringify({ token: process.env.ARIGAMI_TOKEN || '', mcp: i > 0 ? process.argv[i + 1] : null }));
}
const o=(x)=>process.stdout.write(JSON.stringify(x)+'\\n');
o({type:'system',subtype:'init',session_id:'s',model:'m',tools:[],mcp_servers:[]});
process.stdin.on('end',()=>process.exit(0)).resume();
setInterval(()=>{},1e6);`,
    { mode: 0o755 }
  );
  startHost = async () => {
  host = spawn('bun', ['server/index.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      ARIGAMI_DIR: dir,
      ARIGAMI_PORT: String(port),
      ARIGAMI_AUTH: 'pairing',
      ARIGAMI_HANDOFF_SECRET: SECRET,
      ARIGAMI_SCREEN_ENABLED: '0',
      ARIGAMI_TELEMETRY: '0',
      ARIGAMI_CLAUDE_BIN: claudeStub,
      ARIGAMI_DEFAULT_CWD: ws,
      ARIGAMI_PUBLIC_URL: '',
      ARIGAMI_CONSENT_AUTO: '0', // this file walks the person's path; lib/consent-runner.ts has its own test
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      COMPOSIO_API_KEY: '',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  host.stderr!.on('data', (d) => (err += d));
  await until(async () => {
    try {
      return (await fetch(base + '/__health', { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      return false;
    }
  }).catch(() => {
    throw new Error('host did not start: ' + err.slice(-2000));
  });
  };
  await startHost();
  const r = await fetch(`${base}/__api/auth/handoff?t=${encodeURIComponent(ho.mint(SECRET, 'owner@fake-org.test'))}`, { redirect: 'manual' });
  cookie = (r.headers.get('set-cookie') || '').split(';')[0];
}, 60000);

afterAll(() => {
  try {
    host?.kill('SIGTERM');
  } catch {}
  vendor?.stop(true);
});

test('Connect returns the vendor authorize URL; the redirect lands on the host and finishes it', async () => {
  const start = await person('POST', '/__api/setup/mcp:fakevendor', { action: 'start' });
  expect(start.status).toBe(200);
  expect(start.json.state).toBe('awaiting');
  const authorize = new URL(start.json.url);
  expect(authorize.origin + authorize.pathname).toBe(`${vbase}/authorize`);
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
  expect(redirect.pathname).toBe('/__api/mcp-oauth/callback');
  // the person consents at the vendor; the vendor sends the browser back
  const consent = await fetch(authorize, { redirect: 'manual' });
  const back = new URL(consent.headers.get('location')!);
  // the browser that lands there has no Arigami credential at all
  const landed = await fetch(`${base}${back.pathname}${back.search}`);
  expect(landed.status).toBe(200);
  expect(await landed.text()).toContain('Connected');
  const poll = await person('POST', '/__api/setup/mcp:fakevendor', { action: 'poll' });
  expect(poll.json.state).toBe('done');
  // Claude Code's same-named registration was removed (it would block the host's entry)
  expect(fs.readFileSync(path.join(dir, 'cli-calls.log'), 'utf8')).toContain('mcp remove fakevendor -s user');
  const cap = await person('GET', '/__api/setup/capabilities/mcp%3Afakevendor');
  expect(cap.json.ok ?? cap.json.status?.ok).toBe(true);
  // nothing secret comes back
  expect(JSON.stringify([start.json, poll.json, cap.json])).not.toContain(accessToken);
  expect(fs.statSync(path.join(dir, 'mcp-grants.json')).mode & 0o777).toBe(0o600);
});

test('starting a new sign-in and abandoning it keeps the grant working', async () => {
  const again = await person('POST', '/__api/setup/mcp:fakevendor', { action: 'start' });
  expect(again.json.state).toBe('awaiting'); // a fresh consent is asked for…
  const poll = await person('POST', '/__api/setup/mcp:fakevendor', { action: 'poll' });
  expect(poll.json.state).toBe('awaiting'); // the new sign-in is what is being waited on…
  const g = JSON.parse(fs.readFileSync(path.join(dir, 'mcp-grants.json'), 'utf8')).grants.fakevendor;
  expect(!!g.tokens?.access_token).toBe(true); // …but the grant it would replace keeps its tokens
  await person('POST', '/__api/setup/mcp:fakevendor', { action: 'cancel' });
  const after = await person('POST', '/__api/setup/mcp:fakevendor', { action: 'poll' });
  expect(after.json.state).toBe('done'); // abandoned: still connected
});

test('a callback with a state the host never issued is refused', async () => {
  const r = await fetch(`${base}/__api/mcp-oauth/callback?code=x&state=forged`);
  expect(r.status).toBe(400);
});

test('a session gets the grant over the gateway under its own name, and reads with the host token', async () => {
  const s = await newSession('reader');
  expect(s.mcp.mcpServers.fakevendor).toEqual({ type: 'http', url: `${base}/__mcp/s/fakevendor`, headers: { Authorization: 'Bearer ${ARIGAMI_TOKEN}' } });
  const c = await mcp('fakevendor', s.token);
  try {
    expect(text(await c.callTool({ name: 'list_issues', arguments: {} }))).toBe('ISSUE-1');
    // the vendor's token expires: the host refreshes it, nobody signs in again
    accessToken = 'expired-elsewhere';
    const before = refreshes;
    // (the vendor now rejects the old token and only the refresh gets a new one)
    const r = await c.callTool({ name: 'list_issues', arguments: {} });
    expect(text(r)).toBe('ISSUE-1');
    expect(refreshes).toBe(before + 1);
  } finally {
    await c.close();
  }
  expect(toolCalls.every((t) => t.auth === `Bearer at-${t === toolCalls[0] ? 1 : tokenIssues}`)).toBe(true);
});

test("a comment becomes a card and reaches the vendor only on a person's Send, unchanged", async () => {
  const s = await newSession('commenter');
  toolCalls.length = 0;
  const c = await mcp('fakevendor', s.token);
  try {
    const r = JSON.parse(text(await c.callTool({ name: 'save_comment', arguments: { issueId: 'ISSUE-1', body: 'Fixed in the latest build.' } })));
    expect(r.pending).toBe(true);
  } finally {
    await c.close();
  }
  expect(toolCalls.length).toBe(0);
  const card = (await person('GET', `/__api/sessions/${s.id}`)).json.action;
  expect(card.kind).toBe('outbound');
  expect(card.prompt).toContain('ISSUE-1');
  expect(card.prompt).toContain('Fixed in the latest build.');
  const self = await fetch(`${base}/__api/sessions/${s.id}/action/answer`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` }, body: JSON.stringify({ actionId: card.id, value: 'send' }) });
  expect(self.status).toBe(403);
  expect(toolCalls.length).toBe(0);
  expect((await person('POST', `/__api/sessions/${s.id}/action/answer`, { actionId: card.id, value: 'send' })).status).toBe(200);
  expect(toolCalls.map((t) => [t.tool, t.args])).toEqual([['save_comment', { issueId: 'ISSUE-1', body: 'Fixed in the latest build.' }]]);
});

// ---- send_batch: several messages, one card ----------------------------------------
const item = (issueId: string, body: string, extra = {}) => ({ server: 'fakevendor', tool: 'save_comment', args: { issueId, body, ...extra } });
async function fileBatch(s: { id: string; token: string }, items: unknown, target = s.id) {
  const r = await fetch(`${base}/__api/sessions/${target}/outbound/batch`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` }, body: JSON.stringify({ items, why: 'triage' }) });
  return { status: r.status, json: (await r.json()) as any };
}
const cardOf = async (id: string) => (await person('GET', `/__api/sessions/${id}`)).json.action;
const answer = (id: string, body: unknown) => person('POST', `/__api/sessions/${id}/action/answer`, body);
const report = (id: string, what: string) => until(async () => {
  const c = (await person('GET', `/__api/sessions/${id}/chat`)).json as any[];
  return c.map((e) => JSON.stringify(e)).find((e) => e.includes('[host] The owner approved') && e.includes(what));
});

test('a batch is one card with every item verbatim; nothing goes out until a person sends it', async () => {
  const s = await newSession('batch-card');
  toolCalls.length = 0;
  const c = await mcp('arigami', s.token);
  try {
    const r = JSON.parse(text(await c.callTool({ name: 'send_batch', arguments: { why: 'triage', items: [item('I-1', 'one\n**two**'), item('I-2', 'second', { parentId: 'P9' })] } })));
    expect(r.pending).toBe(true);
  } finally {
    await c.close();
  }
  const card = await cardOf(s.id);
  expect(card.kind).toBe('outbound');
  for (const t of ['I-1', 'one\n**two**', 'I-2', 'second', '{"parentId":"P9"}', 'Why: triage']) expect(card.prompt).toContain(t);
  expect(card.outboundBatch.map((i: any) => [i.to, i.text, i.rest, i.exec.args])).toEqual([
    ['I-1', 'one\n**two**', {}, { issueId: 'I-1', body: 'one\n**two**' }],
    ['I-2', 'second', { parentId: 'P9' }, { issueId: 'I-2', body: 'second', parentId: 'P9' }],
  ]);
  // neither the session nor anything holding the host's own token may press Send
  const asSession = await fetch(`${base}/__api/sessions/${s.id}/action/answer`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` }, body: JSON.stringify({ actionId: card.id, value: 'send' }) });
  expect(asSession.status).toBe(403);
  const asTab = await person('POST', '/__api/ext/presser/tool/press', { args: { id: s.id, actionId: card.id } });
  expect(asTab.json.ok).toBe(false);
  expect(JSON.stringify(asTab.json)).toContain('only a person can answer this card');
  // nor rewrite the card, or take another session's name
  const patched = await fetch(`${base}/__api/sessions/${s.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}` }, body: JSON.stringify({ action: { ...card, outboundBatch: [] } }) });
  expect(patched.status).toBe(403);
  const other = await newSession('batch-other');
  expect((await fileBatch(other, [item('I-1', 'x')], s.id)).status).toBe(403);
  expect(toolCalls.length).toBe(0);
  for (const items of [[], [0, 0], [7], [-1], ['0'], 'all']) expect((await answer(s.id, { actionId: card.id, value: 'send', items })).status).toBe(400);
  expect((await answer(s.id, { actionId: card.id, value: 'deny' })).status).toBe(200);
  expect(toolCalls.length).toBe(0);
  expect(await cardOf(s.id)).toBe(null);
}, 60_000);

test('Send makes exactly the ticked calls once, in order, past a failure, with one report', async () => {
  const s = await newSession('batch-send');
  toolCalls.length = 0;
  await fileBatch(s, [item('I-1', 'a'), item('BROKEN', 'b'), item('I-3', 'c'), item('I-4', 'd')]);
  const card = await cardOf(s.id);
  const clicks = await Promise.all([1, 2, 3].map(() => answer(s.id, { actionId: card.id, value: 'send', items: [3, 0, 1] })));
  expect(clicks.map((c) => c.status).sort()).toEqual([202, 409, 409]);
  const line = await report(s.id, '1 failed');
  expect(toolCalls.map((t) => t.args)).toEqual([{ issueId: 'I-1', body: 'a' }, { issueId: 'BROKEN', body: 'b' }, { issueId: 'I-4', body: 'd' }]);
  for (const t of ['approved 3 of 4', '2 sent', 'to I-1 — SENT', 'to BROKEN — FAILED: no such issue', 'to I-3 — NOT SENT', 'to I-4 — SENT']) expect(line).toContain(t);
  expect(await cardOf(s.id)).toBe(null);
}, 60_000);

test('a batch with any item that cannot work files no card and says which', async () => {
  const s = await newSession('batch-bad');
  const bad = async (it: unknown) => {
    const r = await fileBatch(s, [item('I-1', 'ok'), it]);
    expect(r.status).toBe(400);
    expect(await cardOf(s.id)).toBe(null);
    return r.json.error as string;
  };
  expect(await bad({ server: 'fakevendor', tool: 'list_issues', args: {} })).toContain('item 2: "list_issues" does not send');
  expect(await bad({ server: 'nope', tool: 'save_comment', args: {} })).toContain('no connected server');
  expect(await bad({ server: 'fakevendor', tool: 'save_comment', args: { issueId: 'I-2' } })).toContain('missing required argument(s): body');
  expect(await bad({ server: 'fakevendor', tool: 'post_nothing', args: {} })).toContain('no tool');
  expect(await bad({ server: 'ext-missing', tool: 'send_x', args: {} })).toContain('not loaded');
  expect(await bad(item('I-1', 'ok'))).toContain('the same message as item 1');
}, 60_000);

test('a new card never drops a pending one: outbound cards queue, and come back after a question', async () => {
  const s = await newSession('batch-queue');
  toolCalls.length = 0;
  await fileBatch(s, [item('Q-1', 'a')]);
  const first = await cardOf(s.id);
  await fileBatch(s, [item('Q-2', 'b')]);
  await fileBatch(s, [item('Q-2', 'b')]); // the same again is not a second card
  expect((await cardOf(s.id)).id).toBe(first.id);
  await person('POST', `/__api/sessions/${s.id}/action`, { prompt: 'Quick question?', buttons: [{ label: 'Yes', value: 'yes' }] });
  const q = await cardOf(s.id);
  expect(q.prompt).toBe('Quick question?');
  const wire = (await person('GET', '/__api/sessions')).json.find((x: any) => x.id === s.id);
  expect([wire.actionQueued, wire.actionQueue]).toEqual([2, undefined]);
  expect((await answer(s.id, { actionId: first.id, value: 'send' })).status).toBe(409); // not the card on screen
  await person('POST', `/__api/sessions/${s.id}/action/dismiss`, { actionId: q.id });
  expect((await cardOf(s.id)).id).toBe(first.id);
  await answer(s.id, { actionId: first.id, value: 'send' });
  await report(s.id, 'Q-1');
  const second = await cardOf(s.id);
  expect(second.outboundBatch[0].to).toBe('Q-2');
  await answer(s.id, { actionId: second.id, value: 'deny' });
  expect(await cardOf(s.id)).toBe(null);
  expect(toolCalls.map((t) => t.args.issueId)).toEqual(['Q-1']);
}, 60_000);

test('a host restart in the middle of a batch sends nothing twice and reports what happened', async () => {
  const s = await newSession('batch-restart');
  toolCalls.length = 0;
  await fileBatch(s, [item('R-1', 'a'), item('SLOW', 'b'), item('R-3', 'c')]);
  const card = await cardOf(s.id);
  expect((await answer(s.id, { actionId: card.id, value: 'send' })).status).toBe(202);
  await until(async () => toolCalls.some((t) => t.args.issueId === 'SLOW'));
  host.kill('SIGKILL');
  await new Promise((r) => (host.exitCode !== null || host.signalCode ? r(null) : host.once('exit', r)));
  await startHost();
  const line = await report(s.id, 'restarted');
  for (const t of ['to R-1 — SENT', 'to SLOW — UNKNOWN', 'to R-3 — NOT SENT']) expect(line).toContain(t);
  expect(await cardOf(s.id)).toBe(null);
  expect((await answer(s.id, { actionId: card.id, value: 'send' })).status).toBe(409);
  expect(toolCalls.map((t) => t.args.issueId)).toEqual(['R-1', 'SLOW']);
  expect(fs.readdirSync(path.join(dir, 'outbound-runs'))).toEqual([]);
}, 90_000);

test("the /mcp panel shows the host's grant as connected, not the CLI's stale twin", async () => {
  const list = await person('GET', '/__api/mcp/servers?force=1');
  const row = list.json.find((r: any) => r.name === 'fakevendor');
  expect(row).toMatchObject({ status: 'connected', source: 'arigami' });
  // the session panel: the CLI's stale twin says "Needs authentication" in the probe — the row does not
  const s = await newSession('panel');
  await person('POST', `/__api/sessions/${s.id}/mcp/check`, { force: true });
  const rows = (await person('GET', `/__api/sessions/${s.id}/mcp/servers`)).json.servers;
  expect(rows.filter((r: any) => r.name === 'fakevendor')).toEqual([{ name: 'fakevendor', via: 'gateway', kind: 'grant', status: 'connected', statusText: 'connected via Arigami', logout: 'host' }]);
  expect(rows.find((r: any) => r.name === 'arigami')).toMatchObject({ via: 'gateway', status: 'connected' });
}, 60000);

test('Disconnect forgets the grant; the gateway stops serving it', async () => {
  const s = await newSession('after');
  // the panel's Sign out is the host disconnect
  const d = await person('POST', '/__api/mcp/logout', { name: 'fakevendor' });
  expect(d.status).toBe(200);
  const r = await fetch(`${base}/__mcp/s/fakevendor`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${s.token}` },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });
  expect(r.status).toBe(404);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'mcp-grants.json'), 'utf8')).grants.fakevendor).toBeUndefined();
});
