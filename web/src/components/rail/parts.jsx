import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { needsAttention } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import { cn } from '../../lib/utils.js';
import { Dot } from '../ui.jsx';
import { Badge, StatusDot, badgeVariants } from '../ui/badge.jsx';
import { Button } from '../ui/button.jsx';
import { Tip } from '../ui/tooltip.jsx';
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.jsx';
import { ContextMenuItem, ContextMenuSeparator } from '../ui/context-menu.jsx';

// RAILUI — shared row vocabulary. One selected treatment for every kind of row
// (`row-selected`: a neutral fill and a 2px accent bar on the start edge, drawn
// by ::before so selecting never shifts the content). The row's own colour is
// the identity dot / avatar; nothing else on a row is coloured except the amber
// "needs you" dot. Hover reveals the ⋯ menu (always shown on touch).
export const ROW_CLS =
  'group relative mb-px flex cursor-pointer items-start gap-2.5 rounded-md py-1.5 ps-2.5 pe-1.5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring coarse:min-h-11';
export const META_CLS = 'mt-0.5 flex min-h-[1.125rem] min-w-0 items-center gap-1.5 text-2xs text-muted-foreground';
// time and ⋯ share one cell on a pointer device (hover swaps them); on touch
// both show, side by side.
export const TRAIL_CLS = 'grid shrink-0 items-center justify-items-end coarse:flex coarse:gap-0.5';
export const TIME_CLS =
  'col-start-1 row-start-1 text-2xs tabular-nums text-muted-foreground group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0 coarse:opacity-100! coarse:group-hover:opacity-100';
// H4 V2 — the children of a folder: one 1px vertical hairline running down
// their side, no glyphs, 12px of air after each group. Nest the same class
// again for depth 2.
export const KIDS_CLS =
  "relative mb-2 ps-[1.375rem] before:pointer-events-none before:absolute before:start-[0.9375rem] before:top-0.5 before:bottom-1.5 before:w-px before:bg-border before:content-['']";
export const TRAILING_BTN_CLS = 'col-start-1 row-start-1 -my-0.5';

// The menu parts of the two surfaces an item list renders in: the ⋯ DropdownMenu and the right-click ContextMenu.
export const DD = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator };
export const CM = { Item: ContextMenuItem, Separator: ContextMenuSeparator };

// The ⋯ trigger every row / folder / agent carries: hidden until the row is
// hovered or focused (always there on a touch screen, at 44px), and it stays put
// while its menu is open. The glyph box is 24px but the hit area is 40px (the
// ::after), so a slightly-off click opens the menu instead of selecting the row.
const MORE_CLS =
  'relative shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 coarse:opacity-100 after:absolute after:-inset-2 after:content-[""]';
export function MoreButton({ label, className = '', ...props }) {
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

// Styled hover tooltip, portaled to <body> so the rail's transform/overflow
// (which makes a containing block for position:fixed) can't clip or offset it.
// Small open delay so sweeping across rows doesn't flash tips. `toggle()` is
// the tap-driven alternative (mobile has no hover) — dismisses on the next
// tap anywhere outside the anchor. Position flips to the anchor's left in
// RTL (previously hardcoded to open rightward, which reads wrong in Hebrew).
export function useHoverTip(text) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  const timer = useRef(null);
  const measure = () => {
    const r = ref.current.getBoundingClientRect();
    return { top: Math.max(8, r.top), left: r.left, right: r.right };
  };
  const show = () => {
    if (!text || !ref.current) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPos(measure()), 140);
  };
  const hide = () => { clearTimeout(timer.current); setPos(null); };
  const toggle = () => {
    if (!text || !ref.current) return;
    clearTimeout(timer.current);
    setPos((p) => (p ? null : measure())); // no open delay — this is an explicit tap
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  // Tap-to-open mode: the next tap anywhere else closes it.
  useEffect(() => {
    if (!pos) return;
    const onDocDown = (e) => { if (!ref.current?.contains(e.target)) hide(); };
    document.addEventListener('pointerdown', onDocDown, true);
    return () => document.removeEventListener('pointerdown', onDocDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos]);
  const rtl = typeof document !== 'undefined' && document.documentElement.dir === 'rtl';
  const tip = pos && text
    ? createPortal(
        <div
          className="pointer-events-none fixed z-[70] max-w-[18.75rem] rounded-lg border border-border bg-popover px-3 py-2 text-xs leading-snug whitespace-pre-wrap text-popover-foreground shadow-pop"
          style={rtl ? { top: pos.top, right: window.innerWidth - pos.left + 8 } : { top: pos.top, left: pos.right + 8 }}
          dir="auto"
        >
          {text}
        </div>,
        document.body
      )
    : null;
  return { ref, show, hide, toggle, tip };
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

// RAIL1 — a per-child rollup that survives a collapsed folder: one dot per
// kid (capped), coloured by its own state, so the header still answers "what's
// happening in here" without opening it. Needs-attention is amber, working is
// the info blue, anything else is the quiet idle dot.
export function StateDots({ kids }) {
  if (!kids?.length) return null;
  const shown = kids.slice(0, 8);
  return (
    <span className="flex items-center gap-[0.1875rem]" aria-hidden="true">
      {shown.map((s) => {
        const attn = needsAttention(s);
        const working = ['working', 'restarting'].includes(s.claude?.state);
        return <StatusDot key={s.id} status={attn ? 'warn' : working ? 'info' : 'idle'} className="size-[0.3125rem]" />;
      })}
    </span>
  );
}

// RAIL1 §4/§5 — "out of context, say the parent". A small chip naming
// whichever folder/controller a session belongs to, shown wherever a row
// renders OUTSIDE its own group (search, grouped-by-status, a PM child sitting
// free at root) — `info` comes from `parentInfo`. Clicking it selects the
// parent (a plain folder with no controller has nothing selectable, so it
// renders as inert text instead of a button).
export function ParentChip({ info, onSelect, t }) {
  if (!info) return null;
  const cls = 'max-w-[8.125rem] cursor-default';
  const inner = (
    <>
      <Dot color={info.color} size={7} className="shrink-0" />
      <span className="min-w-0 truncate">{info.label}</span>
    </>
  );
  if (!info.targetId) {
    return (
      <Tip label={t('rail.parentOf', { name: info.label })}>
        <Badge className={cls}>{inner}</Badge>
      </Tip>
    );
  }
  return (
    <Tip label={t('rail.parentOf', { name: info.label })}>
      <button
        type="button"
        aria-label={t('rail.parentOf', { name: info.label })}
        onClick={(e) => {
          e.stopPropagation();
          onSelect(info.targetId);
        }}
        className={cn(badgeVariants(), 'max-w-[8.125rem] cursor-pointer hover:text-foreground')}
      >
        {inner}
      </button>
    </Tip>
  );
}

// The status word stays quiet — per feedback the only colour a row carries is
// its own dot/avatar; "needs you" and the working spinner are the exceptions.
// Custom statuses are free text — truncate, never overflow.
export function StatusWord({ children }) {
  return <span className="min-w-0 max-w-[65%] shrink-0 truncate">{children}</span>;
}

// "needs you" — the one loud element on a row: neutral chip, pulsing amber dot.
export function NeedsYouPill({ title, icon: IconCmp, children }) {
  return (
    <Tip label={title}>
      <Badge status="warn" className="gap-1 text-foreground" data-needs-you="">
        {IconCmp && <IconCmp />}
        {children}
      </Badge>
    </Tip>
  );
}
