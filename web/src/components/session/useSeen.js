import { useEffect, useRef } from 'react';
import { api } from '../../lib/api.js';

/**
 * Tells the host that the owner saw how the last turn ended: when they open the session, and when a turn ends in front of them.
 * Only a turn they did not see yet is told: that is all `seenAt` changes (server/session-state.ts), and the list stays quiet.
 */
export function useSeen({ id, archived, finishedAt, seenAt }, visible) {
  const told = useRef(null);
  const unseen = !!finishedAt && !(seenAt && seenAt >= finishedAt);
  useEffect(() => {
    if (!visible || archived || !unseen || told.current === `${id}:${finishedAt}`) return;
    const tell = () => {
      if (document.visibilityState === 'hidden') return;
      told.current = `${id}:${finishedAt}`;
      document.removeEventListener('visibilitychange', tell);
      api.post(`/sessions/${id}/seen`).catch(() => { told.current = null; });
    };
    document.addEventListener('visibilitychange', tell);
    tell();
    return () => document.removeEventListener('visibilitychange', tell);
  }, [id, visible, archived, unseen, finishedAt]);
}
