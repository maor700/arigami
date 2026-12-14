// The engine's own helpers of a session (lib/subagents.ts): their place on the session's record, and what each one said.
// What a helper says never goes into its session's chat (decision 21). It goes into one file per session,
// CHAT_DIR/<session>.agents.jsonl, each line marked with the helper it belongs to. The file goes with the session's chat
// (reap.ts removes `<id>.*`), and the search index does not read it (chat-index.ts reads `<id>.jsonl` only).
import fs from 'node:fs';
import path from 'node:path';
import { broadcast } from './bus.js';
import { CHAT_DIR, getSession, setSubagents } from './state.js';
import { helperNow, helperTitle, stopAll, upsertNative, type Subagent } from './lib/subagents.js';

export interface HelperEvent {
  sub: string;
  seq: number;
  ts: number;
  kind: 'task' | 'assistant-text' | 'thinking' | 'tool-use' | 'tool-result' | 'report';
  text?: string;
  name?: string;
  input?: unknown;
  toolUseId?: string;
  content?: unknown;
  isError?: boolean;
}

/** A helper's step can be long (a file it read). The session's own chat keeps full rows; this view needs the start only. */
const CLIP = 8000;
const fileOf = (sid: string): string => path.join(CHAT_DIR, `${sid}.agents.jsonl`);
const seqs = new Map<string, number>();

function clip(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > CLIP ? `${v.slice(0, CLIP)}…` : v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clip(x, depth + 1));
  if (v && typeof v === 'object' && depth < 4) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, depth + 1)]));
  return v;
}

function nextSeq(sid: string): number {
  let n = seqs.get(sid);
  if (n == null) {
    n = 0;
    try {
      const txt = fs.readFileSync(fileOf(sid), 'utf8'); // host-only: the helpers' log
      for (let i = 0; i < txt.length; i++) if (txt[i] === '\n') n++;
    } catch { /* no helper spoke yet */ }
  }
  seqs.set(sid, n + 1);
  return n + 1;
}

/** One step of a helper. The cockpit gets it at once on the socket (`subagent:<session>`). */
export function logHelper(sid: string, sub: string, ev: Omit<HelperEvent, 'sub' | 'seq' | 'ts'>): void {
  const row = { ...(clip(ev) as object), sub, seq: nextSeq(sid), ts: Date.now() } as HelperEvent;
  try {
    fs.mkdirSync(CHAT_DIR, { recursive: true });
    fs.appendFileSync(fileOf(sid), JSON.stringify(row) + '\n'); // host-only: the helpers' log
  } catch (e) {
    console.error('[subagents] append failed:', (e as Error).message);
  }
  broadcast({ type: `subagent:${sid}`, sub, event: row });
}

/** What one helper said, the last `limit` steps. */
export function helperLog(sid: string, sub: string, limit = 400): HelperEvent[] {
  let txt = '';
  try {
    txt = fs.readFileSync(fileOf(sid), 'utf8'); // host-only: the helpers' log
  } catch {
    return [];
  }
  const out: HelperEvent[] = [];
  for (const l of txt.split('\n')) {
    if (!l || !l.includes(`"sub":${JSON.stringify(sub)}`)) continue;
    try { out.push(JSON.parse(l)); } catch { /* a torn line */ }
  }
  return out.slice(-limit);
}

/** Every helper's steps from `since` (ms) on, oldest first: what the helpers did in the session's turns (aftermath.ts). */
export function helperStepsSince(sid: string, since: number): HelperEvent[] {
  let txt = '';
  try {
    txt = fs.readFileSync(fileOf(sid), 'utf8'); // host-only: the helpers' log
  } catch {
    return [];
  }
  const out: HelperEvent[] = [];
  for (const l of txt.split('\n')) {
    if (!l) continue;
    try {
      const e = JSON.parse(l) as HelperEvent;
      if (e.ts >= since) out.push(e);
    } catch { /* a torn line */ }
  }
  return out;
}

export const forgetHelperLog = (sid: string): void => void seqs.delete(sid);

/** A helper the engine started. Returns false when it is known already. */
export function helperStarted(sid: string, h: { id: string; title: unknown; engine: string; model?: string | null; task?: unknown }): boolean {
  const s = getSession(sid);
  if (!s || (s.engineHelpers || []).some((x) => x.id === h.id)) return false;
  const title = helperTitle(h.title) || h.id;
  setSubagents(sid, (list) => upsertNative(list, h.id, {}, { title, state: 'work', engine: h.engine, model: h.model || null, native: true, now: '', startedAt: new Date().toISOString(), endedAt: null }));
  if (h.task) logHelper(sid, h.id, { kind: 'task', text: String(h.task) });
  return true;
}

export function helperChanged(sid: string, id: string, patch: Partial<Pick<Subagent, 'state' | 'now' | 'model' | 'title'>>): void {
  const p: Partial<Subagent> = { ...patch };
  if (patch.now !== undefined) p.now = helperNow(patch.now);
  if (patch.title !== undefined) p.title = helperTitle(patch.title);
  if (patch.state && patch.state !== 'work' && patch.state !== 'approve') p.endedAt = new Date().toISOString();
  setSubagents(sid, (list) => {
    const cur = list.find((x) => x.id === id);
    if (!cur) return list;
    // An ended helper stays ended: a late progress line does not start it again. Only the engine's own word on how it
    // ended replaces a stop the host assumed (a helper in the background can outlive the turn that stopped).
    const engineEnd = cur.state === 'stopped' && (p.state === 'done' || p.state === 'fail');
    if (cur.state !== 'work' && cur.state !== 'approve' && !engineEnd) {
      delete p.state;
      delete p.endedAt;
    }
    return Object.entries(p).every(([k, v]) => (cur as unknown as Record<string, unknown>)[k] === v) ? list : upsertNative(list, id, p);
  });
}

/** The session stopped, or its engine is gone: what still ran stops with it. */
export function stopHelpers(sid: string): void {
  setSubagents(sid, (list) => stopAll(list, new Date().toISOString()));
}

export const helperOf = (sid: string, id: string): Subagent | null => (getSession(sid)?.engineHelpers || []).find((x) => x.id === id) || null;

// The engine's id of a tool call a helper made → that helper. Only in memory: a call waits for its answer in the same process.
const tools = new Map<string, Map<string, string>>();
const TOOLS_KEPT = 500;
export function noteHelperTool(sid: string, toolId: string, helperId: string): void {
  if (!toolId) return;
  let m = tools.get(sid);
  if (!m) tools.set(sid, (m = new Map()));
  m.set(toolId, helperId);
  if (m.size > TOOLS_KEPT) m.delete(m.keys().next().value!);
}
export const helperOfTool = (sid: string, toolId: string | undefined): Subagent | null => {
  const h = toolId ? tools.get(sid)?.get(toolId) : null;
  return h ? helperOf(sid, h) : null;
};
export const forgetHelperTools = (sid: string): void => void tools.delete(sid);
