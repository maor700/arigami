// GET /__api/search: the session list's search. `sessions` are matches in the details, `chats` in what was said.
import type { Principal } from './auth.js';
import { searchChats, type ChatResults } from './chat-index.js';
import type { Session } from './state.js';

/**
 * Whoever may read every session may search them: a signed-in person and the host's own sessions. An API token is left out
 * on purpose, although it can read a session by its id: searching all conversations at once is the owner's, not a script's.
 * A restricted session is refused before this, by the gate (session-profile.ts scopeRefusal).
 */
export const maySearch = (p: Principal | null): boolean => !!p && !(p.kind === 'user' && p.via === 'api-token');

/** The texts the owner knows a session by. The list filters by the same ones as the owner types (web rail/layout.js `matches`). */
export function matchesDetails(s: Session, query: string): boolean {
  const md = s.metadata || {};
  const brief = (s as { brief?: { now?: string; tldr?: string; goal?: string } }).brief;
  const pr = md.prNumber ? `#${md.prNumber}` : '';
  return [s.id, s.title, s.status, md.ticket, md.branch, md.worktree, pr, brief?.now, brief?.tldr, brief?.goal]
    .filter(Boolean).join(' ').toLowerCase().includes(query.toLowerCase());
}

export function search(query: string, chats: boolean, all: Session[]): { sessions: string[]; chats?: ChatResults } {
  const q = query.trim();
  const seen = new Set(all.map((s) => s.id));
  return {
    sessions: q ? all.filter((s) => matchesDetails(s, q)).map((s) => s.id) : [],
    ...(chats ? { chats: searchChats(q, (id) => seen.has(id)) } : {}),
  };
}
