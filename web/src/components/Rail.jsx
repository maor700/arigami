import { useEffect, useState } from 'react';
import { statusLabel } from '../lib/status.js';
import { hasOpenScreenRequest, needsAttention, setFolderCollapsed, useStore } from '../lib/store.js';
import { usePrefs } from '../lib/prefs.js';
import { useT } from '../lib/i18n.js';
import { openAgent } from './DelegatedLine.jsx';
import { nextCronFor } from './RoutineList.jsx';
import { indexWaiting, matches, parentInfo, railLayout, statusSections } from './rail/layout.js';
import { dropZone, insertAt, useRailDrag } from './rail/drag.jsx';
import ResizeHandle from './rail/ResizeHandle.jsx';
import RailHeader from './rail/RailHeader.jsx';
import { matchingFolders, SearchFooter, SearchResults, useRailSearch } from './rail/RailSearch.jsx';
import { EndSlot, FolderItem, NeedsYouStrip, SessionItem } from './rail/RailList.jsx';
import SessionRow from './rail/SessionRow.jsx';
import { GroupHeader, SectionToggle } from './rail/SectionHeading.jsx';
import { AgentMenuItems, TeamSection } from './rail/TeamSection.jsx';
import PendingSection from './rail/PendingSection.jsx';
import RailFooter from './rail/RailFooter.jsx';
import FolderDialogs from './rail/FolderDialogs.jsx';

export { AgentMenuItems, TeamSection, dropZone, insertAt, nextCronFor };

