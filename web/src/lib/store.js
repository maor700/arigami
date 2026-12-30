// Sessions store: single WS connection (auto-reconnect with backoff) + REST
// snapshots. No optimistic updates — the server echoes every mutation via WS.
import { useSyncExternalStore } from 'react';
import { clearShellSignInGuard } from './shell.js';
import { api, setUnauthorizedHandler } from './api.js';
import { mergeChatEvents, prependChatEvents, appendChatEvents, foldSetupUpdates } from './chat-merge.js';
import { confirmDialog } from './confirm.js';
import { setDefaultEngine, setCodexTransport, engineLabel } from './engines.js';
import { toast, toastError } from './toast.js';
import { t } from './i18n.js';
import { sessionLabel } from '../components/ui.jsx';
import { applyState, explanationsKey, inflateFrame, nextCursor, planGapFill, stateChatGap, wsQuery, lastSeq, WIRE } from './resume.js';
import { needsHuman, subscribeGrants } from './vault-grants.js';
import { createBell } from './attention.js';
import { needsOwner } from '../components/session-state/look.js';

const DRAFTS_KEY = 'arigami.drafts';
/** Load the page again and keep the text of the unsent messages. An attachment cannot be kept, so the person decides. */
export async function reloadKeepingDrafts() {
  const files = Object.values(state.drafts).some((d) => d.attachments?.length);
  if (files && !(await confirmDialog({ title: t('chrome.reload.filesTitle'), body: t('chrome.reload.filesBody'), confirmLabel: t('chrome.reload.ok'), cancelLabel: t('chrome.reload.cancel') }))) return;
  const drafts = Object.fromEntries(Object.entries(state.drafts).filter(([, d]) => d.text).map(([id, d]) => [id, { text: d.text, attachments: [] }]));
  try { sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts)); } catch { /* storage is off */ }
  window.location.reload();
}
function takeSavedDrafts() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(DRAFTS_KEY) || '{}');
    sessionStorage.removeItem(DRAFTS_KEY);
    return saved;
  } catch { return {}; }
}

let state = {
  sessions: [], // includes archived (REST snapshot merges them in)
  folders: [], // rail folders (session.folderId points here)
  sections: [], // the sections of the list, in their order (server/sections.ts)
  states: [], // how the session states look, and the owner's own ones (components/session-state)
  agents: [], // A1: the team (GET /__api/agents; 'agents-updated' over WS)
  listeners: [], // deterministic pollers armed by sessions (PR watches etc.)
  triggers: [], // standing trigger rules (Linear-filter producers)
  pending: [], // Pending-tasks queue (ordered = autoplay execution order)
  queue: { autoplay: false, maxConcurrent: 3 }, // queue policy
  chats: {}, // sessionId -> [normalized chat events]
  chatLoaded: {}, // sessionId -> true once rehydrated over REST
  capsFull: {}, // sessionId -> {rev, caps}: full claude.capabilities (list payloads carry a slim form)
  explanations: {}, // RESUME: sessionId -> {key, data}: changesExplanations fetched for the open session (wire v2 carries stamps)
  chatStale: {}, // RESUME: sessionId -> seq: a loaded chat a reconnect has not gap-filled yet (filled from that seq on open)
  chatJump: null, // {sessionId, seq, ready}: the message a search hit opens; the chat takes it once the message is on screen
  openSessionId: null, // RESUME: the session on screen — a reconnect refills its chat first
  drafts: takeSavedDrafts(), // sessionId -> unsent composer draft {text, attachments}
  lastSent: {}, // sessionId -> the draft most recently sent (for Esc-restore)
  conn: 'connecting', // 'open' | 'connecting' | 'down'
  reconnecting: false, // CHATWS: 'connecting' after a link that was once up (→ "reconnecting…" pill)
  // RESUME: the socket is open again but what is on screen is not caught up yet
  // (state replay + the open chat's gap), or a wake probe is taking long — the
  // pill keeps saying "reconnecting…" until it is honest to stop.
  syncing: false,
  config: null, // GET /__api/config result (null until loaded / failed)
  // C1 auth: undefined = not yet checked, null = signed out (Login screen),
  // object = GET /__api/auth/me ({user, principal, isAdmin, authMode, hasAdmin, oidc}).
  auth: undefined,
  authInfo: null, // {authMode, hasAdmin, oidc} — known even when signed out
  wizardTick: 0, // B3: bumps on every onboarding.step bus event (Wizard.jsx re-reads)
  setupTick: 0, // S2: bumps on every setup.* bus event (Connections card / Setup re-read)
  // RES1: the supervisor's health map (sessionId → {state, reason, dot, since})
  // and the aggregated "waiting for you" queue. Both arrive as a `health` bus event
  // whenever they change; `loadHealth()` is the initial snapshot.
  health: {},
  waiting: [],
  // EXT: the installed extensions (GET /__api/extensions; 'extensions-updated'
  // over WS). The Settings page, the "+" tab popover, the composer's ext slash
  // commands and the tab bridge's permission checks all read this one list.
  extensions: [],
  extApiVersion: 1,
  usage: null, // GET /__api/usage — subscription 5h/7d windows (null until loaded)
  accounts: null, // GET /__api/accounts — { activeId, accounts:[…] } (null until loaded)
  accountUsage: {}, // accountId -> usage snapshot (from 'account-usage' broadcasts)
  // Shared desktop UI state — one source of truth for the chat card, the
  // machine card of the side and the enlarge modal (they all show the SAME VNC
  // connection, see useScreenConnection.js):
  //   controlRequestId — the screen-request the human "took over" (the
  //     interactive modal is open for it, auto-snapshots paused); null = no
  //     takeover in progress. Keyed by request so a stale takeover never
  //     leaks into the next request.
  //   modal — the interactive ScreenModal: false = closed; {} = the plain
  //     global view (rail icon); {sessionId, requestId} = opened by "Take
  //     over" on a request_screen card, so the modal shows Done / Cancel.
  screen: { controlRequestId: null, modal: false },
  // sessionId → {open, hidden, at}: the session's own browser (GET /screen/status once, then 'browser' over WS).
  browsers: {},
  // The session whose machine card is in sight: its small floating view would show the same picture twice.
  machineSeen: null,
  floatClosed: {}, // sessionId → true: the owner closed the floating view of this session's browser
  // The shared desktop's lease (server/lib/shared-desktop.ts): who holds it, who waits, whether the owner is on it.
  // GET /__api/shared-desktop once, then 'shared-desktop' over WS. null = not loaded.
  sharedDesktop: null,
};

const listeners = new Set();

function setState(patch) {
  state = { ...state, ...patch };
  detectAttention();
  for (const fn of listeners) fn();
}
// VAULT4: a grant given, revoked or failed changes who needs the human — recompute without waiting for a session update
subscribeGrants(() => setState({}));

/* ---------------- what rings ---------------------------------------------- */
// Who waits for the owner is needsOwner (session-state/look.js), with one exception that only this tab knows.
// VAULT4: a vault card that this tab's grant is about to fill needs nobody, so it must not interrupt.
export const interruptsOwner = (s) =>
  needsOwner(s) && !(s.sessionState.reason === 'vault' && s.credentialRequest && !needsHuman(s.id, s.credentialRequest));

