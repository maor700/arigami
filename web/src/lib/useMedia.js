import { useEffect, useState } from 'react';

// The screen has room for the desktop layout: 768px, and no phone on its side. The `md:` variant of index.css is the same query.
// device-*, not the height of the window: an open keyboard makes the window low on a tablet too, and must not change the layout.
export const WIDE = '(min-width: 768px) and (pointer: fine), (min-width: 768px) and (min-device-width: 501px) and (min-device-height: 501px)';
export const isWide = () => typeof window === 'undefined' || !window.matchMedia || window.matchMedia(WIDE).matches;

// Drives the desktop side-rail vs the mobile slide-in drawer.
export function useIsDesktop() {
  const q = WIDE;
  const [desktop, setDesktop] = useState(isWide);
  useEffect(() => {
    if (!window.matchMedia) return;
    const mql = window.matchMedia(q);
    const on = () => setDesktop(mql.matches);
    on(); // sync now — a flip between first render and this subscription would otherwise stick forever
    mql.addEventListener('change', on);
    return () => mql.removeEventListener('change', on);
  }, []);
  return desktop;
}

/** The main pointer is a finger, so the keyboard is most likely the one on the screen. */
export const isTouch = () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
