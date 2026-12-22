import ChangesTab from '../ChangesTab.jsx';
import ProjectView from '../project/ProjectView.jsx';
import { SubagentView } from '../side/SubAgents.jsx';
import ChatTab, { AgentHomeChat } from './ChatTab.jsx';
import ContentTab from './ContentTab.jsx';
import UrlTab from './UrlTab.jsx';

// `place`: 'main' | 'side' | 'hidden'. `live`: the human can see it now, as the open tab or beside the chat.
export default function TabBody({ tab, place, live, reloads, visible, session, homeAgent, events, chatLoading, onOpenSession, onOpenTab }) {
  if (tab.type === 'session') {
    if (!visible) return null;
    return homeAgent ? (
      <AgentHomeChat session={session} agent={homeAgent} events={events} loading={chatLoading} onOpenSession={onOpenSession} />
    ) : (
      <ChatTab session={session} events={events} loading={chatLoading} />
    );
  }
  if (tab.type === 'changes') return <ChangesTab key={session.id} session={session} active={live} side={place === 'side'} onOpenTab={onOpenTab} />;
  if (tab.type === 'orchestration') return <ProjectView session={session} active={live} narrow={place === 'side'} />;
  if (tab.type === 'subagent') return <SubagentView session={session} tab={tab} />;
  if (tab.type === 'url') return <UrlTab tab={tab} active={reloads} session={session} />;
  return <ContentTab tab={tab} />;
}
