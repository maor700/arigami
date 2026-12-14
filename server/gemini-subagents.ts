// Gemini's own helpers (agy's invoke_subagent and browser_subagent) → the session's helpers (subagents.ts).
// What agy 1.5.30 gives over ACP, measured: the call itself (args Prompt, Role, TypeName), which completes at once, and then
// the helper's tool calls in the SAME ACP session, each with its id prefixed by the helper's own id ("<agent id>:<call id>"),
// with their permission requests. It gives no text of the helper, no link from the call to the agent id, and no end.
// So: a prefix is joined to the oldest started helper that has none yet (with helpers in parallel the order can be wrong),
// and a helper ends with the turn that started it.
import { helperChanged, helperOf, helperStarted, noteHelperTool } from './subagents.js';

type Append = (sid: string, ev: Record<string, unknown>) => unknown;

export const HELPER_CALLS = new Set(['invoke_subagent', 'browser_subagent']);
const PREFIXED = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):./i;

interface Track { open: string[]; byPrefix: Map<string, string> }
const tracks = new Map<string, Track>();
const trackOf = (sid: string): Track => {
  let t = tracks.get(sid);
  if (!t) tracks.set(sid, (t = { open: [], byPrefix: new Map() }));
  return t;
};

/** A call that starts a helper. Returns true: it is not a line of the chat. */
export function onHelperCall(sid: string, toolCallId: string, raw: string, args: any, append: Append): boolean {
  if (!HELPER_CALLS.has(raw)) return false;
  const a = args || {};
  const title = a.Role || a.TaskName || a.Task || a.Prompt || raw;
  if (helperStarted(sid, { id: toolCallId, title, engine: 'gemini', task: a.Prompt || a.Task || a.Url })) {
    append(sid, { kind: 'agents', ids: [toolCallId], titles: [String(title)] });
    trackOf(sid).open.push(toolCallId);
  }
  return true;
}

/** The helper a tool call belongs to, or null when the session made it. */
export function helperOfCall(sid: string, toolCallId: string): string | null {
  const m = PREFIXED.exec(toolCallId);
  if (!m) return null;
  const t = trackOf(sid);
  let h = t.byPrefix.get(m[1]);
  if (!h) {
    h = t.open.shift();
    if (!h) return null; // a helper of an earlier turn: its tool call stays in the chat, as before
    t.byPrefix.set(m[1], h);
  }
  noteHelperTool(sid, toolCallId, h);
  return helperOf(sid, h) ? h : null;
}

/** The turn ended: agy says nothing about its helpers' end, so they end with it. */
export function onGeminiTurnEnd(sid: string, failed: boolean): void {
  const t = trackOf(sid);
  for (const h of new Set([...t.open, ...t.byPrefix.values()])) helperChanged(sid, h, { state: failed ? 'stopped' : 'done' });
  tracks.delete(sid);
}
