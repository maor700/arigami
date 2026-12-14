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

// Canonical flat-mode layout: one root axis holding folders + free sessions
// (both sort by sortOrder), plus per-folder child lists. Built from ALL
// active sessions (not the search-filtered view) so drops/menu moves always
// operate on the full model.
export function railLayout(workSessions, folders) {
  const bySort = (a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9);
  const allActive = workSessions.filter((s) => !s.archived);
  const folderById = new Map((folders || []).map((f) => [f.id, f]));
  const sessionById = new Map(allActive.map((s) => [s.id, s]));
  const folderKids = new Map();
  const freeActive = [];
  for (const s of allActive) {
    const fid = s.folderId && folderById.has(s.folderId) ? s.folderId : null;
    if (fid) {
      if (!folderKids.has(fid)) folderKids.set(fid, []);
      folderKids.get(fid).push(s);
    } else freeActive.push(s);
  }
  for (const list of folderKids.values()) list.sort(bySort);
  const rootEntries = [
    ...(folders || []).map((f) => ({
      type: 'folder',
      id: f.id,
      folder: f,
      ord: f.sortOrder ?? 1e9,
    })),
    ...freeActive
      .sort(bySort)
      .map((s) => ({ type: 'session', id: s.id, session: s, ord: s.sortOrder ?? 1e9 })),
  ].sort((a, b) => a.ord - b.ord);
  return { allActive, folderById, sessionById, folderKids, rootEntries };
}

// RAIL1 §4/§5 — "out of context, say the parent". A session reads as a
// child inside its own folder's card (indented on the hairline); everywhere else
// (search, grouped-by-status, or a PM child sitting free at root) nothing
// says whose it is. Prefer the folder (the visible group), then fall back to
// metadata.master (the PM/controller that spawned it, for children with no
// folder at all) — a session can't be foldered AND unfoldered, so these
// never conflict.
export function parentInfo(s, { folderById, sessionById }) {
  if (s.folderId && folderById.has(s.folderId)) {
    const f = folderById.get(s.folderId);
    const ctl = f.controllerSessionId ? sessionById.get(f.controllerSessionId) : null;
    return { label: f.name, color: ctl?.color || '#9a9a9a', targetId: f.controllerSessionId || null };
  }
  if (s.metadata?.master) {
    const m = sessionById.get(String(s.metadata.master));
    if (m && m.id !== s.id) {
      return { label: m.metadata?.ticket || m.title || m.id, color: m.color, targetId: m.id };
    }
  }
  return null;
}

// RES1 §4: index waiting items to the row they belong to — the agent's row
// when the blocked session was born from one (metadata.agent, carried as
// `w.agent`), otherwise the session's own row.
export function indexWaiting(waiting) {
  const waitingBySession = new Map();
  const waitingByAgent = new Map();
  for (const w of waiting || []) {
    if (w.agent) {
      const l = waitingByAgent.get(w.agent) || [];
      l.push(w);
      waitingByAgent.set(w.agent, l);
    } else {
      const l = waitingBySession.get(w.sessionId) || [];
      l.push(w);
      waitingBySession.set(w.sessionId, l);
    }
  }
  return { waitingBySession, waitingByAgent };
}
