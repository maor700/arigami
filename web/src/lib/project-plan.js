// What a project's manager wrote in its plan, joined with the sessions that do the work, as the groups of the project view.
// Pure: GET /sessions/:id/orchestration and the live sessions in, rows out.
import { mergesHere, needsOwner, sessionTitle, stateOf } from '../components/session-state/index.js';

const ENDED = new Set(['done', 'cancelled']);
const STUCK = new Set(['blocked', 'error']);
const STARTED = new Set(['running', 'in_progress', 'awaiting_review']);

/** 'fix-cart_total' → 'Fix cart total': an id as readable as an id gets, for a plan without titles. */
const fromId = (id) => { const s = String(id || '').replace(/[-_]+/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };

/** The owner approved it or is asked to, so the work is not in yet. The host and the reviewers clear this, never the plan. */
const waitsForMerge = (child, session) => {
  if (!child || child.archived || child.merged) return false;
  if (session?.statuses?.some((s) => s.pr?.stage === 'merged')) return false;
  if (session && mergesHere(session)) return true;
  if (!child.branch && !session?.statuses?.some((s) => s.pr)) return false;
  return child.review?.state === 'approved' || child.review?.state === 'changes-requested' || (!!session && needsOwner(session));
};

function groupOf({ node, child, session }) {
  const live = session && !session.archived ? session : null;
  const merged = child?.merged && !(live && (stateOf(live) === 'work' || needsOwner(live)));
  if (!node && child?.unmerged && !merged && stateOf(live) !== 'work') return 'need';
  const state = node?.state ?? (merged || child?.result?.state === 'done' || child?.archived || stateOf(live) === 'finished' ? 'done' : 'running');
  if (ENDED.has(state) && !waitsForMerge(child, live)) return 'finished';
  if (live && needsOwner(live)) return 'need';
  if (STUCK.has(state) && stateOf(live) !== 'work') return 'need';
  if (child ? true : STARTED.has(state)) return 'work';
  return 'next';
}

/**
 * Rows: {id, title, group, node, child, session, after}. `after`: the titles of the tasks it still waits for.
 * A session the plan does not know gets a row too, so nothing that runs is hidden.
 */
export function projectRows({ plan, children = [] }, sessions = []) {
  const nodes = Array.isArray(plan?.nodes) ? plan.nodes.filter((n) => n && n.id) : [];
  const byId = new Map(children.map((c) => [c.id, c]));
  const bySubtask = new Map(children.filter((c) => c.subtask).map((c) => [c.subtask, c]));
  const live = new Map(sessions.map((s) => [s.id, s]));
  const claimed = new Set();
  const row = (node, child) => {
    const session = child ? live.get(child.id) || null : null;
    const name = node?.title || (session && sessionTitle(session)) || child?.title || fromId(node?.id);
    return { id: node?.id || child.id, title: String(name), node, child, session, group: groupOf({ node, child, session }) };
  };
  const rows = nodes.map((n) => {
    const child = byId.get(n.worker || n.session || n.sessionId) || bySubtask.get(n.id) || null;
    if (child) claimed.add(child.id);
    return row(n, child);
  });
  for (const c of children) if (!claimed.has(c.id)) rows.push(row(null, c));
  const at = new Map(rows.map((r) => [r.id, r]));
  return rows.map((r) => ({ ...r, after: (r.node?.deps || []).map((d) => at.get(d)).filter((d) => d && d.group !== 'finished').map((d) => d.title) }));
}

/** A cancelled task is not work that is left, and not work that was done. */
export function progressOf(rows) {
  const counted = rows.filter((r) => r.node?.state !== 'cancelled');
  return { done: counted.filter((r) => r.group === 'finished').length, total: counted.length };
}

/** Everything the project published, the newest first. */
export function outputsOf({ outputs = [], children = [] }) {
  return [...outputs.map((o) => ({ ...o, from: null })), ...children.flatMap((c) => (c.outputs || []).map((o) => ({ ...o, from: c.id })))]
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

/** The first line of what a task gave back. */
export function resultLine({ node, child }) {
  const r = child?.result;
  return String(r?.note || r?.summary || node?.note || '').split('\n').find((l) => l.trim())?.replace(/^[#>*\s-]+/, '').trim() || '';
}
