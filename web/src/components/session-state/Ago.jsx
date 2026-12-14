import { useSyncExternalStore } from 'react';
import { relTime } from '../../lib/time.js';

// One clock for every relative time on the screen, so that a row redraws when its text changes and not with the list.
const subs = new Set();
let timer = null;
const subscribe = (fn) => {
  subs.add(fn);
  timer ??= setInterval(() => subs.forEach((f) => f()), 30_000);
  return () => {
    subs.delete(fn);
    if (!subs.size) { clearInterval(timer); timer = null; }
  };
};

export default function Ago({ at, className = '' }) {
  const text = useSyncExternalStore(subscribe, () => relTime(at), () => relTime(at));
  return text ? <span className={className}>{text}</span> : null;
}
