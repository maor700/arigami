// Which sections of the list are open on THIS device. The host says how a section stands when the cockpit opens (openBy);
// what the owner opened or closed since is kept here, and 'last' reads it again the next time.
import { useSyncExternalStore } from 'react';

const KEY = 'arigami-sections-open';
const read = () => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};
let saved = read(); // from the last visit
let now = {}; // since the page loaded
const subs = new Set();

export function setSectionOpen(id, open) {
  now = { ...now, [id]: open };
  saved = { ...saved, [id]: open };
  try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* storage may be unavailable */ }
  subs.forEach((f) => f());
}

/** `first`: how a section with openBy 'last' stands on a device that never touched it. */
export function isSectionOpen(section, first = true) {
  if (section.id in now) return now[section.id];
  if (section.openBy === 'last') return saved[section.id] ?? first;
  return section.openBy !== 'closed';
}

/** Redraws when a section opens or closes. */
export const useSectionOpen = () => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => now, () => now);
