import { useEffect } from 'react';
import { api } from './api.js';

/** "Done" goes when the owner sees the session: it is on the screen, and the page is visible and has the focus. Null: none is. */
export function useSeen(session) {
  const done = session?.sessionState?.state === 'done';
  useEffect(() => {
    if (!done) return undefined;
    const see = () => {
      if (!document.hidden && document.hasFocus?.() !== false) api.post(`/sessions/${session.id}/seen`).catch(() => {});
    };
    see();
    window.addEventListener('focus', see);
    return () => window.removeEventListener('focus', see);
  }, [done, session?.id, session?.sessionState?.since]);
}
