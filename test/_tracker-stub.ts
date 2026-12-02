// A small issue-tracker MCP server for tests: two projects, every call recorded.
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const ro = { readOnlyHint: true };
const TOOLS = [{ name: 'list_issues', annotations: ro }, { name: 'get_issue', annotations: ro }, { name: 'search', annotations: ro }, { name: 'update_issue' }, { name: 'send_note' }]
  .map((t) => ({ ...t, description: t.name, inputSchema: { type: 'object' as const } }));
const ISSUES: Record<string, { id: string; project: string }> = { 'A-1': { id: 'A-1', project: 'P1' }, 'B-1': { id: 'B-1', project: 'P2' } };

export async function trackerStub() {
  const calls: { tool: string; args: any }[] = [];
  const srv = http.createServer(async (req, res) => {
    const s = new Server({ name: 'tracker', version: '0' }, { capabilities: { tools: {} } });
    // two pages
    s.setRequestHandler(ListToolsRequestSchema, async (r) => (r.params?.cursor ? { tools: TOOLS.slice(2) } : { tools: TOOLS.slice(0, 2), nextCursor: 'p2' }));
    s.setRequestHandler(CallToolRequestSchema, async (r) => {
      const args = (r.params.arguments || {}) as any;
      calls.push({ tool: r.params.name, args });
      return { content: [{ type: 'text', text: JSON.stringify(r.params.name === 'get_issue' ? ISSUES[args.id] || null : { ok: true }) }] };
    });
    const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void t.close(); void s.close(); });
    await s.connect(t);
    await t.handleRequest(req, res);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as any).port}/mcp`, calls, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
}
