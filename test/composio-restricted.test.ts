// A Composio sender for a RESTRICTED session follows the rule of every other connection (connection-policy.ts): with the
// owner's "don't ask again" on composio-mcp in a named profile it sends, with no card; without it, it is refused at once.
// A Full session: a card every time, as before.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { restrictedHost } from './_restricted-host.ts';

let h: Awaited<ReturnType<typeof restrictedHost>>;
let stub: ReturnType<typeof Bun.serve>;
const executed: string[] = [];
beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/connected_accounts') return Response.json({ items: [{ id: 'ca_gmail', status: 'ACTIVE', user_id: 'default', toolkit: { slug: 'gmail' } }] });
      if (u.pathname === '/tools') return Response.json({ items: u.searchParams.get('toolkit_slug') === 'gmail' ? [{ slug: 'GMAIL_FETCH_EMAILS', name: 'Fetch', description: 'list', input_parameters: {} }, { slug: 'GMAIL_SEND_EMAIL', name: 'Send', description: 'send', input_parameters: {} }] : [] });
      const ex = /^\/tools\/execute\/([A-Z_]+)$/.exec(u.pathname);
      if (ex && req.method === 'POST') { executed.push(ex[1]); return Response.json({ successful: true, data: { ok: ex[1] } }); }
      return new Response('no', { status: 404 });
    },
  });
  h = await restrictedHost({ COMPOSIO_API_KEY: 'test-composio-key', ARIGAMI_COMPOSIO_BASE: `http://127.0.0.1:${stub.port}` });
}, 60_000);
afterAll(async () => { await h?.stop(); stub?.stop(true); });

async function send(token: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/__mcp/s/composio-mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    const names = ((await c.listTools()) as any).tools.map((t: any) => t.name);
    const r = (await c.callTool({ name: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@example.test', body: 'hi' } })) as any;
    return { names, text: String(r.content?.[0]?.text || ''), error: !!r.isError };
  } finally { await c.close(); }
}
const card = async (id: string) => (await h.call(h.admin, 'GET', `/sessions/${id}`)).json.action ?? null;

test('restricted, without "don\'t ask again": refused at once, no card, nothing sent, and listed as blocked', async () => {
  await h.store({ mail: { tools: ['git'], connections: { 'composio-mcp': {} } } });
  const s = await h.session('mail');
  const r = await send(s.token);
  expect(r.names).not.toContain('GMAIL_SEND_EMAIL');
  expect([r.error, r.text]).toEqual([true, expect.stringContaining("don't ask again")]);
  expect([await card(s.id), executed]).toEqual([null, []]);
  const blocked = (await h.call(h.admin, 'GET', '/session-profiles/blocked')).json.blocked.filter((b: any) => b.session === s.id);
  expect(blocked).toMatchObject([{ tool: 'mcp__composio-mcp__GMAIL_SEND_EMAIL', cause: 'ask', profileId: 'mail' }]);
}, 30_000);

test('restricted, with "don\'t ask again": sent, with no card', async () => {
  await h.store({ mail: { tools: ['git'], connections: { 'composio-mcp': { noAsk: true } } } });
  const s = await h.session('mail');
  const r = await send(s.token);
  expect(r.names).toContain('GMAIL_SEND_EMAIL');
  expect([r.error, r.text]).toEqual([false, expect.stringContaining('GMAIL_SEND_EMAIL')]);
  expect([await card(s.id), executed]).toEqual([null, ['GMAIL_SEND_EMAIL']]);
}, 30_000);

test('Full: a card, nothing sent until a person presses Send', async () => {
  executed.length = 0;
  const s = await h.session();
  const r = await send(s.token);
  expect([r.error, JSON.parse(r.text).pending]).toEqual([false, true]);
  expect(await card(s.id)).toMatchObject({ kind: expect.any(String) });
  expect(executed).toEqual([]);
}, 30_000);
