// Moves the cockpit: to a session, to a tab of a session, to what a session asks. Every place that links somewhere uses these.
import { api } from './api.js';
import { CHANGES_TAB_ID, resolveTabs } from '../components/session/tabs.js';
import { pinTab, setSide } from './side.js';
import { getState, openScreenRequest, openScreenTakeover } from './store.js';
import { toastError } from './toast.js';

const send = (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail }));
export const goToSession = (id) => send('host:select-session', { id });
export const goToTab = (sessionId, tabId) => send('host:activate-tab', { sessionId, tabId });
export const chatTabOf = (session) => resolveTabs(session).find((x) => x.type === 'session')?.id;

/** A session that is not on the screen yet mounts first, and only then hears which tab to open. */
const MOUNT_MS = 60;
export function goToSessionTab(session, tabId) {
  if (getState().openSessionId === session.id) return goToTab(session.id, tabId);
  goToSession(session.id);
  setTimeout(() => goToTab(session.id, tabId), MOUNT_MS);
}

const wide = () => typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(min-width: 768px)').matches;

/** Opens one helper's conversation (server/lib/subagents.ts): beside the chat on a wide screen, as a tab on a phone. */
export async function openHelper(session, id) {
  let tab;
  try {
    tab = await api.post(`/sessions/${session.id}/tabs`, { type: 'subagent', sub: id });
  } catch (e) {
    return void toastError(e);
  }
  if (!wide()) {
    setSide({ sheet: false });
    return goToSessionTab(session, tab.id);
  }
  if (getState().openSessionId !== session.id) goToSession(session.id);
  pinTab(session.id, tab.id);
}

/** Opens the session where it waits for the owner: its machine, its changes, the helper that asks, or the end of its chat. */
export function goToRequest(session) {
  const { state, reason, subagent } = session.sessionState || {};
  // A helper the host runs asks in its own conversation. One the engine runs asks in the session's chat.
  if (subagent && (session.subagents || []).some((x) => x.id === subagent.id && !x.native)) return void openHelper(session, subagent.id);
  const request = state === 'screen' && openScreenRequest(getState(), session.id);
  if (request) return void openScreenTakeover(session.id, request.requestId);
  const github = reason === 'merge-ready' && (session.statuses || []).find((s) => s.pr);
  if (github) return void openStatus(session, github);
  if (reason === 'review' || state === 'merge') return goToSessionTab(session, CHANGES_TAB_ID);
  goToSessionTab(session, chatTabOf(session));
  setTimeout(() => {
    const chat = document.querySelector(`[data-pool-session="${CSS.escape(session.id)}"] .term.thin-scroll`);
    if (chat) chat.scrollTop = chat.scrollHeight;
  }, MOUNT_MS * 2);
}

/** Opens a published page in the tab it has, or in a new one. */
export async function openOutput(session, { title, path }) {
  const tab = (session.tabs || []).find((x) => x.url === path);
  if (tab) return goToTab(session.id, tab.id);
  try { await api.post(`/sessions/${session.id}/tabs`, { type: 'url', title, url: path }); } catch (e) { toastError(e); }
}

/** Opens the page of a status in a tab of its session. The host shows a pull request on a page of its own (normalizeTabUrl). */
export async function openStatus(session, { title, url }) {
  setSide({ sheet: false });
  const path = url.replace(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/, '/__pr/$1/$2/$3');
  let tab = (session.tabs || []).find((x) => x.url === path);
  try { tab ||= await api.post(`/sessions/${session.id}/tabs`, { type: 'url', title, url }); } catch (e) { return void toastError(e); }
  goToSessionTab(session, tab.id);
}
