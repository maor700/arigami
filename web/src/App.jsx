import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import VaultAutoFill from './components/VaultAutoFill.jsx';
import { api } from './lib/api.js';
import { useStore, loadChat, setOpenSession, setAttentionHandler, interruptsOwner, interruptSession, restartSession, getState, closeScreenTakeover } from './lib/store.js';
import { usePrefs, setPrefs, getPrefs, setTermOverride } from './lib/prefs.js';
import { useIsDesktop } from './lib/useMedia.js';
import { isVncInputTarget } from './lib/useScreenConnection.js';
import { poolCap, touchPool } from './lib/sessionPool.js';
import { stopRecording, hotkeyPress, composerFocused, matchesHotkey, setSelectedContext, setVoiceAvailable } from './lib/voice.js';
import { setCommandHandlers } from './lib/commands.js';
import { useT, currentLang, t as tNow } from './lib/i18n.js';
import { toast, dismissToast } from './lib/toast.js';
import { ESC_INTERRUPT_MS, escInterruptStep, overlayOpen } from './lib/esc-interrupt.js';
import { Icon } from './lib/icons.js';
import Rail from './components/Rail.jsx';
import { closeRowLook, useRowLookOpen } from './lib/rowLook.js';
import { useSeen } from './lib/useSeen.js';
import { nextWaiting } from './components/rail/layout.js';
import SessionView, { resolveTabs, CHANGES_TAB_ID } from './components/SessionView.jsx';
import { setSide } from './lib/side.js';
import FirstRun from './components/FirstRun.jsx';
import { EngineToggle } from './components/EngineToggle.jsx';
import { parseHash, parseLocation, routeFromState, sessionFromSearch } from './lib/route.js';
import VoiceHUD from './components/VoiceHUD.jsx';
import { installReadAloud } from './lib/speak.js';
import Toaster from './components/Toaster.jsx';
import Login from './components/Login.jsx';
import ConfirmHost from './components/ConfirmHost.jsx';
import ScreenBoundary, { lazyScreen } from './components/ScreenBoundary.jsx';
import { Archive, Bell, Brain, ChevronDown, ChevronUp, CircleHelp, CircleUser, Contrast, Diff, House, Languages, Menu, Pencil, Plus, Puzzle, Settings as SettingsIcon, Trash2, X } from 'lucide-react';
import { Button } from './components/ui/button.jsx';
import { Badge } from './components/ui/badge.jsx';
import { Tip } from './components/ui/tooltip.jsx';
import { Input, Textarea } from './components/ui/input.jsx';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './components/ui/sheet.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './components/ui/select.jsx';

// Whole screens and dialogs that are not on the first paint load on demand: the
// first view (rail + session) ships without Settings, the launcher, setup, skills,
// brain, agents, the palette, shortcuts and the dialogs. The fallbacks hold the
// same space (a flexible empty pane / nothing for overlays), so nothing shifts.
const Settings = lazyScreen(() => import('./components/Settings.jsx'));
const SkillsView = lazyScreen(() => import('./components/SkillsView.jsx'));
const BrainView = lazyScreen(() => import('./components/BrainView.jsx'));
const AgentView = lazyScreen(() => import('./components/AgentView.jsx'));
const Setup = lazyScreen(() => import('./components/Setup.jsx'));
const Wizard = lazyScreen(() => import('./components/Wizard.jsx'));
const Launcher = lazyScreen(() => import('./components/Launcher.jsx'));
const SessionOptionsPicker = lazyScreen(() => import('./components/Launcher.jsx'), 'SessionOptionsPicker');
const QuickSwitcher = lazyScreen(() => import('./components/QuickSwitcher.jsx'));
const RowLayoutDialog = lazyScreen(() => import('./components/RowLayoutDialog.jsx'));
const ShortcutsHelp = lazyScreen(() => import('./components/ShortcutsHelp.jsx'));
const ScreenModal = lazyScreen(() => import('./components/ScreenModal.jsx'));
const ArchiveDialog = lazyScreen(() => import('./components/Dialogs.jsx'), 'ArchiveDialog');
const DeleteDialog = lazyScreen(() => import('./components/Dialogs.jsx'), 'DeleteDialog');
const EditSessionDialog = lazyScreen(() => import('./components/Dialogs.jsx'), 'EditSessionDialog');
const ViewFallback = () => <div className="min-h-0 flex-1" aria-busy="true" />;

// matchesHotkey (the "Cmd+Shift+V" parser) lives in lib/voice.js (VOICE2).

// Next unused "scratch-N" name for an instant empty session.
function scratchName(sessions) {
  const n = (sessions || []).filter((s) => /^scratch-\d+$/.test(s.title || '')).length;
  return `scratch-${n + 1}`;
}

// ---- URL routing lives in lib/route.js (parseHash / parseLocation / routeFromState).

// The session-type tab's id (where the chat/terminal lives) for a session.
function sessionTabId(session) {
  const tabs = resolveTabs(session);
  return (tabs.find((t) => t.type === 'session') || tabs[0])?.id || '__session';
}

// Short, gentle WebAudio beep — fired when a session starts needing attention
// while it's not focused/selected. Reuses one shared AudioContext.
let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    const now = audioCtx.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.22);
  } catch {
    /* audio may be blocked until first interaction — ignore */
  }
}

function isTyping(e) {
  const el = e.target;
  const tag = el?.tagName;
  // Also true while the user is driving the shared VNC canvas in Control
  // mode — otherwise global hotkeys ("/", "?", Esc-to-interrupt, the voice
  // hotkey…) hijack keystrokes meant for the remote machine, since a
  // <canvas> is neither an input nor contentEditable.
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable || isVncInputTarget(el);
}

// ---- editing a queued item ----------------------------------------------------------------------
// What a pending item starts with, editable before it starts. A Linear ticket keeps its identity (title,
// ticket id, cwd come from the ticket); a plain item (a queued PR review, a deferred session) can change
// everything, including its title, working dir, permissions and prompt.
import { fieldBase } from './components/ui/input.jsx';
const FIELD = `${fieldBase} h-8 coarse:h-11 text-sm`;
const draftOf = (item) => ({
  title: item?.title || '',
  prompt: item?.prompt || '',
  cwd: item?.cwd || '',
  permissionMode: item?.permissionMode || '',
  engine: item?.engine || '',
  skill: item?.skill || '',
  model: item?.model || '',
  effort: item?.effort || '',
  folderName: item?.folderName || '',
});

function usePendingDraft(item) {
  const [draft, setDraft] = useState(() => draftOf(item));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  useEffect(() => { setDraft(draftOf(item)); setError(null); }, [item?.id]);
  const base = draftOf(item);
  const dirty = !!item && Object.keys(base).some((k) => (draft[k] || '') !== (base[k] || ''));
  // Persist the edits, then run `then` (start) — an unsaved edit must never be silently dropped.
  const save = async () => {
    if (!item || !dirty) return true;
    setSaving(true);
    setError(null);
    try {
      const body = { ...draft };
      if (item.kind !== 'empty') { delete body.title; delete body.cwd; delete body.permissionMode; }
      await api.patch(`/pending/${item.id}`, body);
      setSaving(false);
      return true;
    } catch (e) {
      setError(String(e?.message || e));
      setSaving(false);
      return false;
    }
  };
  return { draft, setDraft, dirty, saving, error, save };
}

