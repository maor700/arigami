import { useStore } from '../lib/store.js';
import { useT } from '../lib/i18n.js';
import TabBar from './TabBar.jsx';
import { ChatModeItems } from './ChatReadingMenu.jsx';
import { resolveTabs, CHANGES_TAB_ID, ORCH_TAB_ID } from './session/tabs.js';
import { useActiveTab } from './session/useActiveTab.js';
import { useKeepAlive } from './session/useKeepAlive.js';
import TabBody from './session/TabBody.jsx';
import SessionSide from './session/SessionSide.jsx';
import ProgressStrip from './session/ProgressStrip.jsx';
import { AgentHomeChat } from './session/ChatTab.jsx';
import { BornFromChip } from './session/SessionHeader.jsx';
import { ListenerChips, listenerContacts } from './session/Listeners.jsx';

export { AgentHomeChat, BornFromChip, CHANGES_TAB_ID, ChatModeItems, ListenerChips, ORCH_TAB_ID, ProgressStrip, listenerContacts, resolveTabs };

// `homeAgent` (AGENT-PAGE): the session is the agent's HOME chat embedded in
// the agent surface — the session pane renders AgentHomeChat (no terminal
// header) and the TabBar is `embedded`; every other tab (desktop, artifacts,
// url, changes…) is the same component a work session gets, so the human can
// see what the agent opened.
// `visible` (KEEP-ALIVE): App keeps the last few visited sessions mounted but
// hidden (lib/sessionPool.js), so their iframe tabs don't reload and their
// Changes tab keeps its place. A hidden view renders no tab bar and no chat
// (the transcript remounts on return, as before — its draft lives in the
// store), answers no window-wide command, and freezes its tab bodies.
export default function SessionView({ session, events, chatLoading, addTabOpen, setAddTabOpen, homeAgent = null, onOpenSession, onEdit, onArchive, onRestore, visible = true }) {
  const tt = useT();
  const { sessions: allSessions } = useStore();
  const hasChildren = allSessions.some((s) => s.metadata?.master === session.id);
  const tabs = homeAgent
    ? resolveTabs(session, hasChildren).map((tb) => (tb.type === 'session' ? { ...tb, title: tt('agent.surface.homeTitle') } : tb))
    : resolveTabs(session, hasChildren);
  const { activeTabId, onActivate } = useActiveTab({ session, tabs, visible });

  const bodies = useKeepAlive(visible, () => (
    <div className="relative min-h-0 flex-1">
      {tabs.map((tab) => {
        const active = tab.id === activeTabId;
        return (
          <div
            key={tab.id}
            data-tab-body={tab.id}
            className={`absolute inset-0 flex flex-col bg-bg ${active ? '' : 'kept-hidden'}`}
          >
            <TabBody
              tab={tab}
              live={active && visible}
              visible={visible}
              session={session}
              homeAgent={homeAgent}
              events={events}
              chatLoading={chatLoading}
              onOpenSession={onOpenSession}
              onEdit={onEdit}
              onArchive={onArchive}
              onRestore={onRestore}
              setAddTabOpen={setAddTabOpen}
            />
          </div>
        );
      })}
    </div>
  ));

  const view = (
    <div className="flex min-h-0 flex-1 flex-col">
      {visible && (
        <TabBar
          session={session}
          tabs={tabs}
          activeTabId={activeTabId}
          onActivate={onActivate}
          addOpen={addTabOpen}
          setAddOpen={setAddTabOpen}
          embedded={!!homeAgent}
        />
      )}
      {bodies}
    </div>
  );
  // The agent page has its own frame around the home chat.
  if (homeAgent) return view;
  return (
    <>
      <div className="flex min-w-0 flex-1 flex-col">{view}</div>
      {visible && <SessionSide session={session} />}
    </>
  );
}
