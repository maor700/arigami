import { memo } from 'react';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import { useStoreValue } from '../../lib/store.js';
import { useT, dirOf } from '../../lib/i18n.js';
import { ProjectMark, StateWord, nowText, sessionTitle, stateOf, useLook } from '../session-state/index.js';
import { DropLine, GAP } from './drag.jsx';
import { waitsForOwner } from './layout.js';
import { Count, MoreButton, ROW_CARD, useHoverTip } from './parts.jsx';
import { sessionDetails, watchOf } from './SessionRow.jsx';

// The line under the name of a project: it stands for its manager, who has no row of its own.
function ManagerLine({ controller }) {
  const t = useT();
  const look = useLook(controller);
  const now = nowText(controller);
  return (
    <span data-project-meta="" className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <span className="shrink-0">{t('rail.managerChip')} ·</span>
      {look.label && <StateWord session={controller} time />}
      {!look.label && now && <span dir={dirOf(now)} className="ui-start min-w-0 flex-1 truncate">{now}</span>}
      {!look.label && !now && <span>{t('state.reason.idle')}</span>}
    </span>
  );
}

/**
 * The row of a folder, or of a project: a folder with a manager. The mark starts where the mark of a lone session does.
 * A click on a project opens its manager, and only the arrow folds it. A click on a folder folds it.
 */
function FolderRow({ folder, kids, controller, selected, zone, draggable, on }) {
  const t = useT();
  const open = !folder.collapsed;
  const agents = useStoreValue((s) => s.agents);
  const listeners = useStoreValue((s) => s.listeners);
  const errored = !open && kids.some((s) => watchOf(listeners, s.id)?.errored);
  const waiting = open ? 0 : kids.filter(waitsForOwner).length;
  // What the fold hides: the names, with the state of the ones that have one.
  const inside = () => (open || !kids.length ? '' : kids.map((s) => `⁨${sessionTitle(s)}⁩${stateOf(s) === 'quiet' ? '' : ` · ${t(`state.${stateOf(s)}`)}`}`).join('\n'));
  const tip = useHoverTip(() => [controller && sessionDetails(controller, { t, agents, watch: watchOf(listeners, controller.id) }), inside()].filter(Boolean).join('\n\n'));
  const toggle = () => on.toggleFolder(folder);
  const activate = () => (controller ? on.select(controller.id) : toggle());
  return (
    <div
      draggable={draggable}
      onDragStart={(e) => on.dragStart(e, 'folder', folder.id, folder.name)}
      onDragEnd={on.dragEnd}
      onDragOver={(e) => on.overFolder(e, folder.id)}
      onDrop={(e) => on.dropFolder(e, folder.id)}
      className="relative"
      style={{ paddingTop: zone === 'before' ? GAP : 0, paddingBottom: zone === 'after' ? GAP : 0, transition: 'padding 140ms ease' }}
    >
      {(zone === 'before' || zone === 'after') && <DropLine pos={zone} gap={GAP} />}
      <div
        ref={tip.ref}
        data-rowbody
        data-menu={`folder:${folder.id}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-current={selected ? 'true' : undefined}
        onMouseEnter={tip.show}
        onMouseLeave={tip.hide}
        onClick={activate}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } else on.moveKey(e, { type: 'folder', id: folder.id });
        }}
        className={`${ROW_CARD} min-h-8 gap-1.5 py-1 ${controller ? '' : 'items-center'} ${selected ? 'border-border bg-background shadow-xs' : 'border-transparent hover:bg-muted'} ${zone === 'into' ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}
      >
        {tip.tip}
        <ProjectMark controller={controller} open={open} />
        <span className="min-w-0 flex-1">
          <span dir={dirOf(folder.name)} className={`ui-start block truncate text-sm leading-5 ${controller ? 'font-semibold text-foreground' : 'font-medium text-foreground/90'}`}>{folder.name}</span>
          {controller && <ManagerLine controller={controller} />}
        </span>
        {errored && <span title={t('rail.folderListenerErrored')} className="flex h-5 shrink-0 items-center text-destructive"><TriangleAlert aria-label={t('rail.folderListenerErrored')} className="size-3.5" /></span>}
        <span className="flex h-5 shrink-0 items-center"><Count waiting={waiting} n={kids.length} /></span>
        <button
          type="button"
          data-folder-toggle={folder.id}
          aria-label={open ? t('rail.collapseFolder') : t('rail.expandFolder')}
          aria-expanded={open}
          onClick={(e) => { e.stopPropagation(); toggle(); }}
          className="-me-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10 coarse:-my-3 coarse:-me-2 coarse:size-11"
        >
          <ChevronRight className={`size-3.5 transition-transform ${open ? 'rotate-90' : 'rtl:rotate-180'}`} />
        </button>
        <MoreButton label={t('rail.folderActions')} onOpen={on.menu} className="end-6" />
      </div>
    </div>
  );
}

// `kids` is a new array on every message. The row needs to redraw only when one of them is another object.
const sameKids = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export default memo(FolderRow, (a, b) => Object.keys(b).every((k) => (k === 'kids' ? sameKids(a.kids, b.kids) : a[k] === b[k])));
