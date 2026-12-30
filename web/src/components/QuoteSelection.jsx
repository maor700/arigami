// Mark text in the chat and a small button offers to quote it. The quote goes into the message being written (Composer).
import { useEffect, useRef, useState } from 'react';
import { TextQuoteIcon } from 'lucide-react';
import { quotable } from '../lib/chatMarks.js';
import { useT } from '../lib/i18n.js';
import { isTouch } from '../lib/useMedia.js';
import { Button } from './ui/index.js';

const SETTLE_MS = 150;
const ROOM = 44; // the height that the button needs over the text

/** The marked text of the chat and where it is. Null when nothing in the chat is marked. */
function marked(root) {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return null;
  const text = quotable(sel.toString());
  if (!text) return null;
  const rects = [...sel.getRangeAt(0).getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  const box = root.getBoundingClientRect();
  const seen = rects.filter((r) => r.bottom > box.top && r.top < box.bottom);
  if (!seen.length) return { text, at: null };
  const [top, bottom] = [seen[0], seen[seen.length - 1]];
  // The phone shows its own copy menu over the marked text, so there the button goes under it.
  const above = !isTouch() && top.top - box.top > ROOM;
  const line = above ? top : bottom;
  const x = (line.left + line.right) / 2 - box.left;
  const y = above ? top.top - box.top - 36 : bottom.bottom - box.top + (isTouch() ? 28 : 8);
  return { text, at: { x: Math.min(box.width - 80, Math.max(80, x)), y: Math.min(box.height - ROOM, Math.max(4, y)) } };
}

export default function QuoteSelection({ scrollRef }) {
  const t = useT();
  const [hit, setHit] = useState(null);
  const down = useRef(false);
  const pressed = useRef(0); // when a finger went down on the button: Safari clears the marked text then, before the click comes
  useEffect(() => {
    let timer = 0;
    const held = () => Date.now() - pressed.current < 700;
    const read = () => { if (!down.current && !held() && scrollRef.current) setHit(marked(scrollRef.current)); };
    const soon = (ms = SETTLE_MS) => { clearTimeout(timer); timer = setTimeout(read, ms); };
    const onSelect = () => { if (held()) return; if (window.getSelection()?.isCollapsed) { clearTimeout(timer); setHit(null); } else soon(); };
    const onDown = (e) => { if (e.pointerType === 'mouse' && !e.target.closest?.('[data-quote-selection]')) down.current = true; };
    const onUp = () => { down.current = false; soon(0); };
    const onScroll = () => { if (!window.getSelection()?.isCollapsed) { setHit((h) => h && { ...h, at: null }); soon(); } };
    const root = scrollRef.current;
    document.addEventListener('selectionchange', onSelect);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
    root?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelect);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      root?.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);
  if (!hit?.at) return null;
  const quote = () => {
    window.dispatchEvent(new CustomEvent('host:quote-text', { detail: { text: hit.text } }));
    window.getSelection()?.removeAllRanges();
    pressed.current = 0;
    setHit(null);
  };
  return (
    <Button
      variant="default"
      size="sm"
      data-quote-selection
      onPointerDown={() => { pressed.current = Date.now(); }} // not prevented here: WebKit then sends no click after a touch
      onMouseDown={(e) => e.preventDefault()} // a press must not clear the marked text
      onClick={quote}
      className="absolute z-20 -translate-x-1/2 shadow-pop"
      style={{ left: hit.at.x, top: hit.at.y }}
    >
      <TextQuoteIcon /> {t('chat.quoteSelection')}
    </Button>
  );
}
