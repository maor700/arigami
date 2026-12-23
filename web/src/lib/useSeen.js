import { useEffect } from 'react';
import { isUnread, stateOf } from '../components/session-state/look.js';
import { api } from './api.js';

/** A new answer is read when the owner sees the session: it is on the screen, and the page is visible and has the focus. Null: none is. */
export function useSeen(session) {
  const unread = stateOf(session) === 'done' || isUnread(session);
  useEffect(() => {
    if (!unread) return undefined;
    const see = () => {
      if (!document.hidden && document.hasFocus?.() !== false) api.post(`/sessions/${session.id}/seen`).catch(() => {});
    };
    see();
    window.addEventListener('focus', see);
    return () => window.removeEventListener('focus', see);
  }, [unread, session?.id, session?.sessionState?.since]);
}