function PendingOptionsForm({ item, draft, setDraft }) {
  const t = useT();
  const plain = item.kind === 'empty';
  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));
  return (
    <div className="flex flex-col gap-4 text-sm" data-pending-form>
      {plain && (
        <label className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{t('chrome.pending.titleField')}</span>
          <Input value={draft.title} onChange={(e) => set({ title: e.target.value })} /></label>
      )}
      <div className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{t('chrome.pending.engine')}</span>
        <EngineToggle options={draft} onChange={(o) => setDraft((d) => ({ ...d, ...o }))} /></div>
      <div className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{t('chrome.pending.runWith')}</span>
        <SessionOptionsPicker options={draft} onChange={(o) => setDraft((d) => ({ ...d, ...o }))} /></div>
      {plain && (
        <div className="grid gap-4 md:grid-cols-2">
          <label className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{t('chrome.pending.cwd')}</span>
            <Input dir="ltr" value={draft.cwd} onChange={(e) => set({ cwd: e.target.value })} className="font-mono text-xs" /></label>
          <label className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{t('chrome.pending.permissions')}</span>
            <select value={draft.permissionMode} onChange={(e) => set({ permissionMode: e.target.value })} className={FIELD}>
              <option value="">—</option>
              <option value="bypassPermissions">Bypass</option>
              <option value="acceptEdits">Accept edits</option>
              <option value="plan">Plan</option>
              <option value="default">Ask</option>
            </select></label>
        </div>
      )}
      <label className="flex flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{plain ? t('chrome.pending.prompt') : t('chrome.pending.extraPrompt')}</span>
        <Textarea value={draft.prompt} onChange={(e) => set({ prompt: e.target.value })} rows={plain ? 12 : 5} className="leading-relaxed" placeholder={t('chrome.pending.noPrompt')} /></label>
    </div>
  );
}

// Header shared by both previews. Wraps on a phone: the title and × on top, the actions on their own full-width row.
function PendingHeader({ title, chip, dirty, saving, onSave, onStart, onDismiss, onClose, extra }) {
  const t = useT();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2" data-pending-header>
      <span className="min-w-0 flex-1 basis-[10rem] truncate text-sm font-medium">{title}</span>
      <Badge variant="outline">{chip}</Badge>
      <Tip label={t('chrome.ticket.closePreview')}>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('chrome.ticket.closePreview')} className="order-2 text-muted-foreground md:order-last"><X /></Button>
      </Tip>
      <div className="order-last flex w-full items-center gap-2 md:order-none md:ms-auto md:w-auto">
        {extra}
        {dirty && (
          <Button variant="outline" onClick={onSave} disabled={saving} data-pending-save>
            {saving ? t('chrome.pending.saving') : t('chrome.pending.save')}
          </Button>
        )}
        {onDismiss && (
          <Button variant="outline" onClick={onDismiss} className="text-muted-foreground hover:text-destructive">{t('chrome.pending.dismiss')}</Button>
        )}
        <Button variant="primary" onClick={onStart} disabled={saving} data-pending-start className="min-w-0 flex-1 md:flex-none">
          {t('chrome.ticket.startSession')}
        </Button>
      </div>
    </div>
  );
}

// Full-pane details of a pending item that is NOT a Linear ticket (a PR review queued by a trigger, a
// deferred plain session): where it came from, and everything it starts with — all of it editable.
function PendingPreview({ item, onClose, onStart, onDismiss }) {
  const t = useT();
  const { draft, setDraft, dirty, saving, error, save } = usePendingDraft(item);
  if (!item)
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-bg text-fg">
        <div className="text-sm text-muted-foreground">{t('chrome.pending.gone')}</div>
        <Button variant="outline" onClick={onClose}>{t('chrome.pending.close')}</Button>
      </div>
    );
  const pr = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.exec(draft.prompt || item.prompt || '')?.[0] || null;
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg text-fg">
      <PendingHeader
        title={draft.title || item.title}
        chip={t('chrome.ticket.pending')}
        dirty={dirty}
        saving={saving}
        onSave={save}
        onStart={async () => { if (await save()) onStart(); }}
        onDismiss={onDismiss}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6 md:py-5" data-pending-preview>
        <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span>{t('chrome.pending.source')}: <span className="text-foreground">{item.triggerName || t('chrome.pending.manual')}</span></span>
          <span>{t('chrome.pending.queued')}: <span className="tabular-nums text-foreground">{item.addedAt ? new Date(item.addedAt).toLocaleString() : '—'}</span></span>
          {pr && <a href={pr} target="_blank" rel="noreferrer" dir="ltr" className="text-foreground underline underline-offset-4 hover:decoration-2">{pr} ↗</a>}
        </div>
        {error && <div className="mb-3 rounded-md border border-[var(--hb-err-line)] bg-[var(--hb-err-bg)] px-3 py-2 text-xs text-destructive">{error}</div>}
        <div className="max-w-[760px]"><PendingOptionsForm item={item} draft={draft} setDraft={setDraft} /></div>
      </div>
    </div>
  );
}

// Full-pane preview of a pending (not-yet-a-session) Linear ticket — the same /__ticket/<id> host page a
// ticket session opens as a tab, shown standalone since there's no session yet. "Options" edits what the
// session starts with (engine, model, effort, skill, folder, extra instructions) before Start promotes it.
function TicketPreview({ ticket, item, fallbackTitle, onClose, onStart, onDismiss }) {
  const t = useT();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const { draft, setDraft, dirty, saving, error, save } = usePendingDraft(item);
  // The pending item already carries a title from trigger time — pass it
  // through so the card can show *something* if the live Linear fetch fails
  // (e.g. no API key configured, or the ticket was never cached) instead of
  // a bare "isn't loaded".
  const src = fallbackTitle
    ? `/__ticket/${ticket}?title=${encodeURIComponent(fallbackTitle)}`
    : `/__ticket/${ticket}`;
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg text-fg">
      <PendingHeader
        title={ticket}
        chip={t('chrome.ticket.pending')}
        dirty={dirty}
        saving={saving}
        onSave={save}
        onStart={async () => { if (await save()) onStart(); }}
        onDismiss={item ? onDismiss : null}
        onClose={onClose}
        extra={item ? (
          <Button variant="outline" onClick={() => setOptionsOpen((v) => !v)} aria-expanded={optionsOpen} data-pending-options className="text-muted-foreground">
            {t('chrome.pending.options')} {optionsOpen ? <ChevronUp /> : <ChevronDown />}
          </Button>
        ) : null}
      />
      {item && optionsOpen && (
        <div className="max-h-[55%] shrink-0 overflow-y-auto border-b border-border bg-card px-4 py-3" data-pending-preview>
          {error && <div className="mb-3 rounded-md border border-[var(--hb-err-line)] bg-[var(--hb-err-bg)] px-3 py-2 text-xs text-destructive">{error}</div>}
          <div className="max-w-[760px]"><PendingOptionsForm item={item} draft={draft} setDraft={setDraft} /></div>
        </div>
      )}
      <iframe
        title={t('chrome.ticket.iframeTitle', { id: ticket })}
        src={src}
        className="min-h-0 flex-1 border-0"
      />
    </div>
  );
}

// C1: signed out → the Login page replaces the whole cockpit (the store
// doesn't boot / connect until afterLogin()). undefined = still checking.
// The switch lives in its own component so the cockpit's hooks never change
// count between renders (auth flipping undefined → null mid-mount used to throw
// React #300 "rendered fewer hooks" and blank the page).
export default function App() {
  const storeState = useStore();
  if (storeState.auth === null) return <Login info={storeState.authInfo} />;
  return <Cockpit />;
}

