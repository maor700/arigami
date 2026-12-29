import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { statusLabel } from '../lib/status.js';
import { setFolderCollapsed, useStore } from '../lib/store.js';
import { usePrefs } from '../lib/prefs.js';
import { toastError } from '../lib/toast.js';
import { useT } from '../lib/i18n.js';
import { isSectionOpen, setSectionOpen, useSectionOpen } from '../lib/sectionOpen.js';
import { openAgent } from './DelegatedLine.jsx';
import { nextCronFor } from './RoutineList.jsx';
import { indexWaitingByAgent, inOrder, isListed, matches, nextWaiting, placeOf, railLayout, statusSections } from './rail/layout.js';
import { needsOwner } from './session-state/look.js';
import { step, stepSection } from './rail/moves.js';
import { dropZone, insertAt, useRailDrag } from './rail/drag.jsx';
import ResizeHandle from './rail/ResizeHandle.jsx';
import RailHeader, { NextWaiting } from './rail/RailHeader.jsx';
import { matchingFolders, SearchFooter, SearchResults, useRailSearch } from './rail/RailSearch.jsx';
import { EndSlot, OwnSection, SessionItem } from './rail/RailList.jsx';
import { GroupHeader, SectionBox, SectionHeading } from './rail/SectionHeading.jsx';
import { AgentMenuItems, TeamSection } from './rail/TeamSection.jsx';
import PendingSection from './rail/PendingSection.jsx';
import RailFooter from './rail/RailFooter.jsx';
import RailDialogs from './rail/RailDialogs.jsx';
import RailMenu, { useRailMenu } from './rail/RailMenu.jsx';

export { AgentMenuItems, TeamSection, dropZone, insertAt, nextCronFor };

const COARSE = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

// The same object on every draw, whose functions run the latest version: a row that gets it does not redraw for nothing.
function useStable(handlers) {
  const latest = useRef(handlers);
  latest.current = handlers;
  return useMemo(() => Object.fromEntries(Object.keys(latest.current).map((k) => [k, (...a) => latest.current[k](...a)])), []);
}

