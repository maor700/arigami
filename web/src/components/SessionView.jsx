import { useStore } from '../lib/store.js';
import { useT } from '../lib/i18n.js';
import { placeOf } from '../lib/side.js';
import TabBar from './TabBar.jsx';
import { ChatModeItems } from './ChatReadingMenu.jsx';
import { managesProject, resolveTabs, CHANGES_TAB_ID, ORCH_TAB_ID } from './session/tabs.js';
import { helpersOf } from '../lib/subagents.js';
import { useActiveTab } from './session/useActiveTab.js';
import { useKeepAlive } from './session/useKeepAlive.js';
import TabBody from './session/TabBody.jsx';
import ProgressStrip from './session/ProgressStrip.jsx';
import SessionHeader from './session/SessionHeader.jsx';
import { AgentHomeChat } from './session/ChatTab.jsx';
import { BornFromChip } from './session/HeaderMenu.jsx';
import { ListenerChips, listenerContacts } from './session/Listeners.jsx';
import SessionSide from './side/SessionSide.jsx';
import { useSide } from './side/useSide.js';

export { AgentHomeChat, BornFromChip, CHANGES_TAB_ID, ChatModeItems, ListenerChips, ORCH_TAB_ID, ProgressStrip, listenerContacts, resolveTabs };

// The grid: the header, the tab bar and the open tab in the first column, the side in the second. Every tab body is a child of
// the grid itself, so a tab goes from one column to the other by its class alone. React never moves the element, and a browser
// reloads an iframe that moves in the document.
const PLACE = { main: 'col-start-1 row-start-3', side: 'col-start-2 row-start-2 row-end-4 z-10 border-s border-border', hidden: 'col-start-1 row-start-3 kept-hidden' };

// `homeAgent` (AGENT-PAGE): the session is the agent's HOME chat embedded in
// the agent surface — the session pane renders AgentHomeChat, with no header
// and no side, because the surface has its own frame; every other tab (desktop, artifacts,
// url, changes…) is the same component a work session gets, so the human can
// see what the agent opened.
// `visible` (KEEP-ALIVE): App keeps the last few visited sessions mounted but
// hidden (lib/sessionPool.js), so their iframe tabs don't reload and their
// Changes tab keeps its place. A hidden view renders no header, no tab bar, no side and no chat
// (the transcript remounts on return, as before — its draft lives in the
// store), answers no window-wide command, and freezes its tab bodies.
export default function SessionView({ session, events, chatLoading, addTabOpen, setAddTabOpen, homeAgent = null, onOpenSession, onEdit, onArchive, onRestore, visible = true }) {
  const tt = useT();
  const project = managesProject(session, useStore());
  // A session whose workers became helpers is not a project (decision 22), but the plan of its dispatch stays one tab away.
  const plan = project || helpersOf(session).some((x) => !x.native);
  const tabs = homeAgent
    ? resolveTabs(session, plan).map((tb) => (tb.type === 'session' ? { ...tb, title: tt('agent.surface.homeTitle') } : tb))
    : resolveTabs(session, plan);
  const { activeTabId, onActivate } = useActiveTab({ session, tabs, visible });
  const side = useSide({ session, tabs, activeTabId, onActivate, project, enabled: !homeAgent });
  const onChat = tabs.find((tb) => tb.id === activeTabId)?.type === 'session';

  const bodies = useKeepAlive(visible, () => (
    <div className="contents">
      {tabs.map((tab) => {
        const place = placeOf(tab.id, { activeTabId, current: side?.current, shown: side?.shown });
        return (
          <div key={tab.id} data-tab-body={tab.id} data-place={place} className={`relative flex min-h-0 min-w-0 flex-col overflow-hidden bg-bg ${PLACE[place]}`}>
            <TabBody
              tab={tab}
              place={place}
              live={place !== 'hidden' && visible}
              // a voice "reload the page" means one page: the open tab, or the one beside the chat
              reloads={visible && (place === 'main' || (place === 'side' && onChat))}
              visible={visible}
              session={session}
              homeAgent={homeAgent}
              events={events}
              chatLoading={chatLoading}
              onOpenSession={onOpenSession}
              onOpenTab={() => onActivate(tab)}
            />
          </div>
        );
      })}
    </div>
  ));

  return (
    <div data-session-view={session.id} className="grid min-h-0 min-w-0 flex-1 grid-rows-[auto_auto_minmax(0,1fr)]" style={{ gridTemplateColumns: side ? `minmax(0, 1fr) ${side.columns}` : 'minmax(0, 1fr)' }}>
      {visible && (
        <div className="col-start-1 row-start-1 min-w-0">
          {!homeAgent && <SessionHeader session={session} managesProject={project} onEdit={onEdit} onArchive={onArchive} onRestore={onRestore} setAddTabOpen={setAddTabOpen} />}
        </div>
      )}
      {visible && (
        <div className="col-start-1 row-start-2 min-w-0">
          <TabBar session={session} tabs={tabs} activeTabId={activeTabId} onActivate={onActivate} addOpen={addTabOpen} setAddOpen={setAddTabOpen} side={side} />
        </div>
      )}
      {bodies}
      {visible && side && <SessionSide session={session} side={side} tabs={tabs} />}
    </div>
  );
}
