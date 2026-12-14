// Whether the row editor (RowLayoutDialog.jsx) is open. The header of the list and the settings both open it, and on a
// phone the list is not there while the settings are.
import { useSyncExternalStore } from 'react';

let open = false;
const subs = new Set();
const set = (v) => { open = v; subs.forEach((f) => f()); };
export const openRowLook = () => set(true);
export const closeRowLook = () => set(false);
export const useRowLookOpen = () => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => open, () => open);