export default function Rail({
  sessions,
  selectedId,
  onScreenId,
  agentOpen,
  onSelect,
  onNew,
  onOpenSettings,
  onOpenSkills,
  onOpenBrain,
  onOpenSetup,
  searchRef,
  onArchive,
  onRestore,
  onRestart,
  onDelete,
  onEdit,
  config,
  conn,
  isDesktop = true,
  onClose,
  onPreviewTicket,
  onOpenTriggers,
  onOpenShortcuts,
  onOpenAgent,
}) {
  const t = useT();
  const [q, setQ] = useState('');
  const [dialog, setDialog] = useState(null); // see RailDialogs
  const { railWidth, rowLayout, listOrder } = usePrefs();
  const { pending, queue, folders, agents, triggers, waiting, sections } = useStore();
  useSectionOpen();
  const waitingByAgent = useMemo(() => indexWaitingByAgent(waiting), [waiting]);

  // UX1: the rail marks WHAT IS ON SCREEN. While an agent surface is open, the
  // selected thing is the AGENT — keeping the session row highlighted as well
  // lit up two rows at once and read as "both are open".
  const selectedRow = agentOpen ? null : selectedId;
  // UX1: an agent's home chat is the Home tab of its agent surface, not a row
  // here. The Team section still gets the FULL list, so an agent that is
  // mid-turn in its home chat still reads as "working".
  const workSessions = useMemo(() => sessions.filter(isListed), [sessions]);
  const layout = useMemo(() => railLayout(workSessions, folders, sections), [workSessions, folders, sections]);
  const search = useRailSearch(q);
  const hit = (s) => matches(s, q) || search.ids.has(s.id);
  const active = layout.allActive.filter(hit);
  const archived = workSessions.filter((s) => s.archived && hit(s));
  const byStatus = listOrder === 'status';

  const folderOpen = (f) => setFolderCollapsed(f.id, false);
  // A phone starts with the queue folded, so that the sessions have the height.
  const sectionOpen = (s) => isSectionOpen(s, s.system !== 'queue' || isDesktop);

  // Selecting a session that a closed folder or section hides (a search hit, a
  // deep link, "next") opens them, so the selection is visible.
  useEffect(() => {
    const sel = layout.sessionById.get(selectedId);
    if (!sel) return;
    const { folder, sectionId } = placeOf(sel, layout);
    if (folder?.collapsed && folder.controllerSessionId !== sel.id) folderOpen(folder);
    const section = layout.sections.find((s) => s.id === sectionId);
    if (!sectionOpen(section)) setSectionOpen(sectionId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);
  // B5: keep the selected row visible — a session created from the launcher
  // lands at the bottom of a long list (y=914 in a 693px window) with nothing
  // scrolling to it. Retry briefly: the row may render a beat after the id.
  const selectedRowMounted = !!selectedId && sessions.some((s) => s.id === selectedId);
  useEffect(() => {
    if (!selectedRowMounted || typeof document === 'undefined') return;
    let tries = 0;
    let timer = null;
    const tick = () => {
      const el = document.querySelector(`[data-session-row="${selectedId}"]`);
      if (el) { try { el.scrollIntoView({ block: 'nearest' }); } catch {} return; }
      if (++tries < 8) timer = setTimeout(tick, 60);
    };
    tick();
    return () => { if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, selectedRowMounted]);

  const move = (body) => body && api.post('/rail/reorder', body).catch((e) => toastError(t('rail.couldntSave', { msg: e?.message || e })));
  // The list is in the owner's order, so a place in it means something. A search or the statuses show another order.
  const reordering = !byStatus && !q;
  const drag = useRailDrag({ layout, enabled: reordering, onGroup: (target, dragged) => setDialog({ type: 'create', target, dragged }), onMove: move });
  const menu = useRailMenu();

  const waits = inOrder(layout).filter(needsOwner).length;
  const next = () => {
    const s = nextWaiting({ sessions, folders, sections }, onScreenId);
    if (s) onSelect(s.id);
  };

  const serverCount = sessions.filter((s) => !s.archived).length;
  // Empty, the queue shows only to whoever uses it. F8: not before the first session.
  const hasQueue = pending?.length > 0 || (serverCount > 0 && (triggers?.length > 0 || queue?.autoplay));
  const shown = layout.sections.filter((s) => (s.system === 'team' ? agents?.length > 0 : s.system === 'archive' ? archived.length > 0 : s.system === 'queue' ? hasQueue : true));
  const shownIds = shown.map((s) => s.id);
  const moveKey = (e, item) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !reordering) return;
    e.preventDefault();
    const dir = e.key === 'ArrowUp' ? -1 : 1;
    move(item.type === 'section' ? stepSection(layout, item.id, dir, shownIds) : step(layout, item, dir));
  };

  const on = useStable({
    select: onSelect,
    menu: menu.openFrom,
    moveKey,
    toggleFolder: (f) => setFolderCollapsed(f.id, !f.collapsed),
    dragStart: drag.start,
    dragEnd: drag.end,
    overSession: drag.overSession,
    dropSession: drag.dropSession,
    overFolder: drag.overFolder,
    dropFolder: drag.dropFolder,
    overHead: drag.overHead,
    dropHead: drag.dropHead,
    overSection: drag.overSection,
    dropSection: drag.dropSection,
  });
  // A finger that presses long gets the menu. The browser would start a drag with the same press.
  const row = { layout, look: rowLayout, selectedId: selectedRow, over: drag.over, draggable: !COARSE, on };

  const own = layout.ownSections;
  const plain = own.length === 1 && !own[0].name;
  const draw = (s) => {
    const open = sectionOpen(s);
    const toggle = () => setSectionOpen(s.id, !open);
    if (!s.system) return <OwnSection key={s.id} section={s} open={open || plain} onToggle={toggle} plain={plain} row={row} />;
    const over = drag.over?.kind === 'section' && drag.over.id === s.id ? drag.over.zone : null;
    const heading = { section: s, on, draggable: row.draggable, over };
    // Last in the list, the queue is stuck to the bottom of the rail.
    const pinned = s.system === 'queue' && s === shown.at(-1);
    return (
      <SectionBox key={s.id} section={s} over={over} on={on} className={pinned ? 'shrink-0' : 'mb-3'}>
        {s.system === 'team' && (
          <TeamSection agents={agents} sessions={sessions} triggers={triggers} agentOpen={agentOpen} onOpenAgent={onOpenAgent} open={open} onToggle={toggle} waitingByAgent={waitingByAgent} onNewAgent={onNewAgent} heading={heading} />
        )}
        {s.system === 'archive' && (
          <>
            <SectionHeading {...heading} open={open} onToggle={toggle} data-rail-archived end={<span className="shrink-0 text-xs tabular-nums text-muted-foreground">{archived.length}</span>} />
            {open && archived.map((x) => <SessionItem key={x.id} session={x} row={row} named faded />)}
          </>
        )}
        {s.system === 'queue' && (
          <PendingSection pending={pending || []} queue={queue || { autoplay: false, maxConcurrent: 3 }} onPreview={(x) => onPreviewTicket?.(x)} onOpenTriggers={onOpenTriggers} open={open} onToggle={toggle} pinned={pinned} heading={heading} />
        )}
      </SectionBox>
    );
  };
  // UX2: no interview session — the button opens the same agent surface an
  // existing agent uses, just in create mode (AgentView, slug '__new__').
  const onNewAgent = () => openAgent('__new__', 'persona');
  const scrolling = shown.filter((s) => !(s.system === 'queue' && s === shown.at(-1)));
  const pinnedQueue = shown.at(-1)?.system === 'queue' ? shown.at(-1) : null;

  return (
    <div
      className={
        isDesktop
          ? 'relative flex shrink-0 flex-col border-e border-border bg-rail'
          // Phone: the rail fills the start-edge Sheet App wraps it in.
          : 'flex h-full min-h-0 w-full flex-col bg-rail'
      }
      // The stored width is at UI size medium; it follows --ui-scale like the rows do.
      style={isDesktop ? { width: `calc(${railWidth}px * var(--ui-scale, 1))` } : undefined}
      data-rail
      {...menu.props}
    >
      {isDesktop && <ResizeHandle />}
      <RailHeader
        selectedId={selectedId}
        isDesktop={isDesktop}
        onClose={onClose}
        onNew={onNew}
        onNewAgent={onNewAgent}
        onOpenTriggers={onOpenTriggers}
        q={q}
        setQ={setQ}
        searchRef={searchRef}
        grouped={byStatus}
        activeCount={active.length}
        openDialog={setDialog}
      />
      {!q && <NextWaiting count={waits} onNext={next} />}

      {/* rows */}
      <div className="thin-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1.5 py-0.5" {...drag.listProps}>
        {q ? (
          <>
            <SearchResults q={q} sessions={active} folders={folders} folderKids={layout.folderKids} renderSession={(s) => <SessionItem key={s.id} session={s} row={row} named />} />
            {shown.filter((s) => s.system === 'archive').map(draw)}
          </>
        ) : byStatus ? (
          <>
            {statusSections(active, t('rail.noStatus')).map((g) => (
              <div key={g.label}>
                <GroupHeader label={statusLabel(g.label)} count={g.items.length} />
                {g.items.map((s) => <SessionItem key={s.id} session={s} row={row} named />)}
              </div>
            ))}
            {scrolling.filter((s) => s.system).map(draw)}
          </>
        ) : (
          <>
            {scrolling.map(draw)}
            <EndSlot open={drag.over?.kind === 'end'} />
          </>
        )}
        {active.length === 0 && byStatus && !q && (
          <div className="px-2 py-4 text-center text-xs text-muted-foreground">{t('rail.noActiveSessions')}</div>
        )}
        {q.trim() && (
          <SearchFooter
            search={search}
            found={active.length + archived.length + matchingFolders(folders, q).length > 0}
            sessions={sessions}
            onSelect={onSelect}
          />
        )}
      </div>

      {pinnedQueue && draw(pinnedQueue)}

      <RailFooter
        sessions={sessions}
        selectedId={selectedId}
        serverCount={serverCount}
        config={config}
        conn={conn}
        isDesktop={isDesktop}
        onOpenSettings={onOpenSettings}
        onOpenSkills={onOpenSkills}
        onOpenBrain={onOpenBrain}
        onOpenSetup={onOpenSetup}
        onOpenShortcuts={onOpenShortcuts}
      />

      <RailMenu menu={menu.menu} onClose={menu.close} sessions={workSessions} layout={layout} shown={shownIds} move={move} openDialog={setDialog} reordering={reordering} onArchive={onArchive} onRestore={onRestore} onRestart={onRestart} onDelete={onDelete} onEdit={onEdit} />
      <RailDialogs dialog={dialog} defaultCwd={config?.defaultCwd || ''} onClose={() => setDialog(null)} />
    </div>
  );
}
