// Codex's own helpers (its sub-agent threads) → the session's helpers (subagents.ts). What the app-server says about them
// (`codex app-server generate-json-schema`, v2, checked on codex-cli 0.174):
//   main thread item subAgentActivity       kind started|interacted|interrupted|completed, agentThreadId, agentPath, model
//   main thread item collabAgentToolCall    tool spawnAgent|wait|…, receiverThreadIds, prompt, model, agentsStates
//   notifications with the helper's threadId  its turn, its items and its approvals
// The helper's id is its thread id. The task is known only when a spawnAgent call carries its prompt; otherwise the title is
// the name codex gave the agent (the last part of agentPath).
import { helperChanged, helperOf, helperStarted, logHelper, noteHelperTool } from './subagents.js';
import type { SubState } from './lib/subagents.js';

type Append = (sid: string, ev: Record<string, unknown>) => unknown;

export const HELPER_ITEMS = new Set(['subAgentActivity', 'collabAgentToolCall']);
const END: Record<string, SubState> = { completed: 'done', failed: 'fail', errored: 'fail', interrupted: 'stopped', shutdown: 'stopped', notFound: 'stopped' };
const nameOf = (agentPath: unknown): string => String(agentPath || '').split('/').filter(Boolean).pop() || 'agent';

function started(sid: string, thread: string, title: unknown, model: unknown, task: unknown, append: Append): void {
  if (helperStarted(sid, { id: thread, title, engine: 'codex', model: typeof model === 'string' ? model : null, task })) append(sid, { kind: 'agents', ids: [thread], titles: [String(title)] });
}

/** An item of the session's own thread about its helpers. They never show as tool calls in the chat. */
export function onMainItem(sid: string, item: any, append: Append): void {
  if (item?.type === 'subAgentActivity') {
    const thread = String(item.agentThreadId || '');
    if (!thread) return;
    if (item.kind === 'started') started(sid, thread, nameOf(item.agentPath), item.model, null, append);
    else if (item.kind === 'completed') helperChanged(sid, thread, { state: 'done' });
    else if (item.kind === 'interrupted') helperChanged(sid, thread, { state: 'stopped' });
    return;
  }
  if (item?.type !== 'collabAgentToolCall') return;
  const receivers: string[] = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(String) : [];
  if (item.tool === 'spawnAgent') for (const thread of receivers) started(sid, thread, item.prompt || 'agent', item.model, item.prompt, append);
  for (const [thread, st] of Object.entries((item.agentsStates || {}) as Record<string, { status?: string; message?: string | null }>)) {
    const end = END[String(st?.status)];
    if (end) helperChanged(sid, thread, { state: end, ...(st?.message ? { now: st.message } : {}) });
  }
}

/** A notification of a helper's own thread. Returns false when the thread is not a helper of this session. */
export function onHelperThread(sid: string, j: any): boolean {
  const p = j.params || {};
  const thread = String(p.threadId || '');
  if (!helperOf(sid, thread)) return false;
  const item = p.item;
  switch (j.method) {
    case 'turn/started':
      helperChanged(sid, thread, { state: 'work' });
      break;
    case 'turn/completed':
      helperChanged(sid, thread, { state: END[String(p.turn?.status)] || 'done' });
      break;
    case 'item/started':
      if (!item?.id || item.type === 'agentMessage' || item.type === 'reasoning' || item.type === 'userMessage' || HELPER_ITEMS.has(item.type)) break;
      noteHelperTool(sid, String(item.id), thread);
      logHelper(sid, thread, { kind: 'tool-use', name: toolName(item), input: toolInput(item), toolUseId: String(item.id) });
      helperChanged(sid, thread, { now: toolName(item) === 'Bash' ? String(item.command || '') : toolName(item) });
      break;
    case 'item/completed':
      if (!item) break;
      if (item.type === 'agentMessage') {
        if (!item.text) break;
        const last = item.phase === 'final_answer';
        logHelper(sid, thread, { kind: last ? 'report' : 'assistant-text', text: String(item.text) });
        if (last) helperChanged(sid, thread, { now: String(item.text) });
      } else if (item.type === 'userMessage') {
        const text = (item.content || []).map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n');
        if (text) logHelper(sid, thread, { kind: 'task', text });
      } else if (item.type !== 'reasoning' && !HELPER_ITEMS.has(item.type)) {
        const failed = item.status === 'failed' || item.status === 'declined' || !!item.error;
        logHelper(sid, thread, { kind: 'tool-result', toolUseId: String(item.id), content: item.aggregatedOutput ?? item.result ?? '', isError: failed });
      }
      break;
    default:
      break; // deltas, status and usage of a helper are not the session's
  }
  return true;
}

const toolName = (item: any): string =>
  item.type === 'commandExecution' ? 'Bash' : item.type === 'fileChange' ? 'Edit' : item.type === 'mcpToolCall' ? `${item.server}__${item.tool}` : String(item.tool || item.type);
const toolInput = (item: any): unknown =>
  item.type === 'commandExecution' ? { command: item.command || '' } : item.type === 'fileChange' ? { file_path: (item.changes || []).map((c: any) => c?.path).join(', ') } : item.arguments ?? {};
