import { ChevronRight } from 'lucide-react';
import { useT } from '../../lib/i18n.js';
import { DropLine } from './drag.jsx';
import { sectionName } from './RailMenu.jsx';
import { MoreButton } from './parts.jsx';

/**
 * A section is a heading: its name, a rule, and its arrow at the end of the line. It adds no indent to what is under it.
 * `end`: what stands before the arrow (how many are inside, the controls of the queue). `on`: the menu and the moves. A
 * heading without `on` can only open and close.
 */
export function SectionHeading({ section, label, open, onToggle, end, title, on, draggable, over, className = '', ...props }) {
  const t = useT();
  const name = label ?? sectionName(section, t);
  return (
    <div
      data-menu={on ? `section:${section.id}` : undefined}
      draggable={draggable}
      onDragStart={on && ((e) => on.dragStart(e, 'section', section.id, name))}
      onDragEnd={on?.dragEnd}
      onDragOver={on && ((e) => on.overHead(e, section))}
      onDrop={on && ((e) => on.dropHead(e, section))}
      className={`group relative flex h-7 items-center gap-1 rounded-md pe-1.5 coarse:h-11 ${over === 'into' ? 'ring-1 ring-foreground/40 ring-inset' : ''} ${className}`}
    >
      <button
        type="button"
        onClick={onToggle}
        onKeyDown={on && ((e) => on.moveKey(e, { type: 'section', id: section.id }))}
        aria-expanded={open}
        title={title}
        className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md ps-2.5 text-xs font-semibold text-muted-foreground outline-none select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        {...props}
      >
        <bdi className="min-w-0 truncate">{name}</bdi>
        <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border" />
      </button>
      {end}
      <button type="button" tabIndex={-1} aria-hidden="true" onClick={onToggle} className="flex size-5 shrink-0 cursor-pointer items-center justify-center text-muted-foreground coarse:size-11">
        <ChevronRight className={`size-3.5 transition-transform ${open ? 'rotate-90' : 'rtl:rotate-180'}`} />
      </button>
      {on && <MoreButton label={t('rail.sectionActions', { name })} onOpen={on.menu} className="end-7 top-0.5" />}
    </div>
  );
}

/** One section with its heading. Another section can be dropped on any part of it. */
export function SectionBox({ section, over, on, children, className = 'mb-3' }) {
  return (
    <section data-section={section.id} onDragOver={(e) => on.overSection(e, section)} onDrop={(e) => on.dropSection(e, section)} className={`relative ${className}`}>
      {(over === 'before' || over === 'after') && <DropLine pos={over} />}
      {children}
    </section>
  );
}

// The heading of a status, when the list is grouped by status.
export function GroupHeader({ label, count }) {
  return (
    <div className="flex items-center gap-1.5 px-2.5 pt-3 pb-1 text-xs font-medium text-muted-foreground">
      <span className="min-w-0 truncate">{label}</span>
      <span className="tabular-nums text-muted-foreground">{count}</span>
    </div>
  );
}
