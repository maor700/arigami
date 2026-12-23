// What a session does that somebody outside of it can see: a command or an outside tool ended, a turn ended, the owner opened it.
// The engines and the cockpit say it here, and a source of statuses (session-statuses.ts) decides what it means for the source.
import { emitLocal, subscribe } from './bus.js';
import { getSession } from './state.js';

export type Activity =
  | { kind: 'turn-ended' | 'opened' }
  | { kind: 'outside'; tool: string; action: 'command' | 'mcp'; /** Only for the host itself: it can hold a secret. */ command?: string };

type Listener = (sessionId: string, a: Activity) => void;
const listeners = new Set<Listener>();
export function onActivity(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function tell(sessionId: string, a: Activity): void {
  for (const fn of listeners) try { fn(sessionId, a); } catch (e) { console.error('[activity]', (e as Error).message); }
  emitLocal('session.activity', a.kind === 'outside' ? { sessionId, kind: a.kind, tool: a.tool, action: a.action } : { sessionId, kind: a.kind });
}

export const noteOpened = (sessionId: string): void => tell(sessionId, { kind: 'opened' });

function outside(tool: string, input: any): Activity | null {
  if (tool.startsWith('mcp__')) return { kind: 'outside', tool, action: 'mcp' };
  const command = Array.isArray(input?.command) ? input.command.join(' ') : input?.command;
  return typeof command === 'string' ? { kind: 'outside', tool, action: 'command', command } : null;
}

const calls = new Map<string, Map<string, Activity>>(); // `chat:<id>` or `subagent:<id>` → its running calls
const inTurn = new Set<string>();
let started = false;

/** Every engine writes its tool calls to the chat, or to the log of a helper, in the same form. */
function noteRow(log: string, id: string, ev: any): void {
  if (ev?.kind === 'tool-use') {
    const a = outside(String(ev.name), ev.input);
    if (a) calls.set(log, (calls.get(log) || new Map()).set(ev.toolUseId, a));
  } else if (ev?.kind === 'tool-result') {
    const a = calls.get(log)?.get(ev.toolUseId);
    calls.get(log)?.delete(ev.toolUseId);
    if (a) tell(id, a);
  }
}

function noteState(id: string): void {
  const state = getSession(id)?.claude?.state;
  if (state === 'working' || state === 'awaiting-input') inTurn.add(id);
  else if (inTurn.delete(id)) {
    calls.delete(`chat:${id}`);
    tell(id, { kind: 'turn-ended' });
  }
}

export function startActivity(): void {
  if (started) return;
  started = true;
  subscribe((msg: any) => {
    const type = String(msg?.type);
    const log = /^(?:chat|subagent):(.+)$/.exec(type);
    if (log) noteRow(type, log[1], msg.event);
    else if (type === 'session-updated') noteState(String(msg.session?.id));
    else if (type === 'session-deleted') {
      inTurn.delete(msg.id);
      for (const l of ['chat', 'subagent']) calls.delete(`${l}:${msg.id}`);
    }
  });
}
