// OPENUI phase 3 — when a card's global key handler must stand down: a
// screenshot lightbox is open (Escape closes it, nothing else), the human is
// typing, or focus sits inside ANOTHER card (Enter must activate what is
// focused, never approve something else).
import { useEffect, useState } from 'react';
import { isTouch } from '../lib/useMedia.js';
import { isVncInputTarget } from '../lib/useScreenConnection.js';

// How long a skipped question / denied permission waits before it reaches the
// agent — the card's "Undo" window.
export const UNDO_MS = 5000;

export const CARD_SELECTOR = '[data-question-card],[data-permission-card],[data-screen-request]';

const isTextField = (el) => el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && el.type !== 'button') || isVncInputTarget(el);

/** The human may be typing there: a card that arrives must not take the focus. */
export function holdsTyping(el = document.activeElement) {
  return !!el && (isTextField(el) || el.tagName === 'SELECT' || el.tagName === 'IFRAME' || !!el.isContentEditable);
}

/** The focus is in this session's composer and the composer is empty: Enter and Esc have no meaning there, so the waiting card gets them. */
export function inIdleComposer(sessionId) {
  return !!sessionId && !isTouch() && document.activeElement?.getAttribute?.('data-composer-idle') === sessionId;
}
/** Whether a person can see `el` now: it is in the visible part of the chat and no panel covers it. */
export function onScreen(el) {
  if (!el) return false;
  if (!document.elementFromPoint) return true;
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!hit && el.contains(hit);
}
export const isPlainKey = (e) => !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing;

/** Which keys work on a live card now: 'card' (all), 'composer' (Enter and Esc) or 'none'. */
export function useKeyReach(cardRef, sessionId, live) {
  const [reach, setReach] = useState('card');
  useEffect(() => {
    if (!live) return undefined;
    const read = () => setReach(cardRef.current?.contains(document.activeElement) ? 'card' : inIdleComposer(sessionId) ? 'composer' : 'none');
    const later = () => setTimeout(read, 0);
    read();
    const types = ['focusin', 'focusout', 'input', 'keyup']; // keyup: a sent message empties the composer without an input event
    for (const type of types) document.addEventListener(type, later);
    return () => { for (const type of types) document.removeEventListener(type, later); };
  }, [live, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  return reach;
}

export function keysBlocked(e, cardEl) {
  if (e.metaKey || e.ctrlKey || e.altKey) return true;
  if (typeof document === 'undefined') return true;
  if (document.querySelector('[data-lightbox]')) return true;
  const el = document.activeElement;
  if (!el) return false;
  if (isTextField(el)) return true;
  const owner = el.closest ? el.closest(CARD_SELECTOR) : null;
  return !!(owner && cardEl && owner !== cardEl);
}
