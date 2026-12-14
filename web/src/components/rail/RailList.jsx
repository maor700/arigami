import { setFolderCollapsed } from '../../lib/store.js';
import { useT } from '../../lib/i18n.js';
import { DropLine, GAP } from './drag.jsx';
import FolderRow from './FolderRow.jsx';
import SessionRow from './SessionRow.jsx';
import { GroupHeader } from './SectionHeading.jsx';
import { KIDS_CLS, ParentChip } from './parts.jsx';
import { parentInfo } from './layout.js';

// One draggable session row (used by every view). Always draggable so a
// session can be dropped into a chat composer as a reference; the reorder
// targets only wire up in flat mode, where the layout is manual.
// RAIL1: `mark` renders a child (indented, lighter, on the hairline)
// as belonging to its folder card even scanning fast; `parent` (from
// `parentInfo`) is the opposite case — a row shown OUTSIDE its group,
// which gets a small chip naming that group instead.
export function SessionItem({ session: s, mark, parent, drag, rowProps, onSelect }) {
  const t = useT();
  const zone = drag.over?.id === s.id ? drag.over.zone : null;
  const before = zone === 'before';
  const after = zone === 'after';
  return (
    <div
      {...drag.sessionProps(s)}
      className={`relative rounded-md ${zone === 'into' ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}
      style={{
        paddingTop: before ? GAP : 0,
        paddingBottom: after ? GAP : 0,
        transition: 'padding 140ms ease',
      }}
    >
      {before && <DropLine pos="before" gap={GAP} />}
      {/* data-rowbody: the fixed-height slice dropZone measures (see dropZone) */}
      <div
        data-rowbody
        /* RAIL1 follow-up / RAILUI (H4 V2): no per-child glyph or strip — the
           children sit indented under the header next to one neutral
           hairline (see the wrapper below); `data-rail-child` is what marks
           a row as a member. */
        {...(mark ? { 'data-rail-child': '' } : {})}
      >
        {parent && (
          <div className="px-2.5 pt-1">
            <ParentChip info={parent} onSelect={onSelect} t={t} />
          </div>
        )}
        <SessionRow {...rowProps(s, { muted: !!mark })} />
      </div>
      {after && <DropLine pos="after" gap={GAP} />}
    </div>
  );
}

export function FolderItem({ folder, layout, drag, selectedId, onSelect, watchFor, waitingBySession, openDialog, renderChild }) {
  const t = useT();
  const members = layout.folderKids.get(folder.id) || [];
  // In a project folder the controller has no row of its own — the
  // header embodies it — so it's filtered out of the member list.
  const controller = folder.controllerSessionId
    ? layout.allActive.find((s) => s.id === folder.controllerSessionId) || null
    : null;
  const kids = members.filter((s) => s.id !== controller?.id);
  const over = drag.over?.id === folder.id ? drag.over : null;
  // RAIL2: the group's colour now lives only in FolderRow's own
  // header (icon tint + selected-row treatment) — no card fill or
  // border here, so 8+ folder colours never wash the whole rail.
  const intoWhole = over?.zone === 'into';
  return (
    <div
      data-rail-folder={folder.id}
      className={`rounded-md ${intoWhole ? 'ring-1 ring-foreground/40 ring-inset' : ''}`}
    >
      <div
        {...drag.folderProps(folder.id)}
        className="relative"
        style={{
          paddingTop: over?.zone === 'before' ? GAP : 0,
          paddingBottom: over?.zone === 'after' ? GAP : 0,
          transition: 'padding 140ms ease',
        }}
      >
        {over?.zone === 'before' && <DropLine pos="before" gap={GAP} />}
        {over?.zone === 'after' && <DropLine pos="after" gap={GAP} />}
        <FolderRow
          folder={folder}
          kids={kids}
          controller={controller}
          selectedId={selectedId}
          onSelect={onSelect}
          watchFor={watchFor}
          waitingBySession={waitingBySession}
          over={over}
          onToggle={() => setFolderCollapsed(folder.id, !folder.collapsed)}
          onExpand={() => setFolderCollapsed(folder.id, false)}
          onRename={() => openDialog({ type: 'rename', folder })}
          onMakeProject={() => {
            // Prefill: the members' most common cwd (server falls
            // back to the same heuristic when left empty).
            const counts = new Map();
            for (const k of kids) counts.set(k.cwd, (counts.get(k.cwd) || 0) + 1);
            const defaultCwd =
              [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
            openDialog({ type: 'make-project', folder, defaultCwd });
          }}
          // B36: always confirm — an empty folder used to vanish on a single click.
          onDelete={() => openDialog({ type: 'delete', folder, kids: members })}
        />
      </div>
      {!folder.collapsed && (
        <div className={KIDS_CLS}>
          {kids.map(renderChild)}
          {kids.length === 0 && (
            <div className="px-2.5 py-1.5 text-2xs text-muted-foreground">
              {t('rail.emptyFolderDrop')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// D3: what needs you is pinned on top — the same sessions stay in
// their own folder / place below (nothing moves, nothing is lost).
export function NeedsYouStrip({ sessions, layout, rowProps, onSelect }) {
  const t = useT();
  if (!sessions.length) return null;
  return (
    <div data-rail-needs className="mb-1">
      <GroupHeader label={t('rail.needsYouGroup')} count={sessions.length} />
      {sessions.map((s) => {
        const parent = parentInfo(s, layout);
        return (
          <div key={`needs-${s.id}`}>
            {parent && (
              <div className="px-2.5 pt-1">
                <ParentChip info={parent} onSelect={onSelect} t={t} />
              </div>
            )}
            <SessionRow {...rowProps(s)} pinned />
          </div>
        );
      })}
    </div>
  );
}

// pointer-events-none so the bare-area detection on the scroll
// container still sees drops here as "end of list".
export function EndSlot({ over }) {
  const open = over?.id === '__end';
  return (
    <div
      className="pointer-events-none relative"
      style={{
        height: open ? GAP : 0,
        transition: 'height 140ms ease',
      }}
    >
      {open && <DropLine pos="before" gap={GAP} />}
    </div>
  );
}
