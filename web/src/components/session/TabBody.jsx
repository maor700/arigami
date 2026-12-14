import ChangesTab from '../ChangesTab.jsx';
import OrchestrationTab from '../OrchestrationTab.jsx';
import ChatTab, { AgentHomeChat } from './ChatTab.jsx';
import ContentTab from './ContentTab.jsx';
import UrlTab from './UrlTab.jsx';

// `live`: the tab the human is looking at — active, in a session that is shown.
export default function TabBody({ tab, live, visible, session, homeAgent, events, chatLoading, onOpenSession, onEdit, onArchive, onRestore, setAddTabOpen }) {
  if (tab.type === 'session') {
    if (!visible) return null;
    return homeAgent ? (
      <AgentHomeChat session={session} agent={homeAgent} events={events} loading={chatLoading} onOpenSession={onOpenSession} />
    ) : (
      <ChatTab session={session} events={events} loading={chatLoading} onEdit={onEdit} onArchive={onArchive} onRestore={onRestore} setAddTabOpen={setAddTabOpen} />
    );
  }
  if (tab.type === 'changes') return <ChangesTab key={session.id} session={session} active={live} />;
  if (tab.type === 'orchestration') return <OrchestrationTab session={session} active={live} />;
  if (tab.type === 'url') return <UrlTab tab={tab} active={live} session={session} />;
  return <ContentTab tab={tab} />;
}