function Cockpit() {
  const t = useT();
  const storeState = useStore();
  // C1: signed out → the Login page replaces the whole cockpit (the store
  // doesn't boot / connect until afterLogin()). undefined = still checking.
  // NOTE: this can't be an early `return` here — every hook below still has
  // to run on every render (Rules of Hooks), so the branch happens at the
  // bottom, right before the final JSX return.
  const { sessions, chats, chatLoaded, conn, reconnecting, syncing, config, pending } = storeState;
  const prefs = usePrefs();
  // Seed each view flag from the URL hash so a deep link / refresh lands on the
  // right page. The two sync effects below keep hash ↔ state aligned thereafter.
  // B11: the host's `/__host/?session=<id>` links resolve like `#/session/<id>`.
  const initial = parseLocation(window.location);
  const [selectedId, setSelectedId] = useState(() => {
    const id = initial.view === 'session' ? initial.id : null;
    setOpenSession(id); // RESUME: known before the first replay lands (deep link)
    return id;
  });
  useEffect(() => { setOpenSession(selectedId); setSide({ sheet: false, asked: null }); }, [selectedId]);
  const [launcher, setLauncher] = useState(initial.view === 'launcher' ? { mode: initial.mode } : null); // null | {mode:'ticket'|'empty'|'trigger'}
  const [previewTicket, setPreviewTicket] = useState(initial.view === 'ticket' ? initial.id : null); // ticket id shown full-pane (pending preview)
  const [settingsOpen, setSettingsOpen] = useState(initial.view === 'settings');
  const [settingsCat, setSettingsCat] = useState(initial.view === 'settings' ? initial.cat : 'appearance');
  const [settingsSection, setSettingsSection] = useState(initial.view === 'settings' ? initial.section || '' : '');
  const [settingsAdd, setSettingsAdd] = useState(initial.view === 'settings' && !!initial.add); // open the add-Claude-account form
  const [skillsOpen, setSkillsOpen] = useState(initial.view === 'skills');
  const [brainOpen, setBrainOpen] = useState(initial.view === 'brain');
  const [agentOpen, setAgentOpen] = useState(initial.view === 'agent' ? initial.slug : null); // A1: #/agents/<slug>
  const [agentTab, setAgentTab] = useState(initial.view === 'agent' ? initial.tab || 'home' : 'home'); // UX1: which tab of the agent surface
  const [agentDraftName, setAgentDraftName] = useState(''); // UX2: prefill for the create-mode surface (#/agents/__new__)
  const [setupOpen, setSetupOpen] = useState(initial.view === 'setup');
  // B3: first-run wizard. null = not decided yet (we ask the host once after
  // login); true = show it full-pane; false = dismissed / done for this tab.
  const [wizardOpen, setWizardOpen] = useState(initial.wizard ? true : null);
  useEffect(() => {
    if (wizardOpen !== null || !storeState.auth) return; // only once signed in (a 401 here would sign us out)
    if (sessionStorage.getItem('arigami.wizardDismissed')) { setWizardOpen(false); return; }
    api.get('/onboarding/wizard').then((v) => {
      if (v?.done) { setWizardOpen(false); return; }
      // F8: minimal mode (the default) never opens the 8-step wizard — the
      // front door is the Setup screen's "Connect Claude → Start" hero.
      if (v?.mode !== 'full') { setWizardOpen(false); setSetupOpen(true); return; }
      setWizardOpen(true);
    }).catch(() => setWizardOpen(false));
  }, [wizardOpen, storeState.auth]);
  // F8: "Start" from the wizard/hero — one session in the empty workspace, then straight into it.
  const startFirstSession = async () => {
    const s = await api.post('/sessions', { title: t('setup.minimal.sessionTitle'), permissionMode: 'bypassPermissions' });
    sessionStorage.setItem('arigami.wizardDismissed', '1');
    setWizardOpen(false);
    setSetupOpen(false);
    onCreated(s);
  };
  const closeWizard = () => { sessionStorage.setItem('arigami.wizardDismissed', '1'); setWizardOpen(false); };
  const [dialog, setDialog] = useState(null); // null | {type:'archive'|'delete', session}
  const [addTabOpen, setAddTabOpen] = useState(false);
  const [railOpen, setRailOpen] = useState(false); // mobile drawer
  // B27: any navigation (row tap, hash change, deep link, ⌘K) closes the drawer.
  useEffect(() => { setRailOpen(false); }, [selectedId, settingsOpen, skillsOpen, brainOpen, agentOpen, setupOpen, launcher, previewTicket]);
  // The machine modal opened from the drawer's footer: the drawer is a modal
  // sheet too and would otherwise sit on top, swallowing every tap meant for
  // Take control / close.
  const screenModalOpen = !!storeState.screen.modal;
  useEffect(() => { if (screenModalOpen) setRailOpen(false); }, [screenModalOpen]);
  const rowLookOpen = useRowLookOpen();
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const searchRef = useRef(null);
  const isDesktop = useIsDesktop();

  // Order matches the rail's flat list (drag-to-reorder sets sortOrder), so
  // ⌘1–9, ⌘⇧↑/↓ prev-next, and the quick switcher all follow the visual d&d
  // order — new/unordered sessions sink to the end, keeping insertion order.
  // UX1: an agent's home chat is not a row in that list (it is the home
  // tab of the agent surface), so it is not part of this order either
  // — and, crucially, is never what the auto-selection below lands on.
  const active = sessions
    .filter((s) => !s.archived && !s.metadata?.agentHome)
    .sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9));
  const selected = sessions.find((s) => s.id === selectedId) || null;
  // Recently visited sessions stay mounted (hidden) so their tabs don't reload
  // on the way back — see lib/sessionPool.js for the cap and eviction rule.
  const poolRef = useRef([]);
  poolRef.current = touchPool(
    poolRef.current,
    selected?.id || null,
    poolCap({ isDesktop, deviceMemory: typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined }),
    new Set(sessions.map((s) => s.id)),
  );

  // Apply a parsed route to the view flags (one active, others cleared).
  const applyRoute = (r) => {
    setSettingsOpen(r.view === 'settings');
    if (r.view === 'settings') { setSettingsCat(r.cat); setSettingsSection(r.section || ''); setSettingsAdd(!!r.add); }
    setSkillsOpen(r.view === 'skills');
    setBrainOpen(r.view === 'brain');
    setAgentOpen(r.view === 'agent' ? r.slug : null);
    if (r.view === 'agent') setAgentTab(r.tab || 'home');
    setSetupOpen(r.view === 'setup');
    setWizardOpen((w) => (r.wizard ? true : w === true ? false : w)); // navigating away closes the first-run overlay
    setLauncher(r.view === 'launcher' ? { mode: r.mode } : null);
    setPreviewTicket(r.view === 'ticket' ? r.id : null);
    if (r.view === 'session') setSelectedId(r.id);
    else if (r.view === 'home') setSelectedId(null);
  };

  // Open Settings on a category (and optionally scroll to a section).
  const openSettings = (cat = 'appearance', section = '', add = false) => {
    setSettingsCat(cat); setSettingsSection(section); setSettingsAdd(add);
    setSettingsOpen(true); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setLauncher(null); setRailOpen(false);
  };

  // URL ↔ state sync, with real browser history.
  //   state→hash: pushState so Back/Forward step through the pages — EXCEPT the
  //   first sync and any transition out of bare home (`#/`), which are
  //   normalizations (e.g. auto-selecting the first session on load) and use
  //   replaceState so they don't leave a dead `#/` entry you'd bounce off of.
  //   hash→state: a hashchange (Back/Forward, edited URL, a shared link) applies
  //   to state. Our own pushState/replaceState never fire hashchange, so no loop.
  const firstSync = useRef(true);
  const lastRoute = useRef(routeFromState({ settingsOpen, settingsCat, settingsSection, skillsOpen, brainOpen, agentOpen, agentTab, setupOpen, launcher, previewTicket, selectedId }));
  // A layout effect: the session adds its open tab to this URL in an effect of its own, and a child's effects run first.
  useLayoutEffect(() => {
    const want = routeFromState({ settingsOpen, settingsCat, settingsSection, skillsOpen, brainOpen, agentOpen, agentTab, setupOpen, launcher, previewTicket, selectedId });
    const cur = '#' + (window.location.hash.replace(/^#/, '') || '/');
    // `#/session/<id>/tab/<tabId>` is SessionView's refinement of our
    // `#/session/<id>` — leave it alone so the active tab survives a refresh.
    const isTabRefinement = want.startsWith('#/session/') && cur.startsWith(`${want}/tab/`);
    if (cur !== want && !isTabRefinement) {
      const replace = firstSync.current || lastRoute.current === '#/';
      // B11: a `?session=<id>` deep link is rewritten to its canonical hash form
      // on the first sync — keeping the query would leave a stale id in the
      // address bar that wins again on the next refresh with a bare hash.
      const url = firstSync.current && sessionFromSearch(window.location.search) ? window.location.pathname + want : want;
      try {
        window.history[replace ? 'replaceState' : 'pushState'](null, '', url);
      } catch {
        window.location.hash = want;
      }
    }
    firstSync.current = false;
    lastRoute.current = want;
  }, [settingsOpen, settingsCat, settingsSection, settingsAdd, skillsOpen, brainOpen, agentOpen, agentTab, setupOpen, launcher, previewTicket, selectedId]);

  useEffect(() => {
    const onHash = () => {
      lastRoute.current = '#' + (window.location.hash.replace(/^#/, '') || '/');
      applyRoute(parseHash(window.location.hash));
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The session on screen before this one, kept in this browser tab only. When the session on screen is deleted, it opens again.
  const shown = useRef({ now: selectedId, before: null });
  useEffect(() => {
    if (selectedId && selectedId !== shown.current.now) shown.current = { now: selectedId, before: shown.current.now };
  }, [selectedId]);
  const nextAfterDelete = (gone) => {
    const left = active.filter((s) => s.id !== gone);
    const { before } = shown.current;
    return (left.some((s) => s.id === before) ? before : left[0]?.id) ?? null;
  };

  // keep a valid selection. Guard the reset with `sessions.length` so a
  // deep-linked #/session/<id> isn't nulled during the initial empty phase
  // before the sessions list has loaded.
  useEffect(() => {
    if (selectedId && sessions.length && !sessions.some((s) => s.id === selectedId)) setSelectedId(nextAfterDelete(selectedId));
    if (!selectedId && active.length > 0) setSelectedId(active[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, selectedId]);

  // rehydrate chat history for the selected session
  useEffect(() => {
    if (selected?.id) loadChat(selected.id);
  }, [selected?.id]);

  // An agent's page has its own chat on the screen, and marks it by itself (AgentView.jsx).
  useSeen(settingsOpen || skillsOpen || brainOpen || agentOpen || setupOpen || launcher || previewTicket ? null : selected);

  // keep the dialog's session object fresh (WS may patch it)
  const dialogSession = dialog
    ? sessions.find((s) => s.id === dialog.session.id) || dialog.session
    : null;

  // Beep when a session starts to wait for the owner and is not in front of them.
  // The store calls the handler once for each new request (lib/attention.js), so no double-beeping here.
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  useEffect(() => {
    setAttentionHandler((s) => {
      const unfocused = s.id !== selectedRef.current || document.hidden;
      if (unfocused) beep();
    });
    return () => setAttentionHandler(null);
  }, []);

  // Title badge: show "(?)" while any UNSELECTED session waits for the owner.
  const anyOtherNeedsAttention = sessions.some(
    (s) => interruptsOwner(s) && s.id !== selectedId,
  );
  useEffect(() => {
    const base = 'Arigami';
    document.title = anyOtherNeedsAttention ? `(?) ${base}` : base;
  }, [anyOtherNeedsAttention]);

  // Tell the voice router which session is current (for context + inject target).
  useEffect(() => {
    setSelectedContext(selectedId);
  }, [selectedId]);

  // No Groq key on the host → the hotkey opens the HUD's "no key" card, not the mic.
  useEffect(() => {
    setVoiceAvailable(config ? !!config.voiceEnabled : null);
  }, [config]);
  // Stage 1b: read-aloud taps the chat store; it stays inert until a TTS source and the pref exist.
  useEffect(() => { installReadAloud(); }, []);

  // Auto-compact is now a real `claude --autocompact <tokens>` spawn flag
  // (server/claude.js setAutoCompact), applied per-session from the context
  // modal — the CLI enforces it natively, so no client-side polling needed.

  // ---- command bus: the single action surface voice control drives ----------
  // Handlers are registered ONCE but read fresh state/setters from this ref, so
  // a voice plan built minutes ago still acts on the live app. Action types and
  // args mirror server/voice.js COMMANDS exactly.
  const cmd = useRef({});
  cmd.current = {
    sessions, active, selectedId, config,
    setSelectedId, setLauncher, setSettingsOpen, setDialog, setAddTabOpen,
    setQuickSwitcherOpen, setShortcutsOpen, searchRef,
  };
  useEffect(() => {
    const C = () => cmd.current;
    const resolveId = (a) => a?.sessionId || C().selectedId;
    const findSession = (id) => C().sessions.find((s) => s.id === id);
    // Switch to a session, then drive its (only-when-mounted) SessionView to a
    // tab via a window event SessionView listens for. Cross-session needs a tick
    // for the new SessionView to mount before it can hear the event.
    const goToTab = (sessionId, tabId) => {
      const id = sessionId || C().selectedId;
      if (!id) return;
      const dispatch = () => window.dispatchEvent(new CustomEvent('host:activate-tab', { detail: { sessionId: id, tabId } }));
      if (id !== C().selectedId) {
        C().setSelectedId(id);
        C().setLauncher(null);
        C().setSettingsOpen(false);
        setTimeout(dispatch, 60);
      } else {
        dispatch();
      }
    };
    const closeOverlays = () => {
      C().setLauncher(null);
      C().setSettingsOpen(false);
      C().setDialog(null);
      C().setAddTabOpen(false);
      C().setQuickSwitcherOpen(false);
      C().setShortcutsOpen(false);
    };

    setCommandHandlers({
      select_session: (a, ctx) => {
        const s = findSession(a.sessionId);
        if (!s) return;
        C().setSelectedId(s.id); C().setLauncher(null); C().setSettingsOpen(false);
        ctx.targetSessionId = s.id;
      },
      next_session: () => {
        const list = C().active; if (!list.length) return;
        const i = list.findIndex((s) => s.id === C().selectedId);
        C().setSelectedId(list[(i + 1 + list.length) % list.length].id);
      },
      prev_session: () => {
        const list = C().active; if (!list.length) return;
        const i = list.findIndex((s) => s.id === C().selectedId);
        C().setSelectedId(list[(i - 1 + list.length) % list.length].id);
      },
      new_session: async (a, ctx) => {
        const cfg = C().config;
        const s = await api.post('/sessions', {
          title: scratchName(C().sessions),
          cwd: cfg?.reposDir || cfg?.defaultCwd || undefined,
        }).catch(() => null);
        if (s?.id) { C().setSelectedId(s.id); C().setLauncher(null); ctx.targetSessionId = s.id; }
      },
      open_launcher: () => { C().setLauncher({ mode: 'ticket' }); },
      open_terminal: (a) => {
        const s = findSession(resolveId(a)); if (!s) return;
        goToTab(s.id, sessionTabId(s));
      },
      open_changes: (a) => { goToTab(resolveId(a), CHANGES_TAB_ID); },
      activate_tab: (a) => { if (a.tabId) goToTab(resolveId(a), a.tabId); },
      open_tab: async (a) => {
        const id = resolveId(a); if (!id || !a.url) return;
        await api.post(`/sessions/${id}/tabs`, { type: 'url', url: a.url, title: a.title || a.url }).catch(() => {});
      },
      reload_tab: () => { window.dispatchEvent(new CustomEvent('host:reload-tab', { detail: { sessionId: C().selectedId } })); },
      close_tab: async (a) => {
        const id = resolveId(a); if (!id || !a.tabId) return;
        await api.del(`/sessions/${id}/tabs/${a.tabId}`).catch(() => {});
      },
      rename_session: async (a) => {
        const id = resolveId(a); if (!id || !a.title) return;
        await api.patch(`/sessions/${id}`, { title: a.title }).catch(() => {});
      },
      archive_session: (a) => {
        const s = findSession(resolveId(a)); if (s) C().setDialog({ type: 'archive', session: s });
      },
      delete_session: (a) => {
        const s = findSession(a.sessionId); if (s) C().setDialog({ type: 'delete', session: s });
      },
      restore_session: async (a) => {
        if (a.sessionId) await api.patch(`/sessions/${a.sessionId}`, { archived: false }).catch(() => {});
      },
      focus_input: () => { window.dispatchEvent(new CustomEvent('host:focus-input')); },
      set_theme: (a) => {
        const cur = getPrefs().theme;
        const mode = a.mode === 'toggle' ? (cur === 'dark' ? 'light' : 'dark') : a.mode;
        if (mode === 'light' || mode === 'dark') setPrefs({ theme: mode });
      },
      set_terminal: (a) => {
        const id = resolveId(a); if (!id) return;
        const patch = {};
        if (['light', 'dark'].includes(a.theme)) patch.theme = a.theme;
        if (['auto', 'ltr', 'rtl'].includes(a.dir)) patch.dir = a.dir;
        if (Object.keys(patch).length) setTermOverride(id, patch);
      },
      open_settings: () => { C().setSettingsOpen(true); C().setLauncher(null); },
      dismiss: () => { closeOverlays(); },
      interrupt: async (a) => {
        const id = resolveId(a); if (id) await interruptSession(id);
      },
      inject_prompt: async (a, ctx) => {
        const id = a.sessionId || ctx?.targetSessionId || C().selectedId;
        const text = (a.text || '').trim();
        if (!id || !text) return;
        await api.post(`/sessions/${id}/message`, { text }).catch(() => {});
      },
      clarify: () => {}, // control words — stripped by the router before they reach the bus (VOICE2)
      ask: () => {},
      end_conversation: () => {},
    });
    return () => setCommandHandlers({});
  }, []);

  // D13: jump to the next session that waits for the owner, in the order of the list (rail/layout.js).
  // Reads the live store, so the keyboard handler and the palette share it.
  const goToNextNeedingMe = () => {
    const s = nextWaiting(getState(), keyCtx.current.selected?.id);
    if (!s) return false;
    setSelectedId(s.id);
    setLauncher(null);
    setPreviewTicket(null);
    setSettingsOpen(false);
    setSkillsOpen(false);
    setBrainOpen(false);
    setAgentOpen(null);
    setSetupOpen(false);
    return true;
  };

  // keyboard: '/' search, cmd+1..9 sessions, cmd+t tab popover, esc closes
  const keyCtx = useRef({});
  keyCtx.current = { active, dialog, launcher, selected, settingsOpen, addTabOpen, railOpen, quickSwitcherOpen, shortcutsOpen, sessionCount: sessions.length };
  const escArm = useRef(null); // the first Esc of an Esc-Esc interrupt: {id, at, toast}
  const pttActive = useRef(false); // push-to-talk: recording while the hotkey is held
  useEffect(() => {
    const onKey = (e) => {
      const ctx = keyCtx.current;
      if (e.key === 'Escape') {
        // B27: the mobile drawer is the top-most thing when open.
        if (ctx.railOpen) { e.preventDefault(); setRailOpen(false); return; }
        // dialogs/popovers/menus/the palette handle their own Esc first (Radix
        // layers mark it defaultPrevented when they close) — that Esc is spent.
        // Esc-to-interrupt: only when there's nothing to close, the selected
        // session is working, the user isn't typing — and it takes a SECOND
        // Esc within ESC_INTERRUPT_MS; the first one only shows the hint.
        const nothingOpen =
          !e.defaultPrevented && !ctx.dialog && !ctx.launcher && !ctx.settingsOpen && !ctx.addTabOpen &&
          !ctx.quickSwitcherOpen && !ctx.shortcutsOpen && !overlayOpen();
        if (nothingOpen && !isTyping(e) && ctx.selected?.claude?.state === 'working') {
          e.preventDefault();
          const prev = escArm.current;
          if (prev) dismissToast(prev.toast);
          const { fire, arm } = escInterruptStep(prev, ctx.selected.id, Date.now());
          escArm.current = arm && { ...arm, toast: toast(tNow('chat.escAgainToInterrupt'), { ttl: ESC_INTERRUPT_MS }) };
          if (fire) interruptSession(ctx.selected.id);
          return;
        }
        // Match the ✕ button's predicate (any session, incl. archived) so Esc
        // can always close the launcher whenever the ✕ is shown.
        if (!ctx.dialog && ctx.launcher && ctx.sessionCount > 0) setLauncher(null);
        return;
      }
      if (e.key === '/' && !isTyping(e) && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      // Quick switcher: Cmd+K
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !isVncInputTarget(e.target)) {
        e.preventDefault();
        setQuickSwitcherOpen(true);
        return;
      }
      // Shortcuts help: ? (Shift+/)
      if (e.shiftKey && e.key === '?' && !isTyping(e) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      // Voice control: user-configurable hotkey (default Cmd/Ctrl+Shift+V).
      // 'hold' = push-to-talk (record while held); 'toggle' = press to start/stop.
      // VOICE2: it works everywhere — in the chat composer it dictates into
      // the message, anywhere else it drives the command HUD (lib/voice.js
      // hotkeyAction). Only a bare key (no modifier) typed into some OTHER
      // field is left alone, so a single-letter shortcut can't eat a search.
      if (matchesHotkey(e, getPrefs().voiceHotkey)) {
        const inComposer = composerFocused(e.target);
        const chord = e.metaKey || e.ctrlKey || e.altKey;
        if (!isTyping(e) || inComposer || chord) {
          e.preventDefault();
          if (getPrefs().voiceMode === 'hold') {
            if (!e.repeat && !pttActive.current) { pttActive.current = true; hotkeyPress({ hold: true, composer: inComposer }); }
          } else {
            hotkeyPress({ composer: inComposer });
          }
          return;
        }
      }
      // Cmd/Ctrl+Shift chords (documented in the cheat-sheet): session nav,
      // new empty session, focus composer.
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey) {
        const list = ctx.active;
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && list.length) {
          e.preventDefault();
          const i = list.findIndex((s) => s.id === ctx.selected?.id);
          const from = i < 0 ? 0 : i;
          const delta = e.key === 'ArrowUp' ? -1 : 1;
          setSelectedId(list[(from + delta + list.length) % list.length].id);
          setLauncher(null);
          return;
        }
        if (e.key.toLowerCase() === 'n') {
          e.preventDefault();
          const cfg = getState().config;
          api
            .post('/sessions', {
              title: scratchName(getState().sessions),
              cwd: cfg?.reposDir || cfg?.defaultCwd || undefined,
            })
            .then((s) => {
              if (s?.id) {
                setSelectedId(s.id);
                setLauncher(null);
              }
            })
            .catch(() => {});
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent('host:focus-input'));
          return;
        }
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        // D13: ⌘J — the next session that needs me (works from the composer too).
        if (e.key.toLowerCase() === 'j') {
          e.preventDefault();
          goToNextNeedingMe();
          return;
        }
        if (e.key >= '1' && e.key <= '9') {
          const idx = Number(e.key) - 1;
          const target = ctx.active[idx];
          if (target) {
            e.preventDefault();
            setSelectedId(target.id);
            setLauncher(null);
          }
          return;
        }
        if (e.key === 't' && ctx.selected && !ctx.launcher) {
          e.preventDefault();
          setAddTabOpen((v) => !v);
        }
      }
    };
    // Push-to-talk release: while a hold-recording is active, releasing any part
    // of the chord (the key or a modifier) ends the take and sends it.
    const onKeyUp = () => {
      if (pttActive.current) { pttActive.current = false; stopRecording(); }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  // Jump to a session from anywhere (e.g. a task of the project view).
  useEffect(() => {
    const onJump = (e) => {
      const id = e.detail?.id;
      if (id && sessions.some((s) => s.id === id)) {
        setSelectedId(id);
        setLauncher(null);
        setSettingsOpen(false);
        setSkillsOpen(false);
        setBrainOpen(false);
        setSetupOpen(false);
      }
    };
    window.addEventListener('host:select-session', onJump);
    return () => window.removeEventListener('host:select-session', onJump);
  }, [sessions]);

  // UX1: the home chat is the agent surface's Home tab, not a session page. Any
  // route that lands on one (a deep link, the quick switcher, a push, an older
  // bookmark) is bounced to the surface — the transcript is the same, the frame
  // is the one that says "this is a DM with the agent, not a job".
  useEffect(() => {
    if (!selectedId) return;
    const s = sessions.find((x) => x.id === selectedId);
    if (!s?.metadata?.agentHome || !s.metadata?.agent) return;
    setSelectedId(null);
    setAgentOpen(s.metadata.agent);
    setAgentTab('home');
    setSettingsOpen(false); setSkillsOpen(false); setBrainOpen(false); setSetupOpen(false); setLauncher(null); setPreviewTicket(null);
  }, [selectedId, sessions]);

  // A4: open an agent page from anywhere (the /team panel).
  // UX1: `tab` picks the surface's tab — an "Open home" receipt opens the DM.
  useEffect(() => {
    const onOpen = (e) => {
      const slug = e.detail?.slug;
      if (!slug) return;
      setAgentOpen(slug); setAgentTab(e.detail?.tab || 'home');
      setAgentDraftName(e.detail?.draftName || '');
      setSelectedId(null);
      setSettingsOpen(false); setSkillsOpen(false); setBrainOpen(false); setSetupOpen(false); setLauncher(null); setRailOpen(false);
    };
    window.addEventListener('host:open-agent', onOpen);
    return () => window.removeEventListener('host:open-agent', onOpen);
  }, []);

  // UX4: an agent was deleted (rail Team menu or the surface's own header) —
  // if its surface happens to be open, it just went missing from under the
  // user, so close it (AgentView.jsx has its own onDeleted → onClose for the
  // case where the delete happened from inside the surface itself; this
  // covers the rail, which has no reference to the surface to close it with).
  useEffect(() => {
    const onDeleted = (e) => {
      if (e.detail?.slug && agentOpen === e.detail.slug) setAgentOpen(null);
    };
    window.addEventListener('host:agent-deleted', onDeleted);
    return () => window.removeEventListener('host:agent-deleted', onDeleted);
  }, [agentOpen]);

  // Push notification click → navigate to the right session and scroll to event.
  useEffect(() => {
    const onMessage = (e) => {
      if (e.data?.type === 'navigate-session' && e.data.sessionId) {
        setSelectedId(e.data.sessionId);
        setSettingsOpen(false);
        setSkillsOpen(false);
        setBrainOpen(false);
        setSetupOpen(false);
        const eventId = e.data.eventId;
        // Wait for React to render, then scroll to the target event or bottom
        const tryScroll = (attempt = 0) => {
          requestAnimationFrame(() => {
            if (eventId) {
              const target = document.querySelector(`[data-event-id="${CSS.escape(eventId)}"]`);
              if (target) {
                target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                target.style.outline = '2px solid var(--color-brand, #6eceb7)';
                setTimeout(() => { target.style.outline = ''; }, 2000);
                return;
              }
            }
            // Fallback: scroll to bottom
            const el = document.querySelector('.term.thin-scroll');
            if (el) el.scrollTop = el.scrollHeight;
            else if (attempt < 5) setTimeout(() => tryScroll(attempt + 1), 200);
          });
        };
        tryScroll();
      }
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
  }, []);

  // Open the rail drawer from anywhere (e.g. the mobile hamburger in the header of a session).
  useEffect(() => {
    const onOpen = () => setRailOpen(true);
    window.addEventListener('host:open-rail', onOpen);
    return () => window.removeEventListener('host:open-rail', onOpen);
  }, []);

  // Open the Accounts page from anywhere (e.g. the /mcp panel's Authenticate…).
  useEffect(() => {
    const onOpen = (e) => openSettings('connections', 'claude', !!e.detail?.add);
    window.addEventListener('host:open-accounts', onOpen);
    return () => window.removeEventListener('host:open-accounts', onOpen);
  }, []);

  const onCreated = (session) => {
    if (session?.id) setSelectedId(session.id);
    setLauncher(null);
  };

  // ⌘K command-palette actions — everything reachable keyboard-only. Building
  // fresh each render is cheap and keeps `selected` current.
  const goToChanges = () => {
    if (!selected) return;
    setSelectedId(selected.id);
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent('host:activate-tab', { detail: { sessionId: selected.id, tabId: CHANGES_TAB_ID } })),
    );
  };
  const paletteActions = [
    { id: 'new-empty', label: t('chrome.palette.newEmpty'), keywords: t('chrome.palette.newEmpty.kw'), icon: Plus, run: () => {
      const cfg = getState().config;
      api.post('/sessions', { title: scratchName(getState().sessions), cwd: cfg?.reposDir || cfg?.defaultCwd || undefined })
        .then((s) => { if (s?.id) { setSelectedId(s.id); setLauncher(null); } }).catch(() => {});
    } },
    { id: 'new-ticket', label: t('chrome.palette.newTicket'), keywords: t('chrome.palette.newTicket.kw'), icon: Plus, run: () => setLauncher({ mode: 'ticket' }) },
    { id: 'settings', label: t('chrome.palette.settings'), keywords: t('chrome.palette.settings.kw'), icon: SettingsIcon, run: () => setSettingsOpen(true) },
    { id: 'skills', label: t('chrome.palette.skills'), keywords: t('chrome.palette.skills.kw'), icon: Puzzle, run: () => setSkillsOpen(true) },
    { id: 'brain', label: t('chrome.palette.brain'), keywords: t('chrome.palette.brain.kw'), icon: Brain, run: () => setBrainOpen(true) },
    { id: 'accounts', label: t('chrome.palette.accounts'), keywords: t('chrome.palette.accounts.kw'), icon: CircleUser, run: () => openSettings('connections', 'claude') },
    { id: 'setup', label: t('chrome.palette.setup'), keywords: t('chrome.palette.setup.kw'), icon: House, run: () => setSetupOpen(true) },
    { id: 'shortcuts', label: t('chrome.palette.shortcuts'), keywords: t('chrome.palette.shortcuts.kw'), icon: CircleHelp, run: () => setShortcutsOpen(true) },
    { id: 'next-needs', label: t('chrome.palette.nextNeedsYou'), keywords: t('chrome.palette.nextNeedsYou.kw'), icon: Bell, shortcut: '⌘J', run: () => { goToNextNeedingMe(); } },
    { id: 'language', label: t('chrome.palette.language'), keywords: t('chrome.palette.language.kw'), icon: Languages, run: () => setPrefs({ language: currentLang() === 'he' ? 'en' : 'he' }) },
    { id: 'theme', label: t('chrome.palette.theme'), keywords: t('chrome.palette.theme.kw'), icon: Contrast, run: () => setPrefs({ theme: getPrefs().theme === 'dark' ? 'light' : 'dark' }) },
    ...(selected ? [
      { id: 'changes', label: t('chrome.palette.changes'), keywords: t('chrome.palette.changes.kw'), icon: Diff, run: goToChanges },
      { id: 'edit', label: t('chrome.palette.edit'), keywords: t('chrome.palette.edit.kw'), icon: Pencil, run: () => setDialog({ type: 'edit', session: selected }) },
      { id: 'archive', label: t('chrome.palette.archive'), keywords: t('chrome.palette.archive.kw'), icon: Archive, run: () => setDialog({ type: 'archive', session: selected }) },
      { id: 'delete', label: t('chrome.palette.delete'), keywords: t('chrome.palette.delete.kw'), icon: Trash2, run: () => setDialog({ type: 'delete', session: selected }) },
    ] : []),
  ];

  // When a session is the main view its header carries the mobile hamburger, so
  // the extra top bar would only duplicate the title — skip it there and keep
  // the pixels for the chat. Every other view still gets it for drawer access.
  const sessionIsMain =
    !!selected && !settingsOpen && !skillsOpen && !brainOpen && !agentOpen && !setupOpen && !launcher && !previewTicket;
  // AGENT-PAGE: the agent surface's one-row header hosts the hamburger too.
  const mainHasHamburger = sessionIsMain || (!!agentOpen && !settingsOpen && !skillsOpen && !brainOpen);
  // Top-bar label names the view you're IN, not the session you came from.
  const topBarTitle = settingsOpen
    ? t('settings.title')
    : skillsOpen
      ? t('chrome.topbar.skills')
      : brainOpen
        ? t('chrome.topbar.brain')
        : agentOpen
          ? t('agent.page.title')
        : setupOpen
          ? t('chrome.topbar.setup')
          : launcher
            ? t('chrome.topbar.newSession')
            : previewTicket || selected?.title || 'Arigami';

  const view = settingsOpen ? 'settings' : skillsOpen ? 'skills' : brainOpen ? 'brain' : agentOpen ? 'agent' : wizardOpen ? 'wizard' : setupOpen ? 'setup' : launcher ? 'launcher' : 'session';
  let main;
  if (settingsOpen) {
    main = <Settings category={settingsCat} section={settingsSection} initialAdd={settingsAdd} onCategory={(c) => { setSettingsCat(c); setSettingsSection(''); setSettingsAdd(false); }} onClose={() => setSettingsOpen(false)} />;
  } else if (skillsOpen) {
    main = <SkillsView session={selected} onClose={() => setSkillsOpen(false)} />;
  } else if (brainOpen) {
    main = <BrainView onClose={() => setBrainOpen(false)} />;
  } else if (agentOpen) {
    main = (
      <AgentView
        slug={agentOpen}
        tab={agentTab}
        draftName={agentDraftName}
        onTab={setAgentTab}
        onClose={() => setAgentOpen(null)}
        onOpenSession={(id) => { setAgentOpen(null); setSelectedId(id); }}
        // UX2: create mode's POST succeeded — flip the surface into normal
        // (existing-agent) mode for the new slug, still on the persona
        // tab (its own "Open home" button is what lazily mints the home chat).
        onCreated={(a) => { setAgentOpen(a.slug); setAgentTab('persona'); setAgentDraftName(''); }}
      />
    );
  } else if (wizardOpen) {
    main = <Wizard onDone={closeWizard} onExit={closeWizard} onStart={startFirstSession} />;
  } else if (setupOpen) {
    main = <Setup onClose={() => setSetupOpen(false)} onCreated={(s) => { onCreated(s); setSetupOpen(false); }} onRunWizard={() => { setSetupOpen(false); sessionStorage.removeItem('arigami.wizardDismissed'); setWizardOpen(true); }} />;
  } else if (launcher) {
    main = (
      <Launcher
        config={config}
        sessions={sessions}
        initialMode={launcher.mode}
        onClose={sessions.length > 0 ? () => setLauncher(null) : null}
        onCreated={onCreated}
        onNeedsSetup={() => { setLauncher(null); setSetupOpen(true); }}
      />
    );
  } else if (previewTicket && previewTicket.startsWith('pending:')) {
    const pid = previewTicket.slice('pending:'.length);
    const item = (pending || []).find((p) => p.id === pid) || null;
    main = (
      <PendingPreview
        item={item}
        onClose={() => setPreviewTicket(null)}
        onStart={() => { if (item) api.post(`/pending/${item.id}/start`).catch(() => {}); setPreviewTicket(null); }}
        onDismiss={() => { if (item) api.del(`/pending/${item.id}`).catch(() => {}); setPreviewTicket(null); }}
      />
    );
  } else if (previewTicket) {
    const previewItem = (pending || []).find(
      (p) => p.ticket?.toUpperCase() === previewTicket.toUpperCase(),
    );
    main = (
      <TicketPreview
        ticket={previewTicket}
        item={previewItem || null}
        fallbackTitle={previewItem?.title}
        onDismiss={() => { if (previewItem) api.del(`/pending/${previewItem.id}`).catch(() => {}); setPreviewTicket(null); }}
        onClose={() => setPreviewTicket(null)}
        onStart={() => {
          const item = (pending || []).find(
            (p) => p.ticket?.toUpperCase() === previewTicket.toUpperCase(),
          );
          if (item) api.post(`/pending/${item.id}/start`).catch(() => {});
          setPreviewTicket(null);
        }}
      />
    );
  } else if (selected) {
    // The session itself renders from the keep-alive pool below (archived
    // sessions render the same view: read-only peek; restore via ⋯ menu).
    main = null;
  } else {
    main = (
      <FirstRun
        config={config}
        sessions={sessions}
        onCreated={onCreated}
        onOpenLauncher={() => setLauncher({ mode: 'empty' })}
        onNeedsSetup={() => setSetupOpen(true)}
      />
    );
  }

  if (storeState.auth === null) return <Login info={storeState.authInfo} />;

  const rail = (
    <Rail
      sessions={sessions}
      selectedId={selected?.id}
      agentOpen={agentOpen}
      isDesktop={isDesktop}
      onClose={() => setRailOpen(false)}
      onSelect={(id) => {
        setSelectedId(id);
        setLauncher(null);
        setPreviewTicket(null);
        setSettingsOpen(false);
        setSkillsOpen(false);
        setBrainOpen(false);
        setAgentOpen(null);
        setSetupOpen(false);
        setAddTabOpen(false);
        setRailOpen(false);
      }}
      onNew={() => { setLauncher({ mode: 'ticket' }); setPreviewTicket(null); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setRailOpen(false); }}
      onOpenSettings={() => { setSettingsOpen(true); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setRailOpen(false); }}
      onOpenSkills={() => { setSkillsOpen(true); setSettingsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setRailOpen(false); }}
      onOpenBrain={() => { setBrainOpen(true); setSettingsOpen(false); setSkillsOpen(false); setSetupOpen(false); setRailOpen(false); }}
      onOpenSetup={() => { setSetupOpen(true); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSettingsOpen(false); setLauncher(null); setRailOpen(false); }}
      onPreviewTicket={(t) => { setPreviewTicket(t); setLauncher(null); setSettingsOpen(false); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setRailOpen(false); }}
      onOpenTriggers={() => { setLauncher({ mode: 'trigger' }); setPreviewTicket(null); setSettingsOpen(false); setSkillsOpen(false); setBrainOpen(false); setAgentOpen(null); setSetupOpen(false); setRailOpen(false); }}
      onOpenShortcuts={() => setShortcutsOpen(true)}
      onOpenAgent={(slug, tab) => { setAgentOpen(slug); setAgentTab(tab || 'home'); setAgentDraftName(''); setSelectedId(null); setSettingsOpen(false); setSkillsOpen(false); setBrainOpen(false); setSetupOpen(false); setLauncher(null); setPreviewTicket(null); setRailOpen(false); }}
      searchRef={searchRef}
      onArchive={(s) => setDialog({ type: 'archive', session: s })}
      onEdit={(s) => setDialog({ type: 'edit', session: s })}
      onRestore={(s) => api.patch(`/sessions/${s.id}`, { archived: false }).catch(() => {})}
      onRestart={restartSession}
      onDelete={(s) => setDialog({ type: 'delete', session: s })}
      config={config}
      conn={conn}
    />
  );

  // --app-height, not h-screen: 100vh ignores the mobile keyboard (lib/viewport.js)
  return (
    <div className="flex h-[var(--app-height)] overflow-hidden bg-bg font-sans text-fg">
      {/* Desktop: the rail is a fixed column. Phone: the same rail inside a
          start-edge Sheet (focus trap, Esc, backdrop tap, slides in from the
          side the text starts on). */}
      {isDesktop ? rail : (
        <Sheet open={railOpen} onOpenChange={setRailOpen}>
          <SheetContent side="start" showClose={false} className="w-[min(20rem,88vw)] gap-0 p-0" data-rail-drawer
            onEscapeKeyDown={(e) => { if (e.target.closest?.('[data-rail-search-open]')) e.preventDefault(); /* closes the search, not the drawer */ }}
          >
            <SheetTitle className="sr-only">{t('chrome.topbar.openSessions')}</SheetTitle>
            <SheetDescription className="sr-only">{t('chrome.topbar.openSessions')}</SheetDescription>
            {rail}
          </SheetContent>
        </Sheet>
      )}
      <main className="relative flex min-w-0 flex-1 flex-col">
        {/* mobile top bar: hamburger + current view — not shown over a session,
            where the session's header hosts the hamburger instead */}
        {!mainHasHamburger && (
          <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border bg-background px-2 md:hidden">
            <Button variant="ghost" size="icon" onClick={() => setRailOpen(true)} aria-label={t('chrome.topbar.openSessions')} className="text-muted-foreground">
              <Menu />
            </Button>
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
              {topBarTitle}
            </span>
          </div>
        )}
        {(conn !== 'open' || syncing) && (
          <div className="absolute top-2 end-3 z-40 inline-flex items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-xs text-muted-foreground shadow-pop" data-conn-state={conn !== 'open' ? conn : 'syncing'}>
            <span className={`size-1.5 rounded-full ${conn === 'open' ? 'bg-warn' : 'bg-err'}`} aria-hidden="true" />
            {/* CHATWS: once the link was up, both the retry wait and the attempt read
                "reconnecting…" — "host offline" is misleading when it is the PHONE
                that lost its network. RESUME: the screen under it is the cached one;
                the pill stays until the replay + the open chat's gap have landed. */}
            {reconnecting || syncing ? t('chrome.conn.reconnecting') : conn === 'connecting' ? t('chrome.conn.connecting') : t('chrome.conn.offline')}
          </div>
        )}
        {/* The keep-alive pool: the visible session plus the last few visited,
            hidden. It renders under every view (settings, launcher…) so coming
            back from one doesn't reload the session's tabs either. */}
        {/* rendered in a STABLE order (by id), not most-recent-first: React
            moves a keyed node to reorder it, and moving an iframe in the DOM
            reloads it — exactly what the pool exists to prevent */}
        {[...poolRef.current].sort().map((id) => {
          const s = sessions.find((x) => x.id === id);
          if (!s) return null;
          const visible = main === null && s.id === selected?.id;
          return (
            <div
              key={id}
              data-pool-session={id}
              className={visible ? 'flex min-h-0 flex-1' : 'kept-hidden absolute inset-0 flex'}
              {...(visible ? {} : { inert: '', 'aria-hidden': 'true' })}
            >
              <ScreenBoundary>
              <SessionView
                session={s}
                visible={visible}
                onEdit={(x) => setDialog({ type: 'edit', session: x })}
                onArchive={(x) => setDialog({ type: 'archive', session: x })}
                onRestore={(x) => api.patch(`/sessions/${x.id}`, { archived: false }).catch(() => {})}
                events={chats[s.id] || []}
                chatLoading={!chatLoaded[s.id] && !(chats[s.id]?.length)}
                addTabOpen={visible && addTabOpen}
                setAddTabOpen={setAddTabOpen}
              />
              </ScreenBoundary>
            </div>
          );
        })}
        <ScreenBoundary view={view} online={conn === 'open'}>
          <Suspense fallback={<ViewFallback />}>{main}</Suspense>
        </ScreenBoundary>
      </main>
      <VoiceHUD />
      <ScreenBoundary overlay online={conn === 'open'} onClose={() => { setQuickSwitcherOpen(false); setShortcutsOpen(false); setDialog(null); closeRowLook(); closeScreenTakeover(); }}>
      <Suspense fallback={null}>
      {quickSwitcherOpen && (
        <QuickSwitcher
          sessions={active}
          selectedId={selectedId}
          actions={paletteActions}
          onSelect={(id) => {
            setSelectedId(id);
            setQuickSwitcherOpen(false);
          }}
          onClose={() => setQuickSwitcherOpen(false)}
        />
      )}
      {rowLookOpen && <RowLayoutDialog />}
      {shortcutsOpen && <ShortcutsHelp onClose={() => setShortcutsOpen(false)} />}
      {dialog?.type === 'archive' && (
        <ArchiveDialog session={dialogSession} onClose={() => setDialog(null)} />
      )}
      {dialog?.type === 'edit' && (
        <EditSessionDialog session={dialogSession} onClose={() => setDialog(null)} />
      )}
      {dialog?.type === 'delete' && (
        <DeleteDialog
          session={dialogSession}
          onClose={() => setDialog(null)}
          onDeleted={(id) => {
            if (selectedId === id) setSelectedId(nextAfterDelete(id));
          }}
        />
      )}
      {/* The one interactive desktop modal — rail icon (global desktop), a
          session's side-panel "enlarge" (that session's own machine), or
          Take over on a request_screen card (same, plus the request
          context). Closing never answers the request. */}
      {storeState.screen.modal && <ScreenModal context={storeState.screen.modal} onClose={closeScreenTakeover} />}
      </Suspense>
      </ScreenBoundary>
      <ConfirmHost />
      <Toaster />
      <VaultAutoFill />
    </div>
  );
}