const ring = createBell(interruptsOwner);
let onAttention = null; // called once for each new request, with the session
export function setAttentionHandler(fn) {
  onAttention = fn;
}
function detectAttention() {
  for (const s of ring(state.sessions)) {
    try {
      onAttention?.(s);
    } catch {
      /* never let a beep break the store */
    }
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const getState = () => state;

export function useStore() {
  return useSyncExternalStore(subscribe, getState, getState);
}

/** One value of the store: the component redraws only when that value changes. `pick` must return the same reference for the same state. */
export function useStoreValue(pick) {
  const get = () => pick(state);
  return useSyncExternalStore(subscribe, get, get);
}

// Per-session composer draft — survives switching away and back to a session.
export function getDraft(sessionId) {
  return state.drafts[sessionId] || { text: '', attachments: [] };
}

export function setDraft(sessionId, patch) {
  if (!sessionId) return;
  const cur = getDraft(sessionId);
  setState({ drafts: { ...state.drafts, [sessionId]: { ...cur, ...patch } } });
}

export function clearDraft(sessionId) {
  if (!sessionId) return;
  const next = { ...state.drafts };
  delete next[sessionId];
  setState({ drafts: next });
}

// The draft that was in flight when the user last hit Send — kept so an
// interrupt can hand it back to the composer for editing/resending.
export function setLastSent(sessionId, draft) {
  if (!sessionId) return;
  setState({ lastSent: { ...state.lastSent, [sessionId]: draft } });
}

// Stop a session's running turn and, if it had an in-flight prompt, restore
// it to that session's draft so the composer isn't left empty after Esc/■.
// Confirm-then-restart a session's agent process in place (worktree/chat/metadata
// survive; MCP connections are re-established). Shared by the rail row menu and
// the terminal-header gear menu. Completion is announced by upsertSession when
// claude.state leaves 'restarting'.
export async function restartSession(session) {
  if (!session?.id) return;
  const ok = await confirmDialog({
    title: t('rail.restartConfirmTitle'),
    body: t('rail.restartConfirmBody', { engine: engineLabel(session.engine), name: sessionLabel(session) }),
    confirmLabel: t('rail.restartConfirm'),
  });
  if (ok) await api.post(`/sessions/${session.id}/restart`).catch((e) => toastError(t('rail.restartFailed', { error: e.message || e })));
}

// Confirm-then-clear: drops the agent conversation and starts fresh in the
// SAME tab (worktree/metadata/chat log survive — only the model's memory of
// the conversation resets, same as this tab becoming a brand new session).
export async function clearSessionConversation(session) {
  if (!session?.id) return;
  const ok = await confirmDialog({
    title: t('rail.clearConfirmTitle'),
    body: t('rail.clearConfirmBody', { engine: engineLabel(session.engine), name: sessionLabel(session) }),
    confirmLabel: t('rail.clearConfirm'),
  });
  if (ok) await api.post(`/sessions/${session.id}/clear`).catch((e) => toastError(t('rail.clearFailed', { error: e.message || e })));
}

// SIMPLE1: per-session chat presentation ('simple' | 'full'). Stored in
// session.metadata.chatMode so the host can read it on the next turn (it
// injects the brevity rule while 'simple'). Optimistic: the local copy flips at
// once, the server's session-updated broadcast confirms it.
export async function setChatMode(session, mode) {
  if (!session?.id || (mode !== 'simple' && mode !== 'full')) return;
  setState({
    sessions: state.sessions.map((s) =>
      s.id === session.id ? { ...s, metadata: { ...(s.metadata || {}), chatMode: mode } } : s
    ),
  });
  await api.patch(`/sessions/${session.id}`, { metadata: { chatMode: mode } }).catch((e) => toastError(e));
}

export async function interruptSession(sessionId) {
  if (!sessionId) return;
  try { window.dispatchEvent(new CustomEvent('host:interrupt', { detail: { sessionId } })); } catch { /* no DOM */ }
  await api.post(`/sessions/${sessionId}/interrupt`).catch(() => {});
  const last = state.lastSent[sessionId];
  if (last) {
    setDraft(sessionId, last);
    setState({ lastSent: { ...state.lastSent, [sessionId]: null } });
    window.dispatchEvent(new CustomEvent('host:draft-restored', { detail: { sessionId } }));
  }
}

/* ---------------- session mutations (driven by WS / REST snapshots) ------- */

function upsertSession(session) {
  if (!session || !session.id) return;
  const exists = state.sessions.some((s) => s.id === session.id);
  // Restart completion signal: the server holds claude.state at 'restarting'
  // until the respawned proc's handshake replies. Announce the transition here
  // so it fires no matter where the restart came from (rail, header, MCP).
  const prev = state.sessions.find((s) => s.id === session.id);
  if (prev?.claude?.state === 'restarting' && session.claude?.state && session.claude.state !== 'restarting') {
    if (session.claude.state === 'dead') toastError(`${sessionLabel(session)} failed to restart`);
    else toast(`${sessionLabel(session)} restarted — MCP connections re-established`);
  }
  setState({
    sessions: exists
      ? state.sessions.map((s) => (s.id === session.id ? { ...s, ...session } : s))
      : [...state.sessions, session],
  });
}

function removeSession(id) {
  if (!id) return;
  setState({
    sessions: state.sessions.filter((s) => s.id !== id),
    listeners: state.listeners.filter((l) => l.sessionId !== id),
  });
}

/* ---------------- listeners (driven by WS) ------------------------------- */

function upsertListener(listener) {
  if (!listener || !listener.id) return;
  const exists = state.listeners.some((l) => l.id === listener.id);
  setState({
    listeners: exists
      ? state.listeners.map((l) => (l.id === listener.id ? { ...l, ...listener } : l))
      : [...state.listeners, listener],
  });
}

function removeListener(id) {
  if (!id) return;
  setState({ listeners: state.listeners.filter((l) => l.id !== id) });
}

// Selector: live listeners for a session (hide stopped ones from the chips).
export function listenersForSession(s, sessionId) {
  return (s.listeners || []).filter((l) => l.sessionId === sessionId && l.status !== 'stopped');
}

function patchSession(id, patch) {
  setState({
    sessions: state.sessions.map((s) =>
      s.id === id ? (typeof patch === 'function' ? patch(s) : { ...s, ...patch }) : s,
    ),
  });
}

function mergeSnapshot(list) {
  if (!Array.isArray(list)) return;
  const byId = new Map(state.sessions.map((s) => [s.id, s]));
  for (const s of list) {
    if (s && s.id) byId.set(s.id, { ...(byId.get(s.id) || {}), ...s });
  }
  setState({ sessions: [...byId.values()] });
}

// The `state` replay: full (v2: everything incl. archived; legacy: keep the
// archived sessions it did not mention) or, on a resumed link, a delta.
function replaceSnapshot(msg) {
  const r = applyState(state.sessions, msg);
  if (r.sessions !== state.sessions) setState({ sessions: r.sessions });
  return r;
}

// Stage 1b: read-aloud (lib/speak.js) watches every appended chat event through this one hook.
let chatTap = null;
export function setChatTap(fn) { chatTap = typeof fn === 'function' ? fn : null; }

function appendChat(sessionId, event) {
  if (!sessionId || !event) return;
  if (event.kind === 'rewind') return void rewindChat(sessionId, event);
  try { chatTap?.(sessionId, event); } catch { /* a listener must never break the chat */ }
  const cur = state.chats[sessionId] || [];
  // A permission request arrives both as a chat event and as its own WS
  // broadcast — render it once.
  if (event.kind === 'permission-request' && cur.some((e) => e.kind === 'permission-request' && e.requestId === event.requestId)) return;
  // A permission answer patches the original card in place instead of
  // appending a second (unrendered) event — without this, a request the
  // server resolved on its own (timeout, or the process dying) leaves the
  // card showing live Allow/Deny buttons forever.
  if (event.kind === 'permission-answer') {
    let next = cur;
    const idx = cur.findIndex((e) => e.kind === 'permission-request' && e.requestId === event.requestId);
    if (idx !== -1 && cur[idx].answered == null) {
      next = [...next];
      next[idx] = { ...next[idx], answered: event.behavior, answeredMessage: event.message };
    }
    // CHAT1: a "Question for you" card (the AskUserQuestion tool-use) settles
    // too — with the picks the host echoed, so the other tab/device shows the
    // same answered card, and a close without an answer (timed out, session
    // restarted) is visible instead of live buttons over nothing.
    if (event.toolUseId) {
      const ti = next.findIndex((e) => e.kind === 'tool-use' && e.toolUseId === event.toolUseId);
      if (ti !== -1 && next[ti].answered == null) {
        if (next === cur) next = [...next];
        next[ti] = { ...next[ti], answered: event.behavior, ...(event.answers ? { answers: event.answers } : {}) };
      }
    }
    if (next !== cur) setState({ chats: { ...state.chats, [sessionId]: next } });
    return;
  }
  // Same in-place-patch pattern as permission-answer, for request_screen
  // cards — this is also what tears down the live VNC connection (the card
  // stops rendering ScreenView once `answered` is set).
  if (event.kind === 'screen-request-answer') {
    const idx = cur.findIndex((e) => e.kind === 'screen-request' && e.requestId === event.requestId);
    let screen = state.screen;
    if (screen.controlRequestId === event.requestId) screen = { ...screen, controlRequestId: null };
    // Answered elsewhere (timeout, session died, another tab): the takeover
    // modal for this request loses its context — close it.
    if (screen.modal && screen.modal.requestId === event.requestId) screen = { ...screen, modal: false };
    if (idx !== -1 && cur[idx].answered == null) {
      const next = [...cur];
      next[idx] = { ...next[idx], answered: true, note: event.note, takenOver: !!event.takenOver };
      setState({ chats: { ...state.chats, [sessionId]: next }, screen });
    } else if (screen !== state.screen) setState({ screen });
    return;
  }
  // S2: `setup-update` patches the {kind:'setup'} card in place (state,
  // detail, evidence, appended narration lines) — same pattern as above.
  if (event.kind === 'setup-update') {
    const idx = cur.findIndex((e) => e.kind === 'setup' && e.requestId === event.requestId);
    if (idx === -1) return;
    const { kind: _k, requestId: _r, lines, ...patch } = event;
    const prev = cur[idx];
    const next = [...cur];
    // The host sends the card's FULL narration list on every update (F6); a
    // delta (old hosts / the dev shim) is appended. Prefix check tells them apart.
    const prevLines = prev.lines || [];
    const full = Array.isArray(lines) && lines.length >= prevLines.length && prevLines.every((l, i) => lines[i] === l);
    next[idx] = { ...prev, ...patch, ...(lines ? { lines: full ? lines : [...prevLines, ...lines] } : {}) };
    setState({ chats: { ...state.chats, [sessionId]: next }, setupTick: Date.now() });
    return;
  }
  // A1: `agent-card-update` patches the {kind:'agent-card'} card in place (cardId).
  if (event.kind === 'agent-card-update') {
    const idx = cur.findIndex((e) => e.kind === 'agent-card' && e.cardId === event.cardId);
    if (idx === -1) return;
    const { kind: _k, cardId: _c, ...patch } = event;
    const next = [...cur];
    next[idx] = { ...next[idx], ...patch };
    setState({ chats: { ...state.chats, [sessionId]: next } });
    return;
  }
  if (event.kind === 'setup') setState({ setupTick: Date.now() });
  let next;
  // Messages that the human sends during the answer come after it: they do not end it.
  const tail = cur.findLastIndex((e) => e.kind !== 'user');
  const streaming = cur[tail]?.partial ? cur[tail] : null;
  const inPlace = (e) => { const list = [...cur]; list[tail] = e; return list; };
  if (event.partial) {
    // Streaming text deltas accumulate into ONE growing message.
    next = streaming
      ? inPlace({ ...streaming, text: (streaming.text || '') + (event.text || '') })
      : [...cur, event];
  } else if (event.kind === 'assistant-text' && streaming) {
    // The persisted full message replaces the streamed partial.
    next = inPlace(event);
  } else {
    next = [...cur, event];
  }
  setState({ chats: { ...state.chats, [sessionId]: next } });
}

// S2 dev shim (lib/setup-api.js): append / patch a local-only chat event.
export function injectLocalChat(sessionId, event) {
  appendChat(sessionId, event);
}
export function patchLocalChat(sessionId, kind, requestId, patch) {
  if (kind === 'setup') appendChat(sessionId, { kind: 'setup-update', requestId, ...patch });
}

/* ---------------- REST loaders ------------------------------------------- */

export async function loadSessions() {
  try {
    const list = await api.get(`/sessions?archived=true&wire=${WIRE}`);
    const sessions = Array.isArray(list) ? list : list?.sessions;
    mergeSnapshot(sessions);
    if (!state.openSessionId) prefetchFirstChat(sessions);
  } catch {
    /* host not running — first-run state renders fine on empty */
  }
}

// Prefetch chat for the first active session so it's ready when selected
// (nothing deep-linked: App selects exactly that one).
function prefetchFirstChat(sessions) {
  if (!sessions?.length) return;
  const first = sessions
    .filter((s) => !s.archived)
    .sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9))[0];
  if (first?.id && !state.chatLoaded[first.id]) loadChat(first.id);
}