export default function Rail({
  sessions,
  selectedId,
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
  const [mode, setMode] = useState('flat'); // 'flat' | 'grouped'
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(true); // A1: the Team section
  const [folderDialog, setFolderDialog] = useState(null); // see FolderDialogs
  const { railWidth } = usePrefs();
  const { listeners, pending, queue, folders, agents, triggers, health, waiting } = useStore();
  const { waitingBySession, waitingByAgent } = indexWaiting(waiting);

  // Per-session listener summary for the row badge (live listeners only).
  const watchFor = (id) => {
    const ls = (listeners || []).filter((l) => l.sessionId === id && l.status !== 'stopped');
    if (!ls.length) return null;
    return {
      count: ls.length,
      errored: ls.some((l) => l.status === 'errored'),
      fired: ls.reduce((n, l) => n + (l.firedCount || 0), 0),
    };
  };

  // UX1: the rail marks WHAT IS ON SCREEN. While an agent surface is open, the
  // selected thing is the AGENT — keeping the session row highlighted as well
  // lit up two rows at once and read as "both are open".
  const selectedRow = agentOpen ? null : selectedId;
  // UX1: an agent's home chat is the Home tab of its agent surface, not a row
  // here. It stays in the API, resumable and counted in the agent's ledger — it
  // just stops competing with the work sessions for the same list. Everything
  // below (search, folders, drag, archived) works off the filtered view; the
  // Team section still gets the FULL list so an agent that is mid-turn in its
  // home chat still reads as "working".
  const workSessions = sessions.filter((s) => !s.metadata?.agentHome);
  const search = useRailSearch(q);
  const hit = (s) => matches(s, q) || search.ids.has(s.id);
  const active = workSessions.filter((s) => !s.archived && hit(s));
  const archived = workSessions.filter((s) => s.archived && hit(s));

  const layout = railLayout(workSessions, folders);

  // Selecting a session hidden inside a collapsed folder (search hit, deep
  // link) auto-expands the folder so the selection is visible.
  useEffect(() => {
    const sel = sessions.find((s) => s.id === selectedId);
    const f = sel?.folderId ? (folders || []).find((x) => x.id === sel.folderId) : null;
    if (f?.collapsed) setFolderCollapsed(f.id, false);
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

  // D3 (C): "Needs you" pinned on top of the flat list — sessions waiting for the
  // human (a question, a permission, a take-over request). Not while searching
  // and not in the status grouping; the selected row is already open.
  const needsList = mode === 'flat' && !q
    ? layout.allActive.filter((s) => s.id !== selectedRow && (needsAttention(s) || hasOpenScreenRequest(s)))
    : [];

  // Flat-mode drag-to-reorder (disabled while searching — the list is filtered).
  const canDragSessions = mode === 'flat' && !q;
  const drag = useRailDrag({
    sessions,
    layout,
    enabled: canDragSessions,
    // Grouping is confirmed in a dialog — the drop itself changes nothing.
    onGroup: (target, dragged) => setFolderDialog({ type: 'create', target, dragged }),
  });

  const rowProps = (s, { muted } = {}) => ({
    session: s,
    selected: s.id === selectedRow,
    onSelect,
    onArchive,
    onRestore,
    onRestart,
    onDelete,
    onEdit,
    onRemoveFromFolder: s.folderId ? drag.removeFromFolder : undefined,
    watch: watchFor(s.id),
    health: health?.[s.id],
    waiting: waitingBySession.get(s.id),
    muted,
  });

  const itemProps = { drag, rowProps, onSelect };
  const renderSession = (s) => <SessionItem key={s.id} session={s} parent={parentInfo(s, layout)} {...itemProps} />;
  const renderChild = (s) => <SessionItem key={s.id} session={s} mark {...itemProps} />;

  const serverCount = sessions.filter((s) => !s.archived).length;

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
    >
      {isDesktop && <ResizeHandle />}
      <RailHeader
        selectedId={selectedId}
        isDesktop={isDesktop}
        onClose={onClose}
        onNew={onNew}
        q={q}
        setQ={setQ}
        searchRef={searchRef}
        mode={mode}
        setMode={setMode}
        activeCount={active.length}
        openDialog={setFolderDialog}
      />

      {/* rows */}
      <div
        className="thin-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1.5 py-0.5"
        {...drag.listProps}
      >
        {mode === 'grouped' ? (
          statusSections(active, t('rail.noStatus')).map((sec) => (
            <div key={sec.label}>
              <GroupHeader label={statusLabel(sec.label)} count={sec.items.length} />
              {sec.items.map(renderSession)}
            </div>
          ))
        ) : q ? (
          <SearchResults q={q} sessions={active} folders={folders} folderKids={layout.folderKids} renderSession={renderSession} />
        ) : (
          <>
            <NeedsYouStrip sessions={needsList} layout={layout} rowProps={rowProps} onSelect={onSelect} />
            {layout.rootEntries.map((entry) =>
              entry.type === 'folder' ? (
                <FolderItem
                  key={entry.id}
                  folder={entry.folder}
                  layout={layout}
                  drag={drag}
                  selectedId={selectedRow}
                  onSelect={onSelect}
                  watchFor={watchFor}
                  waitingBySession={waitingBySession}
                  openDialog={setFolderDialog}
                  renderChild={renderChild}
                />
              ) : (
                renderSession(entry.session)
              ),
            )}
            {canDragSessions && <EndSlot over={drag.over} />}
          </>
        )}
        {active.length === 0 && !q && (
          <div className="px-2 py-4 text-center text-xs text-muted-foreground">{t('rail.noActiveSessions')}</div>
        )}

        {/* A1: the Team section — below folders/free sessions, above archived */}
        {!q && (
          <TeamSection
            agents={agents}
            sessions={sessions}
            triggers={triggers}
            agentOpen={agentOpen}
            onOpenAgent={onOpenAgent}
            open={teamOpen}
            onToggle={() => setTeamOpen((v) => !v)}
            waitingByAgent={waitingByAgent}
            // UX2: no interview session — the button opens the same agent surface
            // an existing agent uses, just in create mode (AgentView, slug '__new__').
            onNewAgent={() => openAgent('__new__', 'persona')}
          />
        )}

        {/* archived: collapsed group at the bottom */}
        {archived.length > 0 && (
          <div className="mt-2">
            <SectionToggle
              label={t('rail.archived')}
              count={archived.length}
              open={archivedOpen}
              onToggle={() => setArchivedOpen((v) => !v)}
              data-rail-archived
            />
            {archivedOpen &&
              archived.map((s) => (
                // Dimmed: archived rows read as history (their menus are portaled, so they stay full strength).
                <div key={s.id} className="opacity-70">
                  <SessionRow {...rowProps(s)} />
                </div>
              ))}
          </div>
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

      {/* Pending tasks — stuck to the bottom, always visible (autoplay control). On a phone it starts folded to one line. */}
      {(serverCount > 0 || (pending || []).length > 0) && (
      <PendingSection
        pending={pending || []}
        queue={queue || { autoplay: false, maxConcurrent: 3 }}
        onPreview={(t) => onPreviewTicket?.(t)}
        onOpenTriggers={onOpenTriggers}
      />
      )}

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

      <FolderDialogs dialog={folderDialog} defaultCwd={config?.defaultCwd || ''} onClose={() => setFolderDialog(null)} />
    </div>
  );
}
