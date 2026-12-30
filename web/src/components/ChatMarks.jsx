// Marks at the edge of the chat, one for each message of the owner: point at one to read it, click to go there. A finger
// cannot hit a mark, so on a touch screen the same list opens from a button.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ListIcon } from 'lucide-react';
import { api } from '../lib/api.js';
import { chatHasMore, jumpToMessage } from '../lib/store.js';
import { itemAt, markCount, markOf, promptItems } from '../lib/chatMarks.js';
import { agoTime } from '../lib/time.js';
import { useT } from '../lib/i18n.js';
import { Button, Sheet, SheetContent, SheetHeader, SheetTitle } from './ui/index.js';

const MIN_ITEMS = 3; // fewer are on the screen anyway
const STEP = 12; // the space between two marks when there is room
const MAX_PART = 0.7; // of the height of the chat

/** The last message of the owner that is above the middle of the chat: the one being read. */
function readingSeq(root, items) {
  const box = root.getBoundingClientRect();
  const line = box.top + box.height / 2;
  let seq = null;
  let next = null;
  for (const el of root.querySelectorAll('[data-user-msg]')) {
    const n = Number(el.dataset.userMsg);
    if (!n) continue;
    if (el.getBoundingClientRect().top > line) { next = n; break; }
    seq = n;
  }
  if (seq != null) return seq;
  const at = next == null ? -1 : items.findIndex((p) => p.seq >= next);
  return items[Math.max(0, at < 0 ? items.length - 1 : at - 1)]?.seq ?? null;
}

export default function ChatMarks({ sessionId, events, scrollRef, away }) {
  const t = useT();
  const [older, setOlder] = useState(null);
  const more = chatHasMore(sessionId);
  const first = events[0]?.seq || 0;
  useEffect(() => {
    if (!more) return undefined;
    let on = true;
    api.get(`/sessions/${sessionId}/prompts`).then((r) => { if (on && Array.isArray(r?.prompts)) setOlder(r.prompts); }).catch(() => {}); // an older host: the marks cover what is loaded
    return () => { on = false; };
  }, [sessionId, more, first]);
  const items = useMemo(() => promptItems(more ? older : null, events), [older, more, events]);

  const [pane, setPane] = useState({ height: 0, rtl: false });
  const [reading, setReading] = useState(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const enough = items.length >= MIN_ITEMS;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !enough) return undefined;
    let frame = 0;
    const read = () => {
      frame = 0;
      setReading(readingSeq(el, itemsRef.current));
      // The scroll bar is at the end side of the chat's own direction, which follows the text. The marks take the other side.
      const next = { height: el.clientHeight, rtl: getComputedStyle(el).direction === 'rtl' };
      setPane((was) => (was.height === next.height && was.rtl === next.rtl ? was : next));
    };
    const soon = () => { frame ||= requestAnimationFrame(read); };
    soon();
    el.addEventListener('scroll', soon, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
    ro?.observe(el);
    return () => { cancelAnimationFrame(frame); el.removeEventListener('scroll', soon); ro?.disconnect(); };
  }, [enough, items.length, scrollRef]);

  const [active, setActive] = useState(null); // the message under the pointer or chosen with the keys
  const [list, setList] = useState(false);
  if (!enough) return null;

  const current = Math.max(0, items.findIndex((p) => p.seq === reading));
  const go = (i) => { setList(false); setActive(null); jumpToMessage(sessionId, items[i].seq); };
  const height = Math.min(items.length * STEP, Math.max(40, pane.height * MAX_PART));
  const marks = markCount(items.length, height);
  const shown = active == null ? null : items[Math.min(active, items.length - 1)];
  const at = (e) => { const r = e.currentTarget.getBoundingClientRect(); return itemAt((e.clientY - r.top) / r.height, items.length); };
  const onKeyDown = (e) => {
    const from = active ?? current;
    const to = { ArrowUp: from - 1, ArrowDown: from + 1, Home: 0, End: items.length - 1 }[e.key];
    if (to != null) setActive(Math.min(items.length - 1, Math.max(0, to)));
    else if (e.key === 'Enter' || e.key === ' ') go(from);
    else if (e.key === 'Escape' && active != null) setActive(null);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const side = pane.rtl ? 'right' : 'left';

  return (
    <>
      <div
        data-chat-marks
        role="slider"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('chat.marks')}
        aria-description={t('chat.marksHint')}
        aria-valuemin={1}
        aria-valuemax={items.length}
        aria-valuenow={(active ?? current) + 1}
        aria-valuetext={items[active ?? current]?.text}
        onPointerMove={(e) => setActive(at(e))}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        onClick={(e) => go(at(e))}
        onKeyDown={onKeyDown}
        className="group/marks absolute top-1/2 z-10 w-4 -translate-y-1/2 cursor-pointer rounded-sm outline-none focus-visible:outline-2 focus-visible:outline-ring coarse:hidden"
        style={{ height, [side]: 0 }}
      >
        {Array.from({ length: marks }, (_, m) => {
          const on = active != null && markOf(active, items.length, marks) === m;
          const here = markOf(current, items.length, marks) === m;
          return (
            <span
              key={m}
              data-mark={here ? 'here' : ''}
              className={`pointer-events-none absolute h-0.5 -translate-y-1/2 rounded-full transition-[width,background-color] duration-100 ${on ? 'w-3.5 bg-foreground' : here ? 'w-3 bg-foreground' : 'w-2 bg-muted-foreground opacity-50 group-hover/marks:opacity-90'}`}
              style={{ top: `${((m + 0.5) / marks) * 100}%`, [side]: 2 }}
            />
          );
        })}
        {shown && (
          <div
            data-mark-preview
            className="pointer-events-none absolute w-72 max-w-[60vw] -translate-y-1/2 rounded-lg bg-popover px-3 py-2 text-popover-foreground shadow-pop"
            style={{ top: `${((active + 0.5) / items.length) * 100}%`, [side]: 20 }}
          >
            <div dir="auto" className="line-clamp-3 text-sm [overflow-wrap:anywhere]">{shown.text}</div>
            {shown.ts > 0 && <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">{agoTime(shown.ts)}</div>}
          </div>
        )}
      </div>

      {away && (
        <Button variant="outline" size="icon-sm" data-chat-marks-list onClick={() => setList(true)} aria-label={t('chat.marks')} className="absolute bottom-3 end-3 z-10 hidden rounded-full bg-card shadow-card coarse:inline-flex">
          <ListIcon />
        </Button>
      )}
      <Sheet open={list} onOpenChange={setList}>
        <SheetContent side="bottom" aria-describedby={undefined}>
          <SheetHeader><SheetTitle>{t('chat.marks')}</SheetTitle></SheetHeader>
          <ol className="thin-scroll -mx-4 min-h-0 flex-1 overflow-y-auto">
            {items.map((p, i) => (
              <li key={p.seq}>
                <button
                  type="button"
                  ref={i === current ? (el) => el?.scrollIntoView({ block: 'center' }) : undefined}
                  aria-current={i === current ? 'true' : undefined}
                  onClick={() => go(i)}
                  className={`flex min-h-11 w-full cursor-pointer items-baseline gap-3 px-4 py-2 text-start text-sm ${i === current ? 'bg-muted font-medium' : 'hover:bg-muted'}`}
                >
                  <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]"><bdi>{p.text}</bdi></span>
                  {p.ts > 0 && <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{agoTime(p.ts)}</span>}
                </button>
              </li>
            ))}
          </ol>
        </SheetContent>
      </Sheet>
    </>
  );
}