export async function loadFolders() {
  try {
    const list = await api.get('/folders');
    if (Array.isArray(list)) setState({ folders: list });
  } catch {
    /* host not running / pre-folders server */
  }
}

// Fold/unfold a rail folder. Optimistic: the round-trip (PATCH → folders-updated broadcast) made the chevron feel
// dead on a phone; flip it locally now, and put it back if the server refuses.
export function setFolderCollapsed(id, collapsed) {
  const flip = (v) => setState({ folders: state.folders.map((f) => (f.id === id ? { ...f, collapsed: v } : f)) });
  flip(collapsed);
  return api.patch(`/folders/${id}`, { collapsed }).catch(() => flip(!collapsed));
}

// A1: the team. Cheap (a directory of small JSON files); refreshed on every
// 'agents-updated' broadcast too.
export async function loadAgents() {
  try {
    const r = await api.get('/agents');
    if (Array.isArray(r?.agents)) setState({ agents: r.agents });
  } catch {
    /* pre-agents host */
  }
}

// EXT: installed extensions. Readable by any signed-in principal (the mutating
// routes are admin-only); a host from before the extension system simply 404s
// and the cockpit shows nothing extension-shaped.
export async function loadExtensions() {
  try {
    const r = await api.get('/extensions');
    setState({
      extensions: Array.isArray(r?.extensions) ? r.extensions : [],
      extApiVersion: r?.apiVersion ?? 1,
    });
  } catch {
    /* pre-extensions host */
  }
}

export async function loadConfig() {
  try {
    const cfg = await api.get('/config');
    setDefaultEngine(cfg?.effectiveDefaultEngine || cfg?.defaultEngine);
    setCodexTransport(cfg?.codexTransport);
    setState({ config: cfg || {} });
  } catch {
    setState({ config: null });
  }
}

// Subscription usage (5-hour session + 7-day week windows). Polled server-side
// and pushed via the 'usage-updated' broadcast; this is the initial snapshot.
// Accounts the host can run sessions on (multi-account switching + auto-switch).
// Initial snapshot; kept current via the 'accounts-updated' broadcast.
export async function loadAccounts() {
  try {
    setState({ accounts: await api.get('/accounts') });
  } catch {
    setState({ accounts: { activeId: null, accounts: [] } });
  }
}

// RES1: the per-session health map + the queue of things only a human can
// clear. Cheap (pure computation over live state), and pushed on every change.
export async function loadHealth() {
  try {
    const r = await api.get('/health');
    setState({
      health: Object.fromEntries((r?.sessions || []).map((row) => [row.sessionId, row])),
      waiting: r?.waiting || [],
    });
  } catch {
    /* pre-supervisor host — the rail just shows no dots */
  }
}

export async function loadUsage() {
  try {
    setState({ usage: await api.get('/usage') });
  } catch {
    setState({ usage: { available: false, reason: 'fetch-failed' } });
  }
}

// Tail-first: a short first page (the pane auto-loads earlier pages as you
// scroll up / on "load earlier"), so a 1000-row transcript opens in one hop.
const INITIAL_PAGE = 60;

