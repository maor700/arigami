// A session's helpers (sub-agents), one level below it. A helper is never a session of the list and never joins a project.
// Two sources in one list:
//   native   the engine's own helpers (Claude's Agent tool, Codex's sub-agent threads). Kept on the session's record, read only.
//   host-run a helper the host started for the session (create_session kind 'mutating' | 'readonly'). It is a session record of
//            its own, with its worktree, caps, watchdog and report_to_master; the list leaves it out and its session shows it.
// Pure: what is computed here comes from records and callbacks only.
import type { SessionState, StateName } from '../session-state.js';

export type SubState = 'work' | 'approve' | 'done' | 'fail' | 'stopped';
export const SUB_ORDER: readonly SubState[] = ['approve', 'work', 'fail', 'done', 'stopped'];

export interface Subagent {
  id: string;
  /** The task, as the engine or the caller named it. No model writes it. */
  title: string;
  state: SubState;
  engine: string;
  model: string | null;
  native: boolean;
  /** What it does now, or what it found. */
  now: string;
  startedAt: string;
  endedAt: string | null;
}

/** The thin kinds of create_session. A `full` child is a session of a project, not a helper. */
export const HELPER_KINDS: ReadonlySet<string> = new Set(['mutating', 'readonly']);
export const MAX_NATIVE = 50;
const TITLE_MAX = 120;
const NOW_MAX = 160;

interface RecordLike {
  id: string;
  title?: string;
  archived?: boolean;
  engine?: string;
  createdAt?: string;
  updatedAt?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  claude?: { state?: string; model?: string; modelChoice?: string | null } | null;
  progress?: unknown;
  brief?: { now?: string } | null;
  subagents?: Subagent[];
}

export const oneLine = (v: unknown, max: number): string => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
export const helperTitle = (v: unknown): string => oneLine(v, TITLE_MAX);
export const helperNow = (v: unknown): string => oneLine(v, NOW_MAX);

/**
 * The session a host-run helper belongs to, or null. A helper whose session is gone shows in the list as a session again,
 * so that nothing becomes unreachable.
 */
export function masterOf(s: RecordLike, exists: (id: string) => boolean): string | null {
  const md = s.metadata || {};
  const master = md.master;
  if (typeof master !== 'string' || !master || master === s.id || !HELPER_KINDS.has(String(md.kind))) return null;
  return exists(master) ? master : null;
}

const NEEDS: ReadonlySet<StateName> = new Set(['screen', 'ask', 'approve']);

/** Where a host-run helper stands, from its own record and state. */
export function hostRunState(c: RecordLike, st: SessionState): SubState {
  const reported = String((c.metadata?.result as { state?: string } | undefined)?.state || '');
  if (!c.archived && NEEDS.has(st.state) && st.reason !== 'merge-pending') return 'approve';
  if (!c.archived && (st.state === 'work' || st.state === 'wait')) return 'work';
  if (reported === 'done') return 'done';
  if (reported === 'error' || reported === 'blocked' || (!c.archived && st.state === 'fail')) return 'fail';
  if (c.archived || c.claude?.state === 'dead') return 'stopped';
  return 'done';
}

function activeStep(progress: unknown): string {
  const steps = (progress as { steps?: { state?: string; label?: unknown }[] } | null)?.steps;
  const step = Array.isArray(steps) ? steps.find((x) => x?.state === 'active')?.label : null;
  return typeof step === 'string' ? step : '';
}

export function fromHostRun(c: RecordLike, st: SessionState): Subagent {
  const result = (c.metadata?.result || {}) as { note?: string; reportedAt?: string };
  const state = hostRunState(c, st);
  const done = state === 'done' || state === 'fail' || state === 'stopped';
  const status = c.status && c.status !== 'In Progress' ? c.status : '';
  return {
    id: c.id,
    title: helperTitle(c.title || c.id),
    state,
    engine: c.engine || 'claude',
    model: c.claude?.model || c.claude?.modelChoice || null,
    native: false,
    now: helperNow(activeStep(c.progress) || c.brief?.now || result.note || status),
    startedAt: c.createdAt || '',
    endedAt: done ? result.reportedAt || c.updatedAt || null : null,
  };
}

/** Sorted the way the owner reads them: what needs them first, then what works, then what ended, newest first in each. */
export function sortHelpers(list: Subagent[]): Subagent[] {
  return [...list].sort((a, b) => SUB_ORDER.indexOf(a.state) - SUB_ORDER.indexOf(b.state) || b.startedAt.localeCompare(a.startedAt));
}

/** A native helper that asks for a permission now shows that it does. */
export function withAsking(list: Subagent[], asking: string | null): Subagent[] {
  return asking ? list.map((x) => (x.id === asking && x.state === 'work' ? { ...x, state: 'approve' as const } : x)) : list;
}

/** Add or change one native helper. The oldest ended ones go first when there are too many. */
export function upsertNative(list: Subagent[], id: string, patch: Partial<Subagent>, base?: Omit<Subagent, 'id'>): Subagent[] {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0 && !base) return list;
  const next = i < 0 ? [...list, { id, ...base!, ...patch }] : list.map((x, k) => (k === i ? { ...x, ...patch } : x));
  if (next.length <= MAX_NATIVE) return next;
  const drop = next.findIndex((x) => x.state !== 'work' && x.state !== 'approve');
  return drop < 0 ? next.slice(-MAX_NATIVE) : next.filter((_, k) => k !== drop);
}

/** The helpers that still run when their session stops: they are stopped with it. */
export function stopAll(list: Subagent[], at: string): Subagent[] {
  return list.some((x) => x.state === 'work' || x.state === 'approve')
    ? list.map((x) => (x.state === 'work' || x.state === 'approve' ? { ...x, state: 'stopped' as const, endedAt: at } : x))
    : list;
}

/** From the fewest rights to the most (claude's --permission-mode; the other engines map these to their own). */
const MODE_RANK = ['plan', 'default', 'acceptEdits', 'bypassPermissions'];
/** A helper never gets more than its session (decision 23): the lower of what it asks for and what the session has. */
export function capPermission(asked: string | null | undefined, sessionMode: string | null | undefined): string {
  const rank = (m: string | null | undefined) => (m && MODE_RANK.includes(m) ? MODE_RANK.indexOf(m) : 1);
  return MODE_RANK[Math.min(rank(asked || 'bypassPermissions'), rank(sessionMode))];
}
