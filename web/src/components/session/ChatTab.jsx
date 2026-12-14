import { useState } from 'react';
import { api } from '../../lib/api.js';
import { toastError } from '../../lib/toast.js';
import { useT } from '../../lib/i18n.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { chatModeOf } from '../../lib/chatMode.js';
import { usePrefs, termViewFrom } from '../../lib/prefs.js';
import ChatPane from '../ChatPane.jsx';
import { ChatFooter } from '../Composer.jsx';
import TermControls from '../TermControls.jsx';
import { FolderRefused } from '../permissions/Folders.jsx';
import { Button } from '../ui/button.jsx';
import { ListenerChips } from './Listeners.jsx';
import ProgressStrip from './ProgressStrip.jsx';
import SessionHeader from './SessionHeader.jsx';

// The chat has its own light/dark (per session, "follow app" by default); the composer under it must wear the SAME
// theme, otherwise a dark transcript sits on a light footer. `data-theme` re-resolves every app token for the
// subtree (custom properties inherit), and `contents` keeps the layout untouched.
function ChatThemeScope({ sessionId, children }) {
  const prefs = usePrefs();
  const theme = termViewFrom(prefs, sessionId).theme;
  return (
    <div data-theme={theme} data-chat-theme-scope className="contents">
      {children}
    </div>
  );
}

// Archived sessions are a read-only peek — swap the live composer for a banner
// so the user can't type into a session that won't respond, with a one-click
// restore.
function ArchivedFooter({ session }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    setBusy(true);
    try {
      await api.patch(`/sessions/${session.id}`, { archived: false });
    } catch (e) {
      toastError(t('rail.couldntRestore', { msg: e?.message || e }));
      setBusy(false);
    }
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-3 border-t border-hair bg-panel px-4 py-3">
      <span className="min-w-0 flex-1 basis-52 text-[12px] text-fgdim">
        {t('rail.sessionArchivedReadonly')}
      </span>
      <Button variant="primary" onClick={restore} disabled={busy} className="ms-auto">
        {busy ? t('rail.restoring') : t('rail.restoreSession')}
      </Button>
    </div>
  );
}

/**
 * UX1 — the agent's home chat, embedded as the **Home** tab of the agent surface.
 * The same transcript and composer a session has, minus the session chrome (no
 * tab bar, no "claude-code" terminal header): this is a DM with the agent, not a
 * job. It is no longer reachable as a rail row — the surface owns it.
 */
export function AgentHomeChat({ session, events, loading, agent, onOpenSession }) {
  const isDesktop = useIsDesktop();
  return (
    <div data-agent-home={agent.slug} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-end gap-1.5 border-b border-hair px-3.5 py-1">
        <TermControls session={session} />
      </div>
      <ProgressStrip progress={session.progress} />
      <ListenerChips session={session} />
      <ChatPane
        sessionId={session.id}
        events={events}
        loading={loading}
        working={session.claude?.state === 'working'}
        awaiting={session.claude?.state === 'awaiting-input'}
        action={session.action}
        mode={chatModeOf(session, isDesktop)}
      />
      <FolderRefused session={session} />
      <ChatThemeScope sessionId={session.id}>
        {session.archived ? <ArchivedFooter session={session} /> : <ChatFooter session={session} />}
      </ChatThemeScope>
    </div>
  );
}

export default function ChatTab({ session, events, loading, onEdit, onArchive, onRestore, setAddTabOpen }) {
  const isDesktop = useIsDesktop();
  return (
    <>
      <SessionHeader session={session} onEdit={onEdit} onArchive={onArchive} onRestore={onRestore} setAddTabOpen={setAddTabOpen} />
      <ProgressStrip progress={session.progress} />
      <ListenerChips session={session} />
      <ChatPane
        sessionId={session.id}
        events={events}
        loading={loading}
        working={session.claude?.state === 'working'}
        awaiting={session.claude?.state === 'awaiting-input'}
        action={session.action}
        mode={chatModeOf(session, isDesktop)}
      />
      <FolderRefused session={session} />
      <ChatThemeScope sessionId={session.id}>
        {session.archived ? <ArchivedFooter session={session} /> : <ChatFooter session={session} />}
      </ChatThemeScope>
    </>
  );
}