/* ---------------- full capabilities (lazy) ------------------------------- */
// Session lists (REST + WS) carry claude.capabilities in a slim form
// ({slim:true, model, mcpServers, skills, counts…}) — the full handshake
// (commands/tools/agents/models, ~35KB per session) is fetched here on demand
// from GET /__api/sessions/:id and cached per session until the Claude
// process changes (new claude.sessionId) or the counts move.
function capsRev(session) {
  const c = session?.claude?.capabilities;
  return JSON.stringify([session?.claude?.sessionId, c?.version, c?.counts || null]);
}

export function fullCapabilities(session) {
  const c = session?.claude?.capabilities;
  if (!c?.slim) return c;
  const hit = state.capsFull[session.id];
  return hit && hit.rev === capsRev(session) ? hit.caps : c;
}

const capsInflight = new Set();
export async function ensureFullCapabilities(session) {
  const c = session?.claude?.capabilities;
  if (!c?.slim) return;
  const rev = capsRev(session);
  const hit = state.capsFull[session.id];
  if (hit && hit.rev === rev) return;
  const key = session.id + rev;
  if (capsInflight.has(key)) return;
  capsInflight.add(key);
  try {
    // ?fields= — just the caps; an old host ignores it and sends the whole session
    const full = await api.get(`/sessions/${session.id}?fields=claude.capabilities`);
    const caps = full?.claude?.capabilities;
    if (caps && !caps.slim) setState({ capsFull: { ...state.capsFull, [session.id]: { rev, caps } } });
  } catch {
    /* transient — the slim form still drives the panel counts */
  } finally {
    capsInflight.delete(key);
  }
}

/* ---------------- changes explanations (lazy) ---------------------------- */
// Wire v2 lists carry `changesExplained` ({mode: generatedAt}) instead of the
// explanations themselves (~40KB across a busy host, read only by the Changes
// tab of the open session). null = not loaded yet; an old host still inlines
// them, and that copy wins.
export function changesExplanationsOf(session) {
  if (!session) return {};
  if (session.changesExplanations) return session.changesExplanations;
  const key = explanationsKey(session);
  if (!key) return {};
  const hit = state.explanations[session.id];
  if (hit && hit.key === key) return hit.data;
  return hit ? hit.data : null; // a newer one is on its way — keep showing the last
}

const explInflight = new Set();
export async function ensureChangesExplanations(session) {
  if (!session?.id || session.changesExplanations) return;
  const key = explanationsKey(session);
  if (!key || state.explanations[session.id]?.key === key) return;
  const tag = session.id + key;
  if (explInflight.has(tag)) return;
  explInflight.add(tag);
  try {
    const r = await api.get(`/sessions/${session.id}?fields=changesExplanations`);
    setState({ explanations: { ...state.explanations, [session.id]: { key, data: r?.changesExplanations || {} } } });
  } catch {
    /* the tab shows no explanation; the next stamp change retries */
  } finally {
    explInflight.delete(tag);
  }
}

// CHATWS: the cockpit asks for a CLIPPED tail — every long string in an event
// (tool-result bodies above all) is cut at CLIP chars server-side and the row
// is marked {clipped:true}; the pane fetches the full row on "more" (see
// loadFullChatEvent). A working session's 150-event tail was 2–9MB unclipped.
const CLIP = 1500;
const chatInflight = new Map(); // sessionId -> the running request

export async function loadChat(sessionId) {
  if (sessionId && state.chatLoaded[sessionId] && state.chatStale[sessionId] != null) return gapFill(sessionId);
  if (!sessionId || state.chatLoaded[sessionId]) return;
  if (!chatInflight.has(sessionId)) chatInflight.set(sessionId, loadChatTail(sessionId));
  return chatInflight.get(sessionId);
}

async function loadChatTail(sessionId) {
  // chatLoaded flips only once the page has LANDED — while the request is in
  // flight the pane shows its skeleton (App: loading = !chatLoaded && no rows).
  try {
    const res = await api.get(`/sessions/${sessionId}/chat?limit=${INITIAL_PAGE}&clip=${CLIP}`);
    const events = Array.isArray(res) ? res : res?.events;
    if (Array.isArray(events)) {
      const live = state.chats[sessionId] || [];
      setState({
        chats: { ...state.chats, [sessionId]: foldSetupUpdates(mergeChatEvents(live, events)) },
        chatLoaded: { ...state.chatLoaded, [sessionId]: true },
        chatHasMore: { ...(state.chatHasMore || {}), [sessionId]: res?.hasMore ?? false },
        chatOldestSeq: { ...(state.chatOldestSeq || {}), [sessionId]: res?.oldestSeq ?? 0 },
      });
    }
  } catch {
    /* left unloaded — the next selection retries */
  } finally {
    chatInflight.delete(sessionId);
  }
}

// An edited message, or another version of one: the rows after `toSeq` are not part of the chat any more, and which rows
// take their place only the host knows. The chat is read again, and what the socket delivers meanwhile stays.
const rereading = new Map(); // sessionId -> seq of the last rewind
function rewindChat(sessionId, rewind) {
  const rows = state.chats[sessionId];
  if (rows) setState({ chats: { ...state.chats, [sessionId]: rows.filter((e) => !(e.seq > rewind.toSeq) && !e.partial) } });
  if (state.chatLoaded[sessionId]) return rereadChat(sessionId, rewind.seq);
}

async function rereadChat(sessionId, from) {
  const busy = rereading.has(sessionId);
  rereading.set(sessionId, from);
  if (busy) return;
  try {
    for (let done = null; done !== rereading.get(sessionId); ) {
      done = rereading.get(sessionId);
      const res = await api.get(`/sessions/${sessionId}/chat?limit=${INITIAL_PAGE}&clip=${CLIP}`);
      if (done !== rereading.get(sessionId)) continue;
      const newest = lastSeq(res.events);
      const { [sessionId]: _s, ...stale } = state.chatStale;
      setState({
        chats: { ...state.chats, [sessionId]: foldSetupUpdates([...res.events, ...(state.chats[sessionId] || []).filter((e) => e.partial || (e.seq > newest && e.seq > done))]) },
        chatStale: stale,
        chatHasMore: { ...(state.chatHasMore || {}), [sessionId]: res.hasMore },
        chatOldestSeq: { ...(state.chatOldestSeq || {}), [sessionId]: res.oldestSeq },
      });
    }
  } catch {
    setState({ chatStale: { ...state.chatStale, [sessionId]: from } }); // read again when the chat is opened or the link is back
  } finally {
    rereading.delete(sessionId);
  }
}

const rewindIn = (events) => (Array.isArray(events) ? events.findLast((e) => e?.kind === 'rewind') : null);

// The full (unclipped) row for one event — replaces the clipped copy in place.
const fullInflight = new Set();
export async function loadFullChatEvent(sessionId, seq) {
  if (!sessionId || !(seq > 0)) return null;
  const key = `${sessionId}:${seq}`;
  if (fullInflight.has(key)) return null;
  fullInflight.add(key);
  try {
    const ev = await api.get(`/sessions/${sessionId}/chat?seq=${seq}`);
    if (ev && ev.seq === seq) {
      const cur = state.chats[sessionId] || [];
      const idx = cur.findIndex((e) => e.seq === seq);
      if (idx > -1) {
        // Keep whatever the fold layered onto the clipped row (answered, …).
        const { clipped: _c, fullBytes: _b, ...rest } = cur[idx];
        const next = cur.slice();
        next[idx] = { ...rest, ...ev, clipped: false };
        setState({ chats: { ...state.chats, [sessionId]: next } });
      }
      return ev;
    }
  } catch {
    /* the clipped preview stays */
  } finally {
    fullInflight.delete(key);
  }
  return null;
}

const OLDER_PAGE = 200;

