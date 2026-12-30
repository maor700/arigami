// The browser of the session's agent, live and small, over its chat: what the agent does on the web is seen without
// leaving the conversation. A click enlarges it; "Take control" drives it. It moves to any corner, shrinks to its title
// bar, and goes when the browser closes (chrome.ts idle closer). lib/floatBrowser.js decides when it is shown.
import { useEffect, useRef, useState } from 'react';
import { GlobeIcon, MinusIcon, XIcon } from 'lucide-react';
import ScreenView from './ScreenView.jsx';
import { enlarge } from './side/MachineCard.jsx';
import { SCREEN_PRIORITY } from '../lib/useScreenConnection.js';
import { loadBrowser, openScreenRequest, setFloatClosed, useStore } from '../lib/store.js';
import { cornerAt, floats, siteOf } from '../lib/floatBrowser.js';
import { setPrefs, usePrefs } from '../lib/prefs.js';
import { useIsDesktop } from '../lib/useMedia.js';
import { useT } from '../lib/i18n.js';
import { Button, Tip } from './ui/index.js';

// On a touch screen the list of the owner's messages has its button in the lower end corner (ChatMarks.jsx).
const AT = {
  'bottom-end': 'bottom-3 end-3 coarse:bottom-14',
  'bottom-start': 'bottom-3 start-3',
  'top-end': 'top-3 end-3',
  'top-start': 'top-3 start-3',
};
const DRAG_FROM = 5; // px: less is a click

export default function FloatingBrowser({ session }) {
  const s = useStore();
  const prefs = usePrefs();
  const live = s.conn === 'open';
  useEffect(() => {
    if (live) loadBrowser(session.id);
  }, [session.id, live]);
  const browser = s.browsers[session.id];
  const req = openScreenRequest(s, session.id);
  const elsewhere = !!req || s.machineSeen === session.id || s.screen.modal?.sessionId === session.id;
  if (!floats({ on: prefs.floatBrowser, browser, closed: s.floatClosed[session.id], elsewhere })) return null;
  return <Floating key={browser.at} session={session} />;
}

function Floating({ session }) {
  const t = useT();
  const prefs = usePrefs();
  const wide = useIsDesktop();
  const box = useRef(null);
  const drag = useRef(null);
  const [by, setBy] = useState(null); // {x, y} while it is dragged
  const [page, setPage] = useState(null);
  const at = prefs.floatBrowserAt || (wide ? 'bottom-end' : 'top-end');
  const small = prefs.floatBrowserMin ?? !wide; // on a phone the chat has the room until the owner asks to see it
  const name = siteOf(page?.url) || page?.title || t('float.title');

  const down = (e) => {
    if (e.button || e.target.closest('button')) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false, from: box.current.getBoundingClientRect() };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    const x = e.clientX - d.x, y = e.clientY - d.y;
    if (!d.moved && Math.hypot(x, y) < DRAG_FROM) return;
    d.moved = true;
    setBy({ x, y });
  };
  const up = (e) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    setBy(null);
    if (e.type === 'pointercancel') return;
    if (!d.moved) {
      if (small) setPrefs({ floatBrowserMin: false });
      return;
    }
    const area = box.current.offsetParent.getBoundingClientRect();
    const r = d.from; // plus how far it went: the last move may not be drawn yet
    setPrefs({ floatBrowserAt: cornerAt({
      x: r.left + r.width / 2 + e.clientX - d.x - area.left, y: r.top + r.height / 2 + e.clientY - d.y - area.top, width: area.width, height: area.height,
      rtl: getComputedStyle(box.current).direction === 'rtl',
    }) });
  };

  return (
    <section
      ref={box}
      data-floating-browser={small ? 'small' : 'open'}
      data-at={at}
      aria-label={t('float.title')}
      style={by ? { transform: `translate(${by.x}px, ${by.y}px)` } : undefined}
      className={`absolute z-10 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-card ${AT[at]} ${small ? 'max-w-56' : 'w-56 md:w-80'}`}
    >
      <div
        data-floating-browser-bar=""
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        className="flex h-8 cursor-grab touch-none select-none items-center gap-1.5 ps-2.5 pe-1 active:cursor-grabbing coarse:h-10"
      >
        <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        {small ? (
          <button type="button" data-floating-browser-open="" onClick={() => setPrefs({ floatBrowserMin: false })} className="min-w-0 cursor-pointer truncate text-xs font-medium coarse:py-2.5" title={t('float.show')}>
            {t('float.title')}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs font-medium" title={page?.title || undefined}><bdi>{name}</bdi></span>
        )}
        {!small && (
          <Tip label={t('float.shrink')}>
            <Button variant="ghost" size="icon-xs" data-floating-browser-shrink="" onClick={() => setPrefs({ floatBrowserMin: true })} aria-label={t('float.shrink')}><MinusIcon /></Button>
          </Tip>
        )}
        <Tip label={t('float.close')}>
          <Button variant="ghost" size="icon-xs" data-floating-browser-close="" onClick={() => setFloatClosed(session.id, true)} aria-label={t('float.close')}><XIcon /></Button>
        </Tip>
      </div>
      {!small && (
        <div className={`relative border-t border-border ${page ? 'aspect-[1280/813]' : 'aspect-[16/10]'}`}>
          <ScreenView priority={SCREEN_PRIORITY.float} viewOnly sessionId={session.id} onPageChange={setPage} className="h-full w-full" />
          <button type="button" data-floating-browser-enlarge="" onClick={() => enlarge(session, null)} aria-label={t('screen.enlarge')} className="absolute inset-0 cursor-zoom-in outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring" />
          <Button variant="primary" size="xs" data-floating-browser-take="" onClick={() => enlarge(session, null, true)} className="absolute bottom-2 end-2 shadow-card coarse:h-8 coarse:min-h-0">{t('screen.takeControl')}</Button>
        </div>
      )}
    </section>
  );
}
