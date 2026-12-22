// When a session that waits for the owner is news. The host's state says who waits (session-state/look.js needsOwner); this
// remembers what was already told, so the same request never rings twice.

/**
 * `waits(session)`: it needs the owner now. The bell's `ring(sessions)` gives the sessions that started to wait, or wait for
 * something else, since the last call. What waits when the cockpit opens was there before it, so the first list only counts as told.
 */
export function createBell(waits) {
  const told = new Map(); // session id → {key, since, on}
  let opened = false;
  return function ring(sessions) {
    if (!sessions.length) return [];
    const news = [];
    for (const s of sessions) {
      const was = told.get(s.id);
      if (!waits(s)) { if (was) was.on = false; continue; }
      const { state, reason, since = '' } = s.sessionState;
      const key = `${state}:${reason}`;
      // The time decides, because a state can come back: a merge that is left is hidden while the session works, and returns as it was.
      // The same state without a break is never news, also when the host moves its time.
      const isNews = !(was?.on && was.key === key) && (!was || since > was.since);
      told.set(s.id, { key, since: was && was.since > since ? was.since : since, on: true });
      if (isNews && opened) news.push(s);
    }
    opened = true;
    return news;
  };
}