export async function loadOlderChat(sessionId, limit = OLDER_PAGE) {
  if (!sessionId) return false;
  const oldest = (state.chatOldestSeq || {})[sessionId];
  if (oldest == null || oldest <= 1) return false;
  try {
    const res = await api.get(`/sessions/${sessionId}/chat?limit=${limit}&before=${oldest}&clip=${CLIP}`);
    const events = Array.isArray(res) ? res : res?.events;
    if (Array.isArray(events) && events.length) {
      const live = state.chats[sessionId] || [];
      setState({
        // an OLDER page in front of what is on screen (mergeChatEvents is for
        // full snapshots — it would drop the page, see chat-merge.js)
        chats: { ...state.chats, [sessionId]: foldSetupUpdates(prependChatEvents(events, live)) },
        chatHasMore: { ...(state.chatHasMore || {}), [sessionId]: res?.hasMore ?? false },
        chatOldestSeq: { ...(state.chatOldestSeq || {}), [sessionId]: res?.oldestSeq ?? 0 },
      });
      return true;
    }
  } catch {}
  return false;
}

const BEFORE_JUMP = 40;
/** Open the chat at one message, loading back to it when it is older than what is here. ChatPane does the scrolling. */
export async function jumpToMessage(sessionId, seq) {
  const jump = { sessionId, seq, ready: false };
  setState({ chatJump: jump });
  await loadChat(sessionId);
  const oldest = (state.chatOldestSeq || {})[sessionId];
  if (oldest > seq) await loadOlderChat(sessionId, oldest - seq + BEFORE_JUMP);
  if (state.chatJump === jump) setState({ chatJump: { ...jump, ready: true } });
}
export function endChatJump() {
  if (state.chatJump) setState({ chatJump: null });
}

export function chatHasMore(sessionId) {
  return !!(state.chatHasMore || {})[sessionId];
}

// After a WS reconnect, chat events emitted while the socket was down were never
// delivered. RESUME: the OPEN chat's gap rides along with the replay (connect →
// onState); every other loaded chat is only marked stale and refilled here when
// it is opened — a phone waking up should not pay for chats nobody is looking at.
const gapInflight = new Map();
function gapFill(sid, from = state.chatStale[sid] ?? lastSeq(state.chats[sid])) {
  if (gapInflight.has(sid)) return gapInflight.get(sid);
  const p = api
    .get(`/sessions/${sid}/chat?since=${from}&clip=${CLIP}`)
    .then((res) => {
      const events = Array.isArray(res) ? res : res?.events;
      const rewind = rewindIn(events);
      if (rewind) return rewindChat(sid, rewind);
      const { [sid]: _done, ...stale } = state.chatStale;
      const patch = { chatStale: stale };
      if (Array.isArray(events) && events.length) {
        // a since-slice goes AFTER the rows it precedes; the history stays
        patch.chats = { ...state.chats, [sid]: foldSetupUpdates(appendChatEvents(state.chats[sid] || [], events)) };
      }
      setState(patch);
    })
    .catch(() => {})
    .finally(() => gapInflight.delete(sid));
  gapInflight.set(sid, p);
  return p;
}

// RESUME: App tells the store which session is on screen (selection or deep link).
export function setOpenSession(id) {
  if (state.openSessionId === (id || null)) return;
  state = { ...state, openSessionId: id || null };
  if (id) api.post(`/sessions/${id}/opened`).catch(() => {});
}

export async function answerPermission(sessionId, requestId, behavior, message) {
  await api.post(`/sessions/${sessionId}/permission/answer`, {
    requestId,
    behavior,
    ...(message ? { message } : {}),
  });
  // Mark the inline card answered locally (the request itself isn't echoed back).
  const cur = state.chats[sessionId] || [];
  setState({
    chats: {
      ...state.chats,
      [sessionId]: cur.map((e) =>
        e.kind === 'permission-request' && e.requestId === requestId
          ? { ...e, answered: behavior }
          : e,
      ),
    },
  });
}

/* ---------------- shared desktop (screen) UI state ------------------------ */

// The open (unanswered) screen-request of a session, or null. Prefers the chat
// event (has prompt/hint) and falls back to the server's session-level marker
// for sessions whose chat isn't loaded (rail badges).
export function openScreenRequest(s, sessionId) {
  if (!sessionId) return null;
  const events = s.chats[sessionId];
  if (events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === 'screen-request') return e.answered ? null : e;
    }
  }
  const session = s.sessions.find((x) => x.id === sessionId);
  const marker = session?.claude?.screenRequest;
  return marker?.requestId ? { kind: 'screen-request', ...marker } : null;
}

export function hasOpenScreenRequest(session) {
  return !!session?.claude?.screenRequest?.requestId;
}

// `open`: false, or true (plain GLOBAL view — rail icon only, no sessionId
// means the shared :99/5900 desktop; opens in Watch, view-only — pass
// {control:true} to open it already in control, e.g. "My browser" where the
// human clicked in order to drive it), or {sessionId} (a session's own
// machine — side panel "enlarge", no open request), or {sessionId,
// requestId} (Take over, same as {sessionId} plus the request context/
// Done/Cancel footer — see ScreenModal.jsx).
export async function loadSharedDesktop() {
  try {
    const r = await api.get('/shared-desktop');
    if (r?.lease) setState({ sharedDesktop: r.lease });
  } catch {
    /* an older host has no lease */
  }
}

export async function loadBrowser(sessionId) {
  try {
    const r = await api.get(`/screen/status?session=${encodeURIComponent(sessionId)}`);
    if (r?.browser) setState({ browsers: { ...state.browsers, [sessionId]: r.browser } });
  } catch {
    /* no screen on this host, or an older one */
  }
}
export function setFloatClosed(sessionId, closed) {
  setState({ floatClosed: { ...state.floatClosed, [sessionId]: closed } });
}
export function setMachineSeen(sessionId, seen) {
  const next = seen ? sessionId : state.machineSeen === sessionId ? null : state.machineSeen;
  if (next !== state.machineSeen) setState({ machineSeen: next });
}

/** The owner takes the shared desktop back from the agent holding it. */
export async function releaseSharedDesktop() {
  await api.post('/shared-desktop/release', {});
  await loadSharedDesktop();
}

export function setScreenModal(open) {
  const modal = open && typeof open === 'object' ? open : open ? {} : false;
  setState({ screen: { ...state.screen, modal } });
}

// "Take over" on a request_screen card / side panel: the human drives the
// machine in the SAME interactive modal the rail icon opens (ScreenModal),
// not inside the chat. Tell the server so the Watch-mode auto-snapshots
// pause — nothing is recorded while they type (privacy).
export function openScreenTakeover(sessionId, requestId) {
  setState({ screen: { ...state.screen, controlRequestId: requestId, modal: { sessionId, requestId } } });
  api.post(`/sessions/${sessionId}/screen-request/mode`, { requestId, mode: 'control' }).catch(() => {});
}

// Close the takeover modal WITHOUT answering: the request stays open (the
// card is still there, "Take over" reopens it) and snapshots resume.
export function closeScreenTakeover() {
  const m = state.screen.modal;
  setState({ screen: { ...state.screen, controlRequestId: null, modal: false } });
  if (m && m.requestId) {
    api.post(`/sessions/${m.sessionId}/screen-request/mode`, { requestId: m.requestId, mode: 'watch' }).catch(() => {});
  }
}

export const SCREEN_CANCEL_NOTE = 'cancelled by user';

// Cancel the request itself: resolves the tool call with takenOver:false and
// a fixed note so the agent knows the human declined rather than finished.
export function cancelScreenRequest(sessionId, requestId) {
  return answerScreenRequest(sessionId, requestId, SCREEN_CANCEL_NOTE, false);
}

export async function answerScreenRequest(sessionId, requestId, note, takenOver = false) {
  await api.post(`/sessions/${sessionId}/screen-request/answer`, {
    requestId,
    takenOver,
    ...(note ? { note } : {}),
  });
  if (state.screen.controlRequestId === requestId || state.screen.modal?.requestId === requestId) {
    setState({
      screen: {
        ...state.screen,
        controlRequestId: state.screen.controlRequestId === requestId ? null : state.screen.controlRequestId,
        modal: state.screen.modal?.requestId === requestId ? false : state.screen.modal,
      },
    });
  }
  // Mark the inline card answered locally (the request itself isn't echoed
  // back) — this is what tears down the card's live VNC connection.
  const cur = state.chats[sessionId] || [];
  setState({
    chats: {
      ...state.chats,
      [sessionId]: cur.map((e) =>
        e.kind === 'screen-request' && e.requestId === requestId
          ? { ...e, answered: true, note, takenOver }
          : e,
      ),
    },
  });
}

