import { useStoreValue } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import { DropLine, GAP } from './drag.jsx';
import FolderRow from './FolderRow.jsx';
import SessionRow from './SessionRow.jsx';
import { SectionBox, SectionHeading } from './SectionHeading.jsx';
import { Count, KIDS_CLS } from './parts.jsx';
import { needsOwner } from '../session-state/index.js';
import { parentInfo, repoOf, rowsOf } from './layout.js';

/**
 * One session, with what its place in the list says about it. `row` is the same for every row of one draw:
 * `{layout, look, selectedId, over, draggable, on}`.
 */
export function SessionItem({ session, row, child = false, home = null, named = false, faded = false }) {
  const { layout, look, selectedId, over, draggable, on } = row;
  // Inside its folder the list shows whose it is. Anywhere else the row says it.
  const parent = named ? parentInfo(session, layout) : null;
  return (
    <SessionRow
      session={session}
      selected={session.id === selectedId}
      layout={look}
      home={home}
      child={child}
      faded={faded}
      parentName={parent?.name}
      parentOwner={parent?.owner || null}
      zone={over?.kind === 'session' && over.id === session.id ? over.zone : null}
      draggable={draggable}
      on={on}
    />
  );
}

export function FolderItem({ folder, row }) {
  const t = useT();
  const config = useStoreValue((s) => s.config);
  const { layout, selectedId, over, draggable, on } = row;
  const controller = layout.sessionById.get(folder.controllerSessionId) || null;
  const kids = rowsOf(folder, layout);
  // A project is about the repository of its manager, or of most of its sessions when the manager works on none.
  const home = controller ? repoOf(controller, config) || mostCommon(kids.map((s) => repoOf(s, config))) : null;
  return (
    <div data-rail-folder={folder.id}>
      <FolderRow
        folder={folder}
        kids={kids}
        controller={controller}
        selected={!!controller && controller.id === selectedId}
        zone={over?.kind === 'folder' && over.id === folder.id ? over.zone : null}
        draggable={draggable}
        on={on}
      />
      {!folder.collapsed && (
        <div className={KIDS_CLS}>
          {kids.map((s) => <SessionItem key={s.id} session={s} row={row} home={home} child />)}
          {kids.length === 0 && <div className="px-2.5 py-1.5 text-2xs text-muted-foreground">{t('rail.emptyFolderDrop')}</div>}
        </div>
      )}
    </div>
  );
}

function mostCommon(names) {
  const n = new Map();
  for (const x of names) if (x) n.set(x, (n.get(x) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/** One of the owner's sections. `plain`: it is the only one and nobody named it, so a heading would say nothing. */
export function OwnSection({ section, open, onToggle, plain, row }) {
  const t = useT();
  const { layout, over, draggable, on } = row;
  const items = layout.items.get(section.id);
  const zone = over?.kind === 'section' && over.id === section.id ? over.zone : null;
  const hidden = (of) => (open ? [] : items.flatMap((x) => (x.type === 'session' ? [x.session] : of(x.folder))));
  return (
    <SectionBox section={section} over={zone} on={on} className={plain ? '' : 'mb-3'}>
      {!plain && (
        <SectionHeading section={section} open={open} onToggle={onToggle} draggable={draggable} over={zone} on={on} end={!open && <Count waiting={hidden((f) => layout.folderKids.get(f.id) || []).filter(needsOwner).length} n={hidden((f) => rowsOf(f, layout)).length} />} />
      )}
      {open && items.map((x) => (x.type === 'folder' ? <FolderItem key={x.id} folder={x.folder} row={row} /> : <SessionItem key={x.id} session={x.session} row={row} named />))}
      {plain && items.length === 0 && <div className="px-2 py-4 text-center text-xs text-muted-foreground">{t('rail.noActiveSessions')}</div>}
      {open && !plain && items.length === 0 && (
        <div onDragOver={(e) => on.overHead(e, section)} onDrop={(e) => on.dropHead(e, section)} className="px-2.5 py-1.5 text-2xs text-muted-foreground">{t('rail.emptySection')}</div>
      )}
    </SectionBox>
  );
}

// pointer-events-none so the bare-area detection on the scroll
// container still sees drops here as "end of list".
export function EndSlot({ open }) {
  return (
    <div className="pointer-events-none relative" style={{ height: open ? GAP : 0, transition: 'height 140ms ease' }}>
      {open && <DropLine pos="before" gap={GAP} />}
    </div>
  );
}
