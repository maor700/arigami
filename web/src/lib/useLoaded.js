import { useEffect, useState } from 'react';
import { api } from './api.js';

// What was loaded last, so a panel that opens again paints at once. Bounded: the oldest goes first.
const cache = new Map();
const KEPT = 40;

/**
 * A part of a session that its list entry leaves out. `stamp` says which version the list talks about: a new one loads the part
 * again, and the last one stays on the screen meanwhile. No stamp, nothing to load.
 */
export function useLoaded(path, stamp) {
  const [, redraw] = useState(0);
  const hit = cache.get(path);
  useEffect(() => {
    if (!stamp || cache.get(path)?.stamp === stamp) return;
    let stop = false;
    api.get(path).then((data) => {
      cache.delete(path);
      cache.set(path, { stamp, data });
      if (cache.size > KEPT) cache.delete(cache.keys().next().value);
      if (!stop) redraw((n) => n + 1);
    }).catch(() => {}); // the next stamp, or the next opening, tries again
    return () => { stop = true; };
  }, [path, stamp]);
  return stamp ? hit?.data : undefined;
}