/* ---------------- WebSocket --------------------------------------------- */

let ws = null;
let attempts = 0;
let reconnectTimer = null;
let started = false;
let everConnected = false;

// RESUME: where the last `state` + stamped broadcasts left us ({rev, boot}) —
// handed back on reconnect so the host sends only what changed. null = unknown
// (first connect, or an old host): the host sends everything.
let cursor = null;
const canInflate = typeof DecompressionStream === 'function';

// The open chat's gap a reconnect asks the replay to carry ({sid, from}).
let resumeGap = null;

function wsUrl() {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/__ws${wsQuery(cursor, canInflate, resumeGap, CLIP)}`;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(500 * 2 ** Math.min(attempts, 5), 10000);
  attempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

// CHATWS — liveness. A backgrounded phone (or a dropped wifi) leaves a socket
// that still reports OPEN while nothing can cross it; without a probe the
// stream just stops and no `close` ever fires. The client pings the hub
// ({type:'ping'} → {type:'pong'}) whenever the link has been silent for
// PING_MS; a probe that gets no reply within PONG_TIMEOUT_MS tears the socket
// down and reconnects at once (the reconnect refetches every loaded chat from
// its last seq, so nothing emitted meanwhile is lost). Any inbound message
// counts as proof of life, so a busy stream never pays for pings.
const PING_MS = 25_000;
const PONG_TIMEOUT_MS = 8_000;
// RESUME: a reconnect costs a few KB now (cursor delta), so a wake doesn't wait
// long on a socket that may be a ghost — a false alarm is cheap.
const WAKE_PONG_TIMEOUT_MS = 1_500;
// Hidden this long → the host's heartbeat (30s rounds) has dropped the socket
// already; don't probe a ghost, reconnect at once.
const WAKE_RECONNECT_MS = 45_000;
// A wake probe still unanswered after this shows the pill (a fast pong never flashes it).
const WAKE_PILL_MS = 600;
let lastRx = 0;
let pingTimer = null;
let pongTimer = null;
// A host from before this change never answers a ping. Until the first pong
// proves support, a silent probe is NOT treated as a dead link (it would
// reconnect-loop a healthy socket); the wake path then falls back to a plain
// reconnect after a long enough time in the background.
let pongSupport = null; // null = unknown, true = seen a pong, false = probe went unanswered
// Unknown support + a silent probe is ambiguous (old host, or a dead link on
// the very first probe). Reconnect on the first two — one reconnect is cheap
// and a dead link recovers; a host that stays silent after that is old.
let silentProbes = 0;
let hiddenAt = 0;
const LONG_HIDE_MS = 30_000;

let wakePillTimer = null;
function clearWakePill() {
  if (wakePillTimer) clearTimeout(wakePillTimer);
  wakePillTimer = null;
}

function stopHeartbeat() {
  if (pingTimer) clearInterval(pingTimer);
  if (pongTimer) clearTimeout(pongTimer);
  pingTimer = pongTimer = null;
  clearWakePill();
}

function probe(timeoutMs, onSilent) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (pongTimer) return; // a probe is already out
  try {
    ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
  } catch {
    forceReconnect();
    return;
  }
  pongTimer = setTimeout(() => {
    pongTimer = null;
    if (pongSupport === true || silentProbes < 2) {
      silentProbes += 1;
      forceReconnect();
      return;
    }
    pongSupport = false; // an old host: it did not (and will not) answer
    if (onSilent) onSilent();
  }, timeoutMs);
}

function startHeartbeat() {
  stopHeartbeat();
  pingTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastRx < PING_MS) return; // traffic proves the link
    probe(PONG_TIMEOUT_MS);
  }, PING_MS);
}

// Drop the current socket (without letting its onclose schedule a delayed
// retry) and connect again right now.
function forceReconnect() {
  stopHeartbeat();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  attempts = 0;
  const old = ws;
  ws = null;
  if (old) {
    old.onopen = old.onclose = old.onerror = old.onmessage = null;
    try { old.close(); } catch { /* ignore */ }
  }
  if (state.auth === null) return; // signed out: Login will reconnect after success
  connect();
}

// The page came back: foreground tab, bfcache restore, network back, focus.
// OPEN → a short probe (a dead socket fails it and reconnects); anything else
// → reconnect immediately, skipping whatever backoff was pending.
function onWake() {
  if (!started || state.auth === null) return;
  if (typeof document !== 'undefined' && document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const hiddenFor = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (Date.now() - lastRx <= 1000) return; // just heard from the host
    if (pongSupport === false) {
      // Old host, no probe possible: after a long background stint assume
      // the worst and reconnect (cheap — the reconnect refetches the gap).
      if (hiddenFor > LONG_HIDE_MS) forceReconnect();
      return;
    }
    // RESUME: long enough away that the host has certainly dropped us — the
    // socket is a ghost; probing it only adds the probe timeout to the wait.
    if (hiddenFor > WAKE_RECONNECT_MS && Date.now() - lastRx > WAKE_RECONNECT_MS) {
      forceReconnect();
      return;
    }
    probe(WAKE_PONG_TIMEOUT_MS, () => { if (hiddenFor > LONG_HIDE_MS) forceReconnect(); });
    // the cached screen stays up; only a probe that takes a while says so
    clearWakePill();
    wakePillTimer = setTimeout(() => {
      wakePillTimer = null;
      if (pongTimer) setState({ syncing: true });
    }, WAKE_PILL_MS);
    return;
  }
  if (ws && ws.readyState === WebSocket.CONNECTING) return;
  forceReconnect();
}

function connect() {
  // RESUME: plan the chat gap now, while the link is down and nothing new can
  // land on screen: the open chat's gap is asked of the replay itself, every
  // other loaded chat is marked stale (filled when opened).
  resumeGap = null;
  if (everConnected) {
    const { now, later } = planGapFill(state.chatLoaded, state.chats, state.openSessionId);
    if (Object.keys(later).length) setState({ chatStale: { ...later, ...state.chatStale } });
    resumeGap = now[0] || null;
  }
  setState({ conn: 'connecting', reconnecting: everConnected });
  try {
    ws = new WebSocket(wsUrl());
  } catch {
    setState({ conn: 'down' });
    scheduleReconnect();
    return;
  }
  const sock = ws;
  // RESUME: frames are handled strictly in order; a gzip'd binary frame
  // inflates asynchronously, so everything behind it waits its turn.
  let rx = null;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => {
    if (sock !== ws) return;
    const reconnected = everConnected;
    everConnected = true;
    attempts = 0;
    lastRx = Date.now();
    // The cached screen never went away; the pill stays ("reconnecting…")
    // until the replay and the open chat's gap have landed — see onState.
    setState({ conn: 'open', reconnecting: false, syncing: reconnected });
    resync = reconnected ? 1 : 0;
    startHeartbeat();
    if (!state.config) loadConfig();
    // On a genuine reconnect (not the first open), the chat events emitted
    // while the socket was down come with the replay (see onState).
    // RES1: `health` only broadcasts on CHANGE, so a queue that emptied while
    // the socket was down is never re-announced — the rail would keep showing
    // a waiting badge for something already resolved until a full reload.
    if (reconnected) loadHealth();
    clearTimeout(syncGuard);
    // never let a lost replay pin the pill
    if (reconnected) syncGuard = setTimeout(() => { if (sock === ws) { resync = 0; setState({ syncing: false }); } }, 15_000);
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    stopHeartbeat();
    resync = 0;
    setState({ conn: 'down', syncing: false });
    if (state.auth === null) return; // signed out: Login will reconnect after success
    scheduleReconnect();
  };
  sock.onerror = () => {
    try {
      sock.close();
    } catch {
      /* ignore */
    }
  };
  const onText = (text) => {
    if (sock !== ws) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && typeof msg.type === 'string') {
      if (msg.type === 'pong') {
        pongSupport = true;
        silentProbes = 0;
        if (!resync && state.syncing) setState({ syncing: false }); // a wake probe answered
        return;
      }
      const boot = cursor?.boot;
      cursor = nextCursor(cursor, msg);
      if (boot && cursor?.boot && cursor.boot !== boot) window.dispatchEvent(new Event('host:restarted')); // freshPage.js
      fanoutWire(msg);
      handleEvent(msg);
    }
  };
  sock.onmessage = (e) => {
    lastRx = Date.now();
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    clearWakePill();
    if (typeof e.data === 'string' && !rx) return onText(e.data);
    const step = typeof e.data === 'string' ? () => onText(e.data) : () => inflateFrame(e.data).then(onText, () => {});
    const p = (rx || Promise.resolve()).then(step).finally(() => {
      if (rx === p) rx = null;
    });
    rx = p;
  };
}

// RESUME: the replay of a reconnect landed → wait for the open chat's gap,
// then the pill may go. Old host (no v2 state): it may omit archived sessions,
// so fetch the REST list as before.
let resync = 0; // 0 = in sync, 1 = waiting for the replay, 2 = waiting for the open chat's gap
let syncGuard = null;
let firstStateTimer = null;
let stateSeen = false;
function onState(r, msg) {
  stateSeen = true;
  clearTimeout(firstStateTimer);
  if (r.legacy) loadSessions();
  else if (!state.openSessionId) prefetchFirstChat(state.sessions);
  else if (!state.chatLoaded[state.openSessionId]) loadChat(state.openSessionId);
  if (resync !== 1) return;
  resync = 2;
  const sock = ws;
  const gap = resumeGap;
  resumeGap = null;
  const events = stateChatGap(msg, gap);
  let gapDone = null;
  const rewind = rewindIn(events);
  if (rewind) gapDone = rewindChat(gap.sid, rewind);
  else if (events) {
    const { [gap.sid]: _f, ...stale } = state.chatStale;
    setState({
      chatStale: stale,
      ...(events.length ? { chats: { ...state.chats, [gap.sid]: foldSetupUpdates(appendChatEvents(state.chats[gap.sid] || [], events)) } } : {}),
    });
  } else if (gap) gapDone = gapFill(gap.sid, gap.from); // an old host, or a gap too big to ride along
  Promise.resolve(gapDone).finally(() => {
    if (sock === ws && resync === 2) {
      resync = 0;
      clearTimeout(syncGuard);
      setState({ syncing: false });
    }
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', onWake);
  window.addEventListener('focus', onWake);
  window.addEventListener('pageshow', onWake);
  document.addEventListener('visibilitychange', onWake);
}

// EXT: a raw tap on the socket. The store's own `handleEvent` only knows the
// event types the cockpit renders; an extension tab may subscribe to others
// (`ext:<name>`), so the bridge needs the messages BEFORE that switch narrows
// them. Read-only — a tap never mutates state, and one that throws must not
// stop the store from handling the same message.
const wireTaps = new Set();

export function onWireEvent(fn) {
  wireTaps.add(fn);
  return () => wireTaps.delete(fn);
}

function fanoutWire(msg) {
  if (!wireTaps.size) return;
  for (const fn of wireTaps) {
    try { fn(msg); } catch { /* a tab's bug is not the store's problem */ }
  }
}

// C1 — who am I? 401 → Login screen; anything else (auth off, cookie, bearer)
// → the normal boot. Called once at start and again after a successful login.
export async function loadAuth() {
  try {
    const me = await fetch('/__api/auth/me', { headers: { accept: 'application/json' } });
    let body = null;
    try { body = await me.json(); } catch { /* ignore */ }
    if (me.status === 401) {
      setState({ auth: null, authInfo: body ? { authMode: body.authMode, hasAdmin: body.hasAdmin, oidc: body.oidc } : null });
      return null;
    }
    if (!me.ok) throw new Error(`HTTP ${me.status}`);
    setState({ auth: body, authInfo: { authMode: body.authMode, hasAdmin: body.hasAdmin, oidc: body.oidc } });
    // A session exists, so the desktop shell's automatic sign-in (if that is
    // what produced it) worked — arm it again for the next time the cookie
    // dies. Without this the latch is per tab and a second import in the same
    // window lands on the pairing screen with no automatic retry.
    clearShellSignInGuard();
    return body;
  } catch {
    // Host unreachable: leave auth unknown; the ws banner reports "offline".
    setState({ auth: state.auth === undefined ? undefined : state.auth });
    return state.auth ?? null;
  }
}

function bootLoads() {
  loadConfig();
  // RESUME: the sessions come with the socket's `state` replay (archived
  // included) — no second copy over REST. Only if no replay shows up (a proxy
  // that eats WebSockets, an unreachable socket) does the REST list fill in.
  // A socket that is open but slow (a phone on a bad link) gets longer before
  // the list is fetched a second time.
  clearTimeout(firstStateTimer);
  const fallback = (ms) => {
    firstStateTimer = setTimeout(() => {
      if (stateSeen) return;
      if (state.conn === 'open' && ms < 10_000) return fallback(10_000);
      loadSessions();
    }, ms);
  };
  fallback(4000);
  loadFolders();
  loadAgents();
  loadExtensions();
  loadUsage();
  loadAccounts();
  loadHealth();
  connect();
}

// After Login succeeded (pairing or OIDC return): fetch /me, then boot.
export async function afterLogin() {
  const me = await loadAuth();
  if (me) bootLoads();
  return me;
}

export function signOut() {
  setState({ auth: null });
  try { ws?.close(); } catch { /* ignore */ }
}

export async function startStore() {
  if (started) return;
  started = true;
  setUnauthorizedHandler(() => {
    if (state.auth !== null) signOut();
  });
  // Optimistic boot: fire the auth probe AND the boot loads in parallel instead
  // of serialising them (one extra RTT hurt on phones over a tailnet). If the
  // probe comes back 401 the boot fetches 401 too → setUnauthorizedHandler →
  // signOut() → Login takes over; ws.onclose sees auth === null and stays quiet.
  const authP = loadAuth();
  bootLoads();
  const me = await authP;
  if (me === null && state.auth === null) {
    try { ws?.close(); } catch { /* ignore */ }
  }
}

/* ---------------- event routing ------------------------------------------ */

function handleEvent(msg) {
  const { type } = msg;
  const payload = msg.payload !== undefined ? msg.payload : msg;

  // Granular events may be namespaced 'chat:<sessionId>' — or carry sessionId.
  let kind = type;
  let sid = msg.sessionId || msg.session_id || payload?.sessionId || payload?.session_id;
  const colon = type.indexOf(':');
  if (colon > -1) {
    kind = type.slice(0, colon);
    sid = type.slice(colon + 1) || sid;
  }

  switch (kind) {
    case 'onboarding.step':
      setState({ wizardTick: Date.now() });
      break;
    case 'setup.requested':
    case 'setup.completed':
    case 'setup.skipped':
    case 'setup.changed':
    case 'setup':
      setState({ setupTick: Date.now() });
      loadConfig(); // voiceProviders (1a) rides on /config — a key pasted just now gates the voice buttons
      return;
    case 'state':
      onState(replaceSnapshot(msg.sessions ? msg : payload), msg.sessions ? msg : payload);
      if (Array.isArray(msg.folders ?? payload?.folders))
        setState({ folders: msg.folders ?? payload.folders });
      if (Array.isArray(msg.sections ?? payload?.sections))
        setState({ sections: msg.sections ?? payload.sections });
      if (Array.isArray(msg.states ?? payload?.states))
        setState({ states: msg.states ?? payload.states });
      if (Array.isArray(msg.listeners ?? payload?.listeners))
        setState({ listeners: msg.listeners ?? payload.listeners });
      if (Array.isArray(msg.triggers ?? payload?.triggers))
        setState({ triggers: msg.triggers ?? payload.triggers });
      if (Array.isArray(msg.pending ?? payload?.pending))
        setState({ pending: msg.pending ?? payload.pending });
      if (msg.queue ?? payload?.queue) setState({ queue: msg.queue ?? payload.queue });
      return;
    case 'sections-updated':
      if (Array.isArray(msg.sections ?? payload?.sections)) setState({ sections: msg.sections ?? payload.sections });
      return;
    case 'states':
      if (Array.isArray(msg.states ?? payload?.states)) setState({ states: msg.states ?? payload.states });
      return;
    case 'triggers':
      if (Array.isArray(msg.triggers ?? payload?.triggers))
        setState({ triggers: msg.triggers ?? payload.triggers });
      return;
    case 'pending':
      if (Array.isArray(msg.pending ?? payload?.pending))
        setState({ pending: msg.pending ?? payload.pending });
      if (msg.queue ?? payload?.queue) setState({ queue: msg.queue ?? payload.queue });
      return;
    case 'listener-updated':
      upsertListener(payload?.listener ?? payload);
      return;
    case 'listener-deleted':
      removeListener(typeof payload === 'string' ? payload : payload?.id);
      return;
    case 'session-created':
    case 'session-updated':
      upsertSession(payload?.session ?? payload);
      return;
    case 'folder-created':
    case 'folder-updated': {
      const folder = payload?.folder ?? payload;
      if (!folder?.id) return;
      const exists = state.folders.some((f) => f.id === folder.id);
      setState({
        folders: exists
          ? state.folders.map((f) => (f.id === folder.id ? { ...f, ...folder } : f))
          : [...state.folders, folder],
      });
      return;
    }
    case 'folder-deleted': {
      const id = typeof payload === 'string' ? payload : payload?.id;
      setState({ folders: state.folders.filter((f) => f.id !== id) });
      return;
    }
    case 'folders-updated':
      if (Array.isArray(msg.folders ?? payload?.folders))
        setState({ folders: msg.folders ?? payload.folders });
      return;
    case 'extensions-updated':
      if (Array.isArray(msg.extensions ?? payload?.extensions))
        setState({ extensions: msg.extensions ?? payload.extensions });
      else loadExtensions();
      return;
    case 'agents-updated':
      if (Array.isArray(msg.agents ?? payload?.agents)) setState({ agents: msg.agents ?? payload.agents });
      else loadAgents();
      return;
    case 'session-deleted': {
      const id =
        typeof payload === 'string' ? payload : payload?.id ?? payload?.sessionId ?? sid;
      removeSession(id);
      return;
    }
    case 'tab-created':
    case 'tab-updated':
    case 'tab-deleted':
    case 'tab-activated':
    case 'tab-closed':
      handleTabEvent(kind, payload, sid);
      return;
    case 'chat':
      appendChat(sid, payload?.event ?? payload);
      return;
    case 'permission-request': {
      const req = payload?.request ?? payload ?? {};
      appendChat(sid, { kind: 'permission-request', ts: Date.now(), ...req });
      return;
    }
    case 'action': {
      const action =
        payload && payload.action !== undefined
          ? payload.action
          : payload && (payload.prompt || payload.buttons)
            ? payload
            : null;
      patchSession(sid, { action });
      return;
    }
    case 'usage-updated':
      setState({ usage: msg.usage ?? payload?.usage ?? null });
      return;
    case 'accounts-updated':
      setState({ accounts: msg.accounts ?? payload?.accounts ?? null });
      return;
    case 'account-usage': {
      const accountId = msg.accountId ?? payload?.accountId;
      if (accountId)
        setState({ accountUsage: { ...state.accountUsage, [accountId]: msg.usage ?? payload?.usage ?? null } });
      return;
    }
    case 'progress': {
      const progress =
        payload && payload.progress !== undefined
          ? payload.progress
          : payload && payload.steps
            ? payload
            : null;
      patchSession(sid, { progress });
      return;
    }
    case 'shared-desktop': {
      const lease = msg.lease ?? payload?.lease;
      if (lease) setState({ sharedDesktop: lease });
      return;
    }
    case 'browser': {
      const b = msg.browser ?? payload?.browser;
      if (sid && b) setState({ browsers: { ...state.browsers, [sid]: b } });
      return;
    }
    case 'health': {
      // RES1: one event carries both the map and the queue, and only fires when
      // something the cockpit renders actually changed.
      const rows = msg.health ?? payload?.health;
      if (Array.isArray(rows)) setState({ health: Object.fromEntries(rows.map((r) => [r.sessionId, r])) });
      const w = msg.waiting ?? payload?.waiting;
      if (Array.isArray(w)) setState({ waiting: w });
      return;
    }
    case 'host': {
      // host-control.ts lifecycle events (restart/upgrade). Keep the latest one
      // in state.hostEvent for the Settings card; a restart also flips the
      // connection banner via ws.onclose shortly after.
      const ev = payload?.event || payload;
      if (ev?.kind) setState({ hostEvent: { ...ev, at: Date.now() } });
      // UPD1: the `claude` CLI updater's outcome — one line, wherever you are.
      // A first-boot / first-use install (reason 'install', server/lib/engine-install.ts) says so in its own words.
      if (ev?.reason === 'install' && /^(claude|codex)-update-(started|done|failed)$/.test(ev.kind)) {
        const [engine, , phase] = ev.kind.split('-');
        const key = `host.install.${phase}`;
        const name = engine === 'codex' ? 'Codex CLI' : 'Claude Code';
        if (phase === 'failed') toastError(t(key, { name, error: ev.error || '?' }));
        else toast(t(key, { name, to: ev.to || '' }));
        return;
      }
      if (ev?.kind === 'claude-update-done') toast(t('host.cli.updatedToast', { from: ev.from || '?', to: ev.to || '?' }));
      else if (ev?.kind === 'claude-update-failed') toastError(t('host.cli.failedToast', { error: ev.error || '?' }));
      else if (ev?.kind === 'codex-update-done') toast(t('host.codexCli.updatedToast', { from: ev.from || '?', to: ev.to || '?' }));
      else if (ev?.kind === 'codex-update-failed') toastError(t('host.codexCli.failedToast', { error: ev.error || '?' }));
      return;
    }
    default:
      // Unknown event carrying a full session? Merge it. Otherwise ignore.
      if (payload && payload.id && Array.isArray(payload.tabs)) upsertSession(payload);
  }
}

function handleTabEvent(kind, payload, sid) {
  const p = payload || {};
  if (p.id && Array.isArray(p.tabs)) {
    upsertSession(p); // server echoed the whole session
    return;
  }
  if (p.session?.id && Array.isArray(p.session.tabs)) {
    // {sessionId, tab, session} shape — the embedded session is authoritative
    // (it also carries activeTabId, which the granular merge below would drop).
    upsertSession(p.session);
    return;
  }
  const sessionId = sid || p.sessionId || p.session_id;
  if (!sessionId) {
    loadSessions();
    return;
  }
  patchSession(sessionId, (s) => {
    let tabs = s.tabs || [];
    const tab = p.tab || (p.type && p.id ? p : null);
    if (kind === 'tab-created' && tab) {
      tabs = tabs.some((t) => t.id === tab.id)
        ? tabs.map((t) => (t.id === tab.id ? { ...t, ...tab } : t))
        : [...tabs, tab];
    } else if (kind === 'tab-updated' && tab) {
      tabs = tabs.map((t) => (t.id === tab.id ? { ...t, ...tab } : t));
    } else if (kind === 'tab-deleted' || kind === 'tab-closed') {
      const tid = p.tabId || p.tab_id || tab?.id;
      tabs = tabs.filter((t) => t.id !== tid);
      const next = { ...s, tabs };
      if (s.activeTabId === tid) next.activeTabId = tabs[0]?.id;
      return next;
    } else if (kind === 'tab-activated') {
      return { ...s, activeTabId: p.tabId || p.tab_id || tab?.id || s.activeTabId };
    }
    return { ...s, tabs };
  });
}
