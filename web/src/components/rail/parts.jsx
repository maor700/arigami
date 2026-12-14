import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { dirOf, useT } from '../../lib/i18n.js';
import { Badge, StatusDot } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';

// The row of an agent (the Team section). The selected one has a neutral fill and a 2px accent bar on the start edge
// (`row-selected`), drawn by ::before so selecting never shifts the content.
export const ROW_CLS =
  'group relative mb-px flex cursor-pointer items-start gap-2.5 rounded-md py-1.5 ps-2.5 pe-1.5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring coarse:min-h-11';
export const META_CLS = 'mt-0.5 flex min-h-[1.125rem] min-w-0 items-center gap-1.5 text-2xs text-muted-foreground';
// A session, a folder and a project: the selected one is a light card, and nothing else on the row has a fill.
export const ROW_CARD =
  'group relative mb-px flex cursor-pointer items-start rounded-lg border px-2.5 py-1.5 outline-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring coarse:min-h-11 coarse:[-webkit-touch-callout:none]';
export const TRAIL_CLS = 'grid shrink-0 items-center justify-items-end coarse:flex coarse:gap-0.5';
// What is inside a folder starts under its name, with one thin line from the mark down. The only indent in the list.
export const KIDS_CLS =
  "relative mb-1.5 ps-[1.625rem] before:pointer-events-none before:absolute before:start-[1.25rem] before:top-0.5 before:bottom-1.5 before:w-px before:bg-border before:content-['']";

export const DD = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator };

// The ⋯ of a session, a folder or a section. It covers the end of the row, so it shows on hover and on focus only. A finger
// presses long on the row instead (RailMenu.jsx).
export function MoreButton({ label, onOpen, className = 'end-1' }) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-haspopup="menu"
      title={label}
      onClick={(e) => { e.stopPropagation(); onOpen(e); }}
      onKeyDown={(e) => e.stopPropagation()}
      className={`absolute top-1 bg-muted text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 coarse:pointer-events-none ${className}`}
    >
      <MoreHorizontal />
    </Button>
  );
}

// The number at the end of a closed folder or section: how many wait for the owner, and only when none does, how many there are.
export function Count({ waiting, n }) {
  const t = useT();
  return waiting
    ? <span data-waiting-count="" className="shrink-0 text-xs font-medium text-[var(--hb-warn)]">{waitingText(waiting, t)}</span>
    : <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{n}</span>;
}
export const waitingText = (n, t) => (n === 1 ? t('rail.oneWaiting') : t('rail.nWaiting', { n }));

// The ⋯ trigger an agent carries: hidden until the row is
// hovered or focused (always there on a touch screen, at 44px), and it stays put
// while its menu is open. The glyph box is 24px but the hit area is 40px (the
// ::after), so a slightly-off click opens the menu instead of selecting the row.
const MORE_CLS =
  'relative shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 coarse:opacity-100 after:absolute after:-inset-2 after:content-[""]';
export function MoreTrigger({ label, className = '', ...props }) {
  return (
    <Tip label={label}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          className={`${MORE_CLS} ${className}`}
          {...props}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
    </Tip>
  );
}

// Styled hover tooltip, portaled to <body> so the rail's overflow can't clip it. Small open delay so sweeping across rows
// doesn't flash tips. It opens to the side the rail does not cover, in both directions. `textOf` may be a function: it runs
// only while the tip shows.
const NO_HOVER = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)').matches;
export function useHoverTip(textOf) {
  const text = typeof textOf === 'function' ? textOf : () => textOf;
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  const timer = useRef(null);
  const measure = () => {
    const r = ref.current.getBoundingClientRect();
    const y = r.top < window.innerHeight / 2 ? { top: Math.max(8, r.top) } : { bottom: Math.max(8, window.innerHeight - r.bottom) };
    return { y, left: r.left, right: r.right };
  };
  const show = () => {
    if (!ref.current || NO_HOVER) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPos(measure()), 140);
  };
  const hide = () => { clearTimeout(timer.current); setPos(null); };
  useEffect(() => () => clearTimeout(timer.current), []);
  const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';
  const body = pos && text();
  const tip = body
    ? createPortal(
        <div
          className="pointer-events-none fixed z-[70] max-w-[18.75rem] rounded-lg border border-border bg-popover px-3 py-2 text-xs leading-snug whitespace-pre-wrap text-popover-foreground shadow-pop"
          style={{ ...pos.y, ...(rtl ? { right: window.innerWidth - pos.left + 8 } : { left: pos.right + 8 }) }}
          dir={dirOf(body)}
        >
          {body}
        </div>,
        document.body
      )
    : null;
  return { ref, show, hide, tip };
}

// RES1 §4 — the supervisor's health dot. The badges beside it already say
// "working" and "needs you"; what the dot adds is the two states nothing else
// showed: a session the host is failing to recover (red) and one that has gone
// quiet with work still owed (also red — it is not fine, it is stuck).
// The dot is one of the tiny status dots of the token layer: info / warn / err.
const HEALTH_STATUS = { blue: 'info', amber: 'warn', red: 'err' };

export function HealthDot({ health }) {
  const t = useT();
  // Grey means "nothing to report" — a dot on every row was noise, so only the
  // states the dot exists for (blue/amber/red) render.
  if (!health || !health.dot || health.dot === 'grey') return null;
  const status = HEALTH_STATUS[health.dot];
  if (!status) return null;
  // An escalated session is not one the host is still working on — it is one it
  // gave up on, which is a different thing to tell the human.
  const label = health.escalated ? t('waiting.what.system') : t(`rail.health.${health.state}`);
  return (
    <Tip label={`${label} · ${health.reason}`}>
      <span aria-label={label} className="inline-flex shrink-0 items-center">
        <StatusDot status={status} />
      </span>
    </Tip>
  );
}

// RES1 §4 — a waiting item is a small, static badge on the row it actually
// belongs to (agent rows, collapsed folders and the collapsed Team header roll
// it up as a count). It covers the kinds a session row has no other indicator
// for (setup, review, merge, budget, system). Neutral chip + an amber dot:
// amber is the one colour reserved for "waiting for you". Shows the count only
// once there is more than one thing waiting.
export function WaitingBadge({ items, t }) {
  if (!items?.length) return null;
  const title = items
    .map((w) => `${t(`waiting.what.${w.kind}`)} · ${t(`waiting.do.${w.unblock}`)}`)
    .join('\n');
  return (
    <Tip label={<span className="whitespace-pre-line">{title}</span>}>
      <Badge status="warn" className="tabular-nums" data-waiting-badge="">
        {items.length > 1 ? items.length : '!'}
      </Badge>
    </Tip>
  );
}

// Free text: truncate, never overflow.
export function StatusWord({ children }) {
  return <span className="min-w-0 max-w-[65%] shrink-0 truncate">{children}</span>;
}
