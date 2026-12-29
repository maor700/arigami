import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api.js';
import { useStore } from '../../lib/store.js';
import { useIsDesktop } from '../../lib/useMedia.js';
import { CHANGES_TAB_ID, ORCH_TAB_ID } from './tabs.js';

// Which tab of the session is open, and everything that changes it: a click, the URL, the host and the window commands.
export function useActiveTab({ session, tabs, visible }) {
  const isDesktop = useIsDesktop();
  // The built-in Changes tab isn't a server tab, so its activation is local.
  const [localActive, setLocalActive] = useState(null);
  // A server-side activation (e.g. a skill opening the Changes tab via MCP) is
  // an explicit command — let it override a stale local pick.
  const prevServerActive = useRef(session.activeTabId);
  useEffect(() => {
    if (session.activeTabId !== prevServerActive.current) {
      prevServerActive.current = session.activeTabId;
      setLocalActive(null);
    }
  }, [session.activeTabId]);

  const serverActive =
    session.activeTabId && tabs.some((t) => t.id === session.activeTabId)
      ? session.activeTabId
      : tabs[0].id;
  // A local pick wins until the server activates a (real) tab again.
  const activeTabId =
    localActive && tabs.some((t) => t.id === localActive) ? localActive : serverActive;

  // Auto-focus the composer whenever the chat (session) tab is the active tab —
  // on a session switch or when the user switches to that tab. All tabs stay
  // mounted (hidden via .kept-hidden), so this is driven by the active tab, not mount.
  // Defer while the session is awaiting an answer — the permission / question
  // card grabs focus instead and hands it back here once answered. Desktop
  // only: on mobile this pops the on-screen keyboard on every session switch,
  // which is disruptive — mobile users focus the composer explicitly by tapping it.
  const chatTabId = tabs.find((t) => t.type === 'session')?.id;
  useEffect(() => {
    if (visible && isDesktop && activeTabId === chatTabId && session.claude?.state !== 'awaiting-input') {
      window.dispatchEvent(new CustomEvent('host:focus-input'));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, session.id, isDesktop, visible]);

  // ChatPane's large-diff card asks to jump to the Changes tab.
  useEffect(() => {
    const onOpen = (ev) => {
      // addressed to a session → that one; unaddressed → the visible one only
      if (ev.detail?.sessionId ? ev.detail.sessionId !== session.id : !visible) return;
      if (tabs.some((t) => t.id === CHANGES_TAB_ID)) setLocalActive(CHANGES_TAB_ID);
    };
    window.addEventListener('host:open-changes', onOpen);
    return () => window.removeEventListener('host:open-changes', onOpen);
  });

  const onActivate = (tab) => {
    if (tab.id === CHANGES_TAB_ID || tab.id === ORCH_TAB_ID) {
      setLocalActive(tab.id);
    } else {
      setLocalActive(tab.id);
      if (tab.id !== session.activeTabId) {
        api.post(`/sessions/${session.id}/activate-tab`, { tabId: tab.id }).catch(() => {});
      }
    }
  };

  // A search hit opens on the chat, whatever tab the session was left on.
  const { chatJump } = useStore();
  useEffect(() => {
    if (chatJump?.sessionId === session.id && chatTabId && activeTabId !== chatTabId) onActivate({ id: chatTabId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatJump, session.id]);

  // URL ↔ active tab. The hash carries `#/session/<id>/tab/<tabId>` so a
  // refresh (or shared link) lands on the same tab. replaceState only — tab
  // switches shouldn't pile up history entries.
  useEffect(() => {
    const applyHashTab = () => {
      const m = /^#\/session\/([^/]+)\/tab\/(.+)$/.exec(window.location.hash || '');
      if (!m || decodeURIComponent(m[1]) !== session.id) return;
      const tid = decodeURIComponent(m[2]);
      if (tid !== activeTabId && tabs.some((t) => t.id === tid)) onActivate({ id: tid });
    };
    applyHashTab();
    window.addEventListener('hashchange', applyHashTab);
    return () => window.removeEventListener('hashchange', applyHashTab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);
  useEffect(() => {
    if (!visible) return;
    const base = `#/session/${encodeURIComponent(session.id)}`;
    const cur = window.location.hash || '';
    if (cur !== base && !cur.startsWith(`${base}/tab/`)) return; // another view owns the URL
    const want =
      activeTabId === chatTabId ? base : `${base}/tab/${encodeURIComponent(activeTabId)}`;
    if (cur !== want) {
      try { window.history.replaceState(window.history.state, '', want); } catch { /* very old engines */ }
    }
  }, [activeTabId, session.id, chatTabId, visible]);

  // Command bus → tab activation (voice: "open the changes tab", "go to terminal").
  // The command handler dispatches a window event after selecting this session;
  // route it through onActivate so local (Changes) and server tabs both work.
  useEffect(() => {
    const onCmd = (e) => {
      if (e.detail?.sessionId ? e.detail.sessionId !== session.id : !visible) return;
      if (e.detail?.tabId) onActivate({ id: e.detail.tabId });
    };
    window.addEventListener('host:activate-tab', onCmd);
    return () => window.removeEventListener('host:activate-tab', onCmd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, session.activeTabId, visible]);

  return { activeTabId, onActivate };
}
