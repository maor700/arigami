// send_batch: several messages on ONE card — resolve() builds the calls, run() makes the approved ones, each at most once.
import fs from 'node:fs';
import path from 'node:path';
import { ARIGAMI_DIR } from './instance.js';
import { isOutbound, batchItem, BATCH_MAX_ITEMS, BATCH_MAX_BYTES } from './outbound.js';
import type { BatchItem, BatchRun, OutboundExec } from './outbound.js';

type Schema = { name: string; inputSchema?: { required?: unknown } };

function checkSchema(list: Schema[], tool: string, args: Record<string, unknown>): void {
  const def = list.find((t) => t.name === tool);
  if (!def) throw new Error(`no tool "${tool}" on this server`);
  const required = Array.isArray(def.inputSchema?.required) ? (def.inputSchema!.required as string[]) : [];
  const missing = required.filter((k) => args[k] === undefined || args[k] === null);
  if (missing.length) throw new Error(`missing required argument(s): ${missing.join(', ')}`);
}

async function toExec(owner: string, server: string, tool: string, args: Record<string, unknown>, listed: Map<string, Schema[]>): Promise<OutboundExec> {
  const direct = `"${tool}" does not send to a person — call it directly`;
  if (server === 'whatsapp') {
    if (tool !== 'send_message') throw new Error(direct);
    return { via: 'whatsapp', tool, args };
  }
  if (server === 'composio-mcp') {
    const cm = await import('./composio-mcp.js');
    if (!cm.isComposioSender(tool)) throw new Error(direct);
    const { tools, accountOf } = await cm.toolsFor(owner as any);
    const account = accountOf.get(tool);
    if (!account) throw new Error(`no connected account for ${tool}`);
    checkSchema(tools as Schema[], tool, args);
    return { via: 'composio', tool, args, account: account.id, user: account.userId };
  }
  if (server.startsWith('ext-')) {
    const extensions = await import('../extensions.js');
    const name = server.slice(4);
    const e = extensions.getExtension(name) as any;
    if (!e || e.state !== 'loaded') throw new Error(`extension "${name}" is not loaded`);
    if (!isOutbound(tool, (e.manifest?.outbound || []).map(String))) throw new Error(direct);
    return { via: 'ext', ext: name, tool, args };
  }
  const grants = await import('./mcp-grants.js');
  const g = grants.getGrant(server);
  if (!g || (g.owner !== 'global' && g.owner !== owner)) throw new Error(`no connected server "${server}"`);
  if (!isOutbound(tool)) throw new Error(direct);
  if (!listed.has(server)) listed.set(server, ((await (await grants.clientFor(server)).listTools()) as any).tools || []);
  checkSchema(listed.get(server)!, tool, args);
  return { via: 'mcp', server, tool, args };
}

/** The card's items, or every reason it cannot be filed. `allowed` = this session's agent may call that tool. */
export async function resolve(
  raw: unknown,
  owner: string,
  allowed: (toolName: string, args: unknown) => string | null
): Promise<{ items: BatchItem[] } | { error: string }> {
  if (!Array.isArray(raw) || !raw.length) return { error: 'items must be a non-empty list of {server, tool, args}' };
  if (raw.length > BATCH_MAX_ITEMS) return { error: `at most ${BATCH_MAX_ITEMS} messages on one card` };
  if (JSON.stringify(raw).length > BATCH_MAX_BYTES) return { error: `the batch is too large for one card (${BATCH_MAX_BYTES} characters)` };
  const items: BatchItem[] = [];
  const errors: string[] = [];
  const listed = new Map<string, Schema[]>();
  const seen = new Map<string, number>();
  for (const [i, it] of (raw as any[]).entries()) {
    try {
      const server = String(it?.server || '');
      const tool = String(it?.tool || '');
      const args = it?.args && typeof it.args === 'object' && !Array.isArray(it.args) ? (it.args as Record<string, unknown>) : null;
      if (!server || !tool || !args) throw new Error('server, tool and args are required');
      const denied = allowed(server === 'whatsapp' ? 'whatsapp' : `mcp__${server}__${tool}`, args);
      if (denied) throw new Error(denied);
      const exec = await toExec(owner, server, tool, args, listed);
      const key = JSON.stringify(exec);
      if (seen.has(key)) throw new Error(`the same message as item ${seen.get(key)! + 1}`);
      seen.set(key, i);
      items.push(batchItem(exec));
    } catch (e) {
      errors.push(`item ${i + 1}: ${(e as Error).message}`);
    }
  }
  return errors.length ? { error: `no card was filed — ${errors.join('; ')}` } : { items };
}

// ---- sending -----------------------------------------------------------------

const active = new Set<string>(); // claimed by THIS process — never "unfinished"
const runsDir = (): string => path.join(ARIGAMI_DIR, 'outbound-runs');
const runFile = (id: string): string => path.join(runsDir(), `${id.replace(/[^A-Za-z0-9_-]/g, '')}.json`);

function save(run: BatchRun): void {
  const file = runFile(run.id);
  const fd = fs.openSync(`${file}.tmp`, 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(run));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(`${file}.tmp`, file);
}

/** Claim the card: throws when it was already claimed, so a card can be sent only once — also after a restart. */
export function claim(id: string, sessionId: string, items: BatchItem[], picked: number[]): BatchRun {
  const run: BatchRun = { id, sessionId, items, states: items.map((_, i) => (picked.includes(i) ? 'queued' : 'skipped')), errors: {} };
  fs.mkdirSync(runsDir(), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(runFile(id), 'wx', 0o600));
  active.add(id);
  try {
    save(run);
  } catch (e) {
    finish(id); // nothing was sent: the card can be pressed again
    throw e;
  }
  return run;
}

/** Every approved call, one after another; a failure never stops the rest. */
export async function run(r: BatchRun, perform: (exec: OutboundExec) => Promise<{ ok: boolean; error?: string }>): Promise<BatchRun> {
  for (const [i, it] of r.items.entries()) {
    if (r.states[i] !== 'queued') continue;
    r.states[i] = 'sending';
    try {
      save(r);
    } catch (e) {
      r.states[i] = 'failed';
      r.errors[i] = `not attempted: ${(e as Error).message}`;
      continue;
    }
    const out = await perform(it.exec).catch((e) => ({ ok: false, error: (e as Error).message }));
    r.states[i] = out.ok ? 'sent' : 'failed';
    if (!out.ok) r.errors[i] = String(out.error || 'unknown error').slice(0, 300);
    try { save(r); } catch { /* the report below still has it */ }
  }
  return r;
}

export function finish(id: string): void {
  active.delete(id);
  try { fs.unlinkSync(runFile(id)); } catch { /* already gone */ }
}

/** Runs a previous host process did not finish reporting. */
export function unfinished(): BatchRun[] {
  let names: string[] = [];
  try { names = fs.readdirSync(runsDir()).filter((f) => f.endsWith('.json') && !active.has(f.slice(0, -5))); } catch { return []; }
  const out: BatchRun[] = [];
  for (const f of names) {
    const file = path.join(runsDir(), f);
    try { out.push(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { fs.rmSync(file, { force: true }); } // unreadable = claimed, nothing sent yet
  }
  return out;
}
