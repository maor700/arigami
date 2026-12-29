// Claude's own helpers (its Agent tool) → the session's helpers (subagents.ts). What Claude's stream says about them:
//   assistant tool_use Agent|Task           the session starts one: its id is the tool call's id
//   system task_started                     task_id, tool_use_id, description, prompt, is_backgrounded
//   system task_progress                    description of the step it runs now
//   system task_updated                     patch.status (task_id only)
//   system task_notification                status and summary: how it ended, and its report
//   assistant|user with parent_tool_use_id  what the helper says and does
//   user tool_result for the Agent call     the hand-back the session reads
// None of it goes into the session's chat. The chat gets one line, `{kind:'agents', ids}` (decision 21).
import { helperChanged, helperOf, helperStarted, logHelper, noteHelperTool } from './subagents.js';
import type { SubState } from './lib/subagents.js';

export const HELPER_TOOLS = new Set(['Agent', 'Task']);

type Append = (sid: string, ev: Record<string, unknown>) => unknown;

interface Track {
  /** task_id → the helper's id (the Agent call's id) */
  tasks: Map<string, string>;
  background: Set<string>;
  reported: Set<string>;
  /** a helper's calls of the host's own tools: they show as cards, so their echo is left out too */
  hidden: Set<string>;
}
const tracks = new Map<string, Track>();
const trackOf = (sid: string): Track => {
  let t = tracks.get(sid);
  if (!t) tracks.set(sid, (t = { tasks: new Map(), background: new Set(), reported: new Set(), hidden: new Set() }));
  return t;
};
export const forgetClaudeHelpers = (sid: string): void => void tracks.delete(sid);

const END: Record<string, SubState> = { completed: 'done', failed: 'fail', killed: 'stopped', stopped: 'stopped', cancelled: 'stopped', error: 'fail' };
const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '');

/** The session's Agent call. Returns true: the call is the helper's, not a line of the chat. */
export function onAgentCall(sid: string, block: { id: string; name: string; input?: any }, model: string | null, append: Append): boolean {
  const input = block.input || {};
  const started = helperStarted(sid, { id: block.id, title: input.description || input.subagent_type || block.name, engine: 'claude', model: input.model || model, task: input.prompt });
  if (started) append(sid, { kind: 'agents', ids: [block.id], titles: [String(input.description || block.name)] });
  if (input.run_in_background === true) trackOf(sid).background.add(block.id);
  return true;
}

/** A message of the helper itself (parent_tool_use_id). */
export function onHelperMessage(sid: string, j: any): void {
  const sub = String(j.parent_tool_use_id);
  for (const b of j.message?.content || []) {
    if (j.type === 'assistant') {
      if (b.type === 'text' && b.text) logHelper(sid, sub, { kind: 'assistant-text', text: b.text });
      else if (b.type === 'thinking' && b.thinking) logHelper(sid, sub, { kind: 'thinking', text: b.thinking });
      else if (b.type === 'tool_use') {
        noteHelperTool(sid, b.id, sub);
        if (typeof b.name === 'string' && b.name.startsWith('mcp__arigami__')) { // the host's own tools show as cards
          trackOf(sid).hidden.add(b.id);
          continue;
        }
        logHelper(sid, sub, { kind: 'tool-use', name: b.name, input: b.input, toolUseId: b.id });
        helperChanged(sid, sub, { now: b.input?.description || b.name });
      }
    } else if (b.type === 'tool_result') {
      if (trackOf(sid).hidden.delete(b.tool_use_id)) continue;
      logHelper(sid, sub, { kind: 'tool-result', toolUseId: b.tool_use_id, content: b.content ?? '', isError: !!b.is_error });
    }
    // The first user message of a helper is its task: task_started brought it already.
  }
}

/** The hand-back of an Agent call. The report goes to the helper's view when the notification did not bring it. */
export function onAgentResult(sid: string, block: { tool_use_id: string; content?: unknown; is_error?: boolean }): boolean {
  if (!helperOf(sid, block.tool_use_id)) return false;
  const t = trackOf(sid);
  if (!t.reported.has(block.tool_use_id) && !t.background.has(block.tool_use_id)) {
    t.reported.add(block.tool_use_id);
    logHelper(sid, block.tool_use_id, { kind: 'report', text: textOf(block.content), isError: !!block.is_error });
  }
  if (!t.background.has(block.tool_use_id)) helperChanged(sid, block.tool_use_id, { state: block.is_error ? 'fail' : 'done' });
  return true;
}

/** system task_* events. Returns true when it was one. */
export function onTaskEvent(sid: string, j: any): boolean {
  const t = trackOf(sid);
  switch (j.subtype) {
    case 'task_started': {
      if (!j.tool_use_id) return true;
      // A command or a watch in the background is a task as well (task_type local_bash, …), and no helper.
      if (!helperOf(sid, j.tool_use_id) && j.task_type !== 'local_agent' && !j.subagent_type) return true;
      t.tasks.set(String(j.task_id), String(j.tool_use_id));
      if (j.is_backgrounded) t.background.add(String(j.tool_use_id));
      if (!helperOf(sid, j.tool_use_id)) helperStarted(sid, { id: String(j.tool_use_id), title: j.description, engine: 'claude', task: j.prompt });
      return true;
    }
    case 'task_progress': {
      const sub = j.tool_use_id ? String(j.tool_use_id) : t.tasks.get(String(j.task_id));
      if (sub && typeof j.description === 'string') helperChanged(sid, sub, { now: j.description });
      return true;
    }
    case 'task_updated': {
      const sub = t.tasks.get(String(j.task_id));
      const end = END[String(j.patch?.status || '')];
      if (sub && end) helperChanged(sid, sub, { state: end });
      return true;
    }
    case 'task_notification': {
      const sub = j.tool_use_id ? String(j.tool_use_id) : t.tasks.get(String(j.task_id));
      if (!sub || !helperOf(sid, sub)) return true;
      if (typeof j.summary === 'string' && j.summary && !t.reported.has(sub)) {
        t.reported.add(sub);
        logHelper(sid, sub, { kind: 'report', text: j.summary, isError: j.status === 'failed' });
      }
      helperChanged(sid, sub, { state: END[String(j.status)] || 'done', ...(typeof j.summary === 'string' && j.summary ? { now: j.summary } : {}) });
      return true;
    }
    default:
      return false;
  }
}

/** A turn ended. A helper of the turn that did not say how it ended ended with it; one in the background goes on. */
export function onTurnEnd(sid: string, failed: boolean, list: { id: string; state: string }[]): void {
  const t = trackOf(sid);
  for (const h of list) if (h.state === 'work' && !t.background.has(h.id)) helperChanged(sid, h.id, { state: failed ? 'stopped' : 'done' });
}
