import { needsAttention } from '../../lib/store.js';
import { needsOwner, sessionTitle } from '../session-state/look.js';

const STATUS_ORDER = ['Booting', 'In Progress', 'In Review', 'Blocked', 'Completed'];

function statusSort(a, b) {
  const ia = STATUS_ORDER.indexOf(a);
  const ib = STATUS_ORDER.indexOf(b);
  if (ia === -1 && ib === -1) return a.localeCompare(b);
  if (ia === -1) return 1;
  if (ib === -1) return -1;
  return ia - ib;
}

// The host searches the same texts, and the rest of the summary (server/search.ts matchesDetails).
export function matches(s, q) {
  q = q.trim();
  if (!q) return true;
  const hay = [
    s.id,
    s.title,
    s.status,
    s.metadata?.ticket,
    s.metadata?.branch,
    s.metadata?.worktree,
    s.metadata?.prNumber && `#${s.metadata.prNumber}`,
    s.brief?.now,
    s.brief?.tldr,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q.toLowerCase());
}

// The sessions of each status, the known statuses first in their own order.
export function statusSections(sessions, noStatus) {
  const byStatus = new Map();
  for (const s of sessions) {
    const key = s.status || noStatus;
    if (!byStatus.has(key)) byStatus.set(key, []);
    byStatus.get(key).push(s);
  }
  return [...byStatus.entries()].sort((a, b) => statusSort(a[0], b[0])).map(([label, items]) => ({ label, items }));
}

// What the host sends on its first start, for a list that is drawn before the host answered.
const FIRST_SECTIONS = [{ id: 'first', name: '', openBy: 'last' }, { id: 'team', name: '', openBy: 'open', system: 'team' }, { id: 'archive', name: '', openBy: 'closed', system: 'archive' }, { id: 'queue', name: '', openBy: 'last', system: 'queue' }];

const bySort = (a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9);

/** The home chat of an agent is a tab of the agent's page, not a row of the list. */
export const isListed = (s) => !s.metadata?.agentHome;

/**
 * The whole list: the sections in their order, each of the owner's with its items (`{type, id, folder|session}`), and the
 * members of each folder. Built from ALL active sessions, not from a filtered view, so a move always works on the full
 * model. A section id that is not known any more means the first section (server/sections.ts says the same).
 */
export function railLayout(workSessions, folders, sections) {
  const allActive = workSessions.filter((s) => !s.archived);
  const folderById = new Map((folders || []).map((f) => [f.id, f]));
  const sessionById = new Map(allActive.map((s) => [s.id, s]));
  const allSections = sections?.length ? sections : FIRST_SECTIONS;
  const own = allSections.filter((s) => !s.system);
  const items = new Map(own.map((s) => [s.id, []]));
  const sectionOf = (x) => (items.has(x.sectionId) ? x.sectionId : own[0].id);
  const folderKids = new Map();
  for (const s of allActive) {
    if (s.folderId && folderById.has(s.folderId)) {
      if (!folderKids.has(s.folderId)) folderKids.set(s.folderId, []);
      folderKids.get(s.folderId).push(s);
    } else items.get(sectionOf(s)).push({ type: 'session', id: s.id, session: s, sortOrder: s.sortOrder });
  }
  for (const f of folders || []) items.get(sectionOf(f)).push({ type: 'folder', id: f.id, folder: f, sortOrder: f.sortOrder });
  for (const list of folderKids.values()) list.sort(bySort);
  for (const list of items.values()) list.sort((a, b) => bySort(a, b) || (a.type === b.type ? 0 : a.type === 'folder' ? -1 : 1));
  return { allActive, folderById, sessionById, folderKids, sections: allSections, ownSections: own, items, sectionOf };
}

/** Where a session stands in the list: its folder, if any, and its section. */
export function placeOf(session, layout) {
  const folder = (session?.folderId && layout.folderById.get(session.folderId)) || null;
  return { folder, sectionId: layout.sectionOf(folder || session) };
}

/** The members of a folder that have a row of their own: the header of a project is its manager. */
export const rowsOf = (folder, layout) => (layout.folderKids.get(folder.id) || []).filter((s) => s.id !== folder.controllerSessionId);

/** Every session from the top of the list down, also inside what is closed. A project's manager comes before its sessions. */
export function inOrder(layout) {
  return layout.ownSections.flatMap((x) => layout.items.get(x.id).flatMap((e) => {
    if (e.type === 'session') return [e.session];
    const boss = layout.sessionById.get(e.folder.controllerSessionId);
    return [...(boss && boss.folderId === e.id ? [boss] : []), ...rowsOf(e.folder, layout)];
  }));
}

/** The host says so in the state. An open sign-in card waits too, until this browser fills it by itself. */
export const waitsForOwner = (s) => needsOwner(s) || needsAttention(s);

/** The next session that waits for the owner after the open one, from the top again at the end. Null when no other one waits. */
export function nextWaiting({ sessions, folders, sections }, selectedId) {
  const list = inOrder(railLayout(sessions.filter(isListed), folders, sections));
  const from = list.findIndex((s) => s.id === selectedId);
  for (let i = 1; i <= list.length; i++) {
    const s = list[(from + i + list.length) % list.length];
    if (s.id !== selectedId && waitsForOwner(s)) return s;
  }
  return null;
}

// "Out of context, say the parent": a row outside its folder (search, grouped by status, or a child of a manager that is
// in no folder) says whose it is. The folder first, then the manager that started it.
export function parentInfo(s, { folderById, sessionById }) {
  if (s.folderId && folderById.has(s.folderId)) {
    const f = folderById.get(s.folderId);
    return { name: f.name, owner: sessionById.get(f.controllerSessionId) || null, self: f.controllerSessionId === s.id };
  }
  const m = s.metadata?.master ? sessionById.get(String(s.metadata.master)) : null;
  return m && m.id !== s.id ? { name: sessionTitle(m), owner: m } : null;
}

const base = (p) => String(p || '').replace(/[/\\]+$/, '').split(/[/\\]/).pop() || '';
/**
 * The name of the repository a session works on, or '' when its folder says nothing: the host's default folder, a home
 * folder, or the folder the host made for this session alone. A worktree of the host is `<repo>-wt-<task>` (server/git.ts).
 */
export function repoOf(session, config) {
  const m = session.metadata || {};
  const dir = m.repo || m.worktree || session.cwd;
  if (!dir || [config?.defaultCwd, config?.reposDir, '~'].includes(dir) || /^(\/home|\/Users|[A-Z]:\\Users)[/\\][^/\\]+$/i.test(dir)) return '';
  const name = base(dir).replace(/-wt-.*$/, '');
  return !name || name === session.id || /^sess_/.test(name) ? '' : name;
}

// RES1 §4: index waiting items to the agent they belong to: the blocked session was born from one (metadata.agent, carried
// as `w.agent`). Every other one shows as the state of its session.
export function indexWaitingByAgent(waiting) {
  const out = new Map();
  for (const w of waiting || []) if (w.agent) out.set(w.agent, [...(out.get(w.agent) || []), w]);
  return out;
}
