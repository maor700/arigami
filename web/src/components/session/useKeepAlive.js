import { useRef } from 'react';

// The tab bodies of a session. Hidden: render them ONCE with visible=false (so their
// listeners and fetches stand down), then hand React the same element every render — an
// identical element skips reconciliation, so a hidden session costs nothing
// while the visible one streams. A tab the agent opens meanwhile mounts on return.
export function useKeepAlive(visible, render) {
  const frozenRef = useRef(null);
  if (!visible && frozenRef.current) return frozenRef.current;
  const bodies = render();
  frozenRef.current = visible ? null : bodies;
  return bodies;
}
