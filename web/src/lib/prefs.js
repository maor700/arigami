// User preferences: localStorage-backed, useSyncExternalStore (mirrors store.js).
// Global defaults (theme, terminal font/dir/theme, rail width) plus per-session
// terminal overrides (each terminal can flip its own dir + light/dark).
import { useSyncExternalStore } from 'react';
import { logoDataUri, DEFAULT_ACCENT, DEFAULT_LOGO } from './logos.js';
import { CHAT_TEXT, chatScale, migrateChatText } from './chatText.js';
import { defaultLayout, sanitizeLayout } from './rowLayout.js';
import { langDir, resolveLang, isLangId, isVoiceLangId, resolveVoiceLang } from './langs.js';

const KEY = 'arigami-prefs';

export const PREF_LIMITS = { chat: [CHAT_TEXT.min, CHAT_TEXT.max], rail: [180, 420] };

// UI size: one factor on the root font-size, so everything measured in rem/em
// (the rail, chrome, settings) grows together. The chat output has its own
// px size (chatTextSize) and is untouched by this.
export const UI_SCALES = { small: 0.875, medium: 1, large: 1.15 };
export const UI_SCALE_IDS = ['small', 'medium', 'large'];
export const isUiScale = (v) => UI_SCALE_IDS.includes(v);

const DEFAULTS = {
  themeMode: 'system', // app chrome choice: 'system' (follows prefers-color-scheme) | 'light' | 'dark'
  theme: 'dark', // app chrome as RENDERED: 'light' | 'dark' — derived from themeMode (dark when no system signal)
  termTheme: 'auto', // default chat theme: 'auto' (follows the app theme) | 'light' | 'dark'
  chatTextSize: CHAT_TEXT.def, // px, clamped 12–20 — the chat prose size; --chat-scale on <html> (index.css)
  termDir: 'auto', // default terminal direction: 'auto' | 'ltr' | 'rtl'
  railWidth: 264, // px, clamped 180–420
  uiScale: 'medium', // whole-UI size incl. the rail: 'small' | 'medium' | 'large' → --ui-scale on <html> (rem)
  termOverrides: {}, // { [sessionId]: { dir?, theme? } } — per-terminal overrides
  voiceAutoSend: false, // auto-send voice prompts without confirmation
  voiceMicId: '', // preferred microphone deviceId ('' = system default)
  voiceMode: 'hold', // 'hold' (push-to-talk, hold the key) | 'toggle' (press to start/stop)
  voiceLang: 'auto', // 'auto' (= the UI language) | ISO code from langs.VOICE_LANGS — the language the mic listens in
  voiceHotkey: 'Cmd+Shift+V', // keyboard shortcut to start recording
  voiceReadAloud: false, // stage 1b: speak the agent's answers (needs a TTS source: a host provider or the browser voice)
  voiceBrowserTts: false, // stage 1b: the browser's speechSynthesis counts as a (free) TTS source
  ticketPresets: [], // [{ id, name, filters }] — saved launcher ticket filters
  ticketDefaultPresetId: '', // id of the preset applied when the launcher opens
  sessionPresets: [], // [{ id, name, engine, skill, model, effort }] — saved launcher session options
  sessionDefaultPresetId: '', // id of the preset applied when the launcher opens, any tab
  sessionDefaultPresetByMode: { ticket: '', empty: '', trigger: '' }, // per-launcher-tab override
  autonomyWarningDismissed: false, // "don't show again" for the autonomous-trigger warning
  lineCommentHintDone: false, // the touch hint "tap a line number to comment" goes once a line comment was added
  launcherPermissionMode: '', // the launcher's last-picked permission mode ('' = never picked → bypassPermissions)
  usageExpanded: false, // rail usage panel: collapsed = one 5h-session line, expanded = full session+week charts
  changesDiffLayout: '', // Changes tab diff: '' (split on desktop, inline on a phone) | 'split' | 'inline'
  changesView: 'guide', // Changes tab with an explanation: 'guide' (files grouped under features, one scroll) | 'files' (one file at a time)
  searchChats: false, // the list's search also looks inside the conversations
  rowLayout: defaultLayout(), // what a session row shows and where (lib/rowLayout.js, edited in RowLayoutDialog.jsx)
  listOrder: 'manual', // the sessions list: 'manual' (sections, as the owner ordered them) | 'status' (grouped by session.status)
  briefFields: { goal: true, done: true, decided: true, open: true, next: true }, // what the full summary shows; the short one always shows
  floatBrowser: true, // the agent's browser as a small window over the chat (FloatingBrowser.jsx)
  floatBrowserAt: '', // the corner it was dragged to: 'bottom-end' | 'bottom-start' | 'top-end' | 'top-start' ('' = by screen)
  floatBrowserMin: null, // shrunk to its title bar: true | false (null = by screen)
  accent: '', // brand accent hex (#rrggbb); '' = built-in default (jade)
  logo: DEFAULT_LOGO, // origami logo preset: 'star' (brand) | 'crane' | 'fold' | 'plane' | 'boat'
  // 'auto' (browser language: Hebrew on a he browser, else English) | 'en' | 'he' —
  // drives strings + text direction. First-run testers on Hebrew phones were
  // dropped into English with the switch buried in Settings, so a fresh profile
  // follows the browser. An explicit pick in Settings (or the pair screen's
  // toggle) always wins.
  language: 'auto',
};

export const EMPTY_TICKET_FILTERS = {
  assignee: 'me', // 'me' | 'any'
  state: '', // '' | backlog | unstarted | started | completed | canceled (or a status name)
  priority: '', // '' | '0'..'4'
  labels: [], // tag names (multi-select)
  labelOp: 'or', // 'and' | 'or' — how to combine labels
  query: '', // free-text search
  orderBy: 'updatedAt', // 'updatedAt' | 'createdAt' (drives recent-first sort)
  hideOpen: false, // hide tickets that already have an open host session (client-side)
};

export function sanitizeFilters(f) {
  const o = f && typeof f === 'object' ? f : {};
  // Back-compat: a legacy single `label` string reads as a one-element OR set,
  // so old presets (and the built-in) keep working.
  const labels = Array.isArray(o.labels)
    ? o.labels.filter((x) => typeof x === 'string' && x).slice(0, 20)
    : typeof o.label === 'string' && o.label
      ? [o.label]
      : [];
  return {
    assignee: o.assignee === 'any' ? 'any' : 'me',
    state: typeof o.state === 'string' ? o.state : '',
    priority: ['0', '1', '2', '3', '4'].includes(String(o.priority)) ? String(o.priority) : '',
    labels,
    labelOp: o.labelOp === 'and' ? 'and' : 'or',
    query: typeof o.query === 'string' ? o.query : '',
    orderBy: o.orderBy === 'createdAt' ? 'createdAt' : 'updatedAt',
    hideOpen: o.hideOpen === true || o.hideOpen === 'true',
  };
}

function sanitizePresets(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => p && typeof p === 'object' && p.id && p.name)
    .slice(0, 50)
    .map((p) => ({ id: String(p.id), name: String(p.name).slice(0, 40), filters: sanitizeFilters(p.filters) }));
}

function sanitizeSessionOptions(o) {
  const p = o && typeof o === 'object' ? o : {};
  return {
    // '' = claude (the default engine) — same "unset means claude" rule the
    // server's pickEngine() uses, so a preset saved before engines existed
    // keeps launching Claude sessions.
    engine: p.engine === 'codex' || p.engine === 'gemini' ? p.engine : '',
    skill: typeof p.skill === 'string' ? p.skill : '',
    model: typeof p.model === 'string' ? p.model : '',
    effort: typeof p.effort === 'string' ? p.effort : '',
    ...(typeof p.folderName === 'string' && p.folderName.trim() ? { folderName: p.folderName.trim() } : {}),
  };
}

function sanitizeSessionPresets(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => p && typeof p === 'object' && p.id && p.name)
    .slice(0, 50)
    .map((p) => ({ id: String(p.id), name: String(p.name).slice(0, 40), ...sanitizeSessionOptions(p) }));
}

const LAUNCHER_MODES = ['ticket', 'empty', 'trigger'];
function sanitizeByMode(o) {
  const p = o && typeof o === 'object' ? o : {};
  const out = {};
  for (const mode of LAUNCHER_MODES) out[mode] = typeof p[mode] === 'string' ? p[mode] : '';
  return out;
}

function sanitizeVoiceLang(v) {
  return isVoiceLangId(v) ? v : DEFAULTS.voiceLang;
}

function clamp(n, lo, hi, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, v));
}

function sanitizeOverrides(o) {
  const out = {};
  if (o && typeof o === 'object') {
    for (const [id, v] of Object.entries(o)) {
      if (!v || typeof v !== 'object') continue;
      const e = {};
      if (['auto', 'ltr', 'rtl'].includes(v.dir)) e.dir = v.dir;
      if (['light', 'dark'].includes(v.theme)) e.theme = v.theme;
      if (Object.keys(e).length) out[id] = e;
    }
  }
  return out;
}

// The OS colour scheme: 'light' only when the browser says so, else 'dark'
// (no signal, SSR/tests → the brand default).
export function systemTheme() {
  try {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) return 'light';
  } catch {
    /* no matchMedia */
  }
  return 'dark';
}

// A store written before `themeMode` existed carries an explicit light/dark —
// that stays an explicit choice. A fresh store (nothing saved) follows the system.
export function resolveThemeMode(p) {
  if (['system', 'light', 'dark'].includes(p.themeMode)) return p.themeMode;
  return p.theme === 'light' || p.theme === 'dark' ? p.theme : 'system';
}

function sanitize(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const themeMode = resolveThemeMode(p);
  return {
    themeMode,
    theme: themeMode === 'system' ? systemTheme() : themeMode,
    termTheme: p.termTheme === 'light' || p.termTheme === 'dark' ? p.termTheme : 'auto',
    chatTextSize: migrateChatText(p),
    termDir: ['auto', 'ltr', 'rtl'].includes(p.termDir) ? p.termDir : DEFAULTS.termDir,
    railWidth: clamp(p.railWidth, PREF_LIMITS.rail[0], PREF_LIMITS.rail[1], DEFAULTS.railWidth),
    uiScale: isUiScale(p.uiScale) ? p.uiScale : DEFAULTS.uiScale,
    termOverrides: sanitizeOverrides(p.termOverrides),
    voiceAutoSend: p.voiceAutoSend === true,
    voiceMicId: typeof p.voiceMicId === 'string' ? p.voiceMicId : DEFAULTS.voiceMicId,
    voiceMode: ['hold', 'toggle'].includes(p.voiceMode) ? p.voiceMode : DEFAULTS.voiceMode,
    voiceLang: sanitizeVoiceLang(p.voiceLang ?? p.voiceLanguage), // `voiceLanguage` = pre-VOICE1 name of the same pref
    voiceHotkey: typeof p.voiceHotkey === 'string' && p.voiceHotkey ? p.voiceHotkey : DEFAULTS.voiceHotkey,
    voiceReadAloud: p.voiceReadAloud === true,
    voiceBrowserTts: p.voiceBrowserTts === true,
    ticketPresets: sanitizePresets(p.ticketPresets),
    ticketDefaultPresetId: typeof p.ticketDefaultPresetId === 'string' ? p.ticketDefaultPresetId : '',
    sessionPresets: sanitizeSessionPresets(p.sessionPresets),
    sessionDefaultPresetId: typeof p.sessionDefaultPresetId === 'string' ? p.sessionDefaultPresetId : '',
    sessionDefaultPresetByMode: sanitizeByMode(p.sessionDefaultPresetByMode),
    autonomyWarningDismissed: p.autonomyWarningDismissed === true,
    lineCommentHintDone: p.lineCommentHintDone === true,
    launcherPermissionMode: ['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(p.launcherPermissionMode) ? p.launcherPermissionMode : '',
    usageExpanded: p.usageExpanded === true,
    changesDiffLayout: ['split', 'inline'].includes(p.changesDiffLayout) ? p.changesDiffLayout : '',
    changesView: p.changesView === 'files' ? 'files' : 'guide',
    searchChats: p.searchChats === true,
    rowLayout: sanitizeLayout(p.rowLayout),
    listOrder: p.listOrder === 'status' ? 'status' : 'manual',
    briefFields: Object.fromEntries(Object.keys(DEFAULTS.briefFields).map((k) => [k, p.briefFields?.[k] !== false])),
    floatBrowser: p.floatBrowser !== false,
    floatBrowserAt: /^(bottom|top)-(start|end)$/.test(p.floatBrowserAt) ? p.floatBrowserAt : '',
    floatBrowserMin: typeof p.floatBrowserMin === 'boolean' ? p.floatBrowserMin : null,
    accent: /^#[0-9a-fA-F]{6}$/.test(p.accent) ? p.accent : '',
    // No UI exposes a logo picker (Appearance.jsx keeps it out — SETTINGS-IA
    // §1.1 #4), so a stored `logo` can only be a leftover from a browser that
    // visited before the brand default flipped to 'star' — never an explicit
    // user choice. Ignore whatever's saved and always resolve to the current
    // DEFAULT_LOGO, so changing the brand default isn't silently pinned by
    // old localStorage. Once a picker ships, go back to
    // `isLogoId(p.logo) ? p.logo : DEFAULT_LOGO` to respect a real choice.
    logo: DEFAULT_LOGO,
    language: p.language === 'auto' || isLangId(p.language) ? p.language : 'auto',
  };
}

function read() {
  try {
    return sanitize(JSON.parse(localStorage.getItem(KEY) || '{}'));
  } catch {
    return { ...DEFAULTS };
  }
}

let state = read();
const listeners = new Set();

// No-DOM guard: the same modules are imported by `bun test` (S2 renders the
// setup components with react-dom/server), where `document` doesn't exist.
const HAS_DOM = typeof document !== 'undefined' && !!document.documentElement;

function applyTheme() {
  if (!HAS_DOM) return;
  document.documentElement.dataset.theme = state.theme;
}

// Brand accent + origami favicon. A custom accent overrides --color-brand on the
// root; every accent tint in index.css is a color-mix off that var, so one hex
// rebrands the whole UI. The favicon can't read CSS vars, so it's baked from the
// resolved accent + logo preset.
function applyBranding() {
  if (!HAS_DOM) return;
  const root = document.documentElement;
  if (state.accent) root.style.setProperty('--color-brand', state.accent);
  else root.style.removeProperty('--color-brand');
  root.style.setProperty('--ui-scale', String(UI_SCALES[state.uiScale] || 1));
  root.style.setProperty('--chat-scale', String(chatScale(state.chatTextSize)));
  root.setAttribute('dir', langDir(state.language));
  root.setAttribute('lang', resolveLang(state.language));
  const link = document.querySelector("link[rel='icon']");
  if (link) link.setAttribute('href', logoDataUri(state.logo, state.accent || DEFAULT_ACCENT));
  const meta = document.querySelector("meta[name='theme-color']");
  if (meta) meta.setAttribute('content', state.accent || DEFAULT_ACCENT);
}
applyTheme(); // set before first paint
applyBranding();

// Follow the OS while themeMode is 'system' (a phone that switches at sunset).
if (HAS_DOM && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
  try {
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => {
      if (state.themeMode !== 'system') return;
      const next = systemTheme();
      if (next === state.theme) return;
      state = { ...state, theme: next };
      applyTheme();
      for (const fn of listeners) fn();
    };
    mq.addEventListener?.('change', onChange);
  } catch {
    /* old browsers */
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const getPrefs = () => state;

/**
 * The theme the cockpit is actually rendering in, 'light' | 'dark'.
 *
 * Exported because an extension TAB needs it: it is a separate document in a
 * sandboxed iframe, so it cannot read our CSS variables, and
 * `prefers-color-scheme` is the wrong signal — it reports the OS preference,
 * which is routinely the opposite of the theme chosen here. The shell hands
 * this over in the tab context instead.
 */
export const currentTheme = () => (state.theme === 'light' ? 'light' : 'dark');

export function setPrefs(patch) {
  // An explicit `theme: 'light'|'dark'` (settings, palette toggle, extension
  // bridge) is a choice: it becomes the mode. 'system' goes through themeMode.
  if (patch && (patch.theme === 'light' || patch.theme === 'dark') && !('themeMode' in patch)) patch = { ...patch, themeMode: patch.theme };
  state = sanitize({ ...state, ...patch });
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* storage may be unavailable */
  }
  applyTheme();
  applyBranding();
  for (const fn of listeners) fn();
}

export function usePrefs() {
  return useSyncExternalStore(subscribe, getPrefs, getPrefs);
}

// Effective terminal view for a session: per-session override wins over the
// global default. Pure — pass the prefs object from usePrefs() so it's reactive.
export function termViewFrom(prefs, sessionId) {
  const ov = (prefs.termOverrides && prefs.termOverrides[sessionId]) || {};
  return {
    dir: ov.dir || prefs.termDir,
    theme: ov.theme || (prefs.termTheme === 'light' || prefs.termTheme === 'dark' ? prefs.termTheme : prefs.theme === 'light' ? 'light' : 'dark'),
  };
}

// Set a per-session terminal override ({dir} and/or {theme}).
export function setTermOverride(sessionId, patch) {
  const cur = (state.termOverrides && state.termOverrides[sessionId]) || {};
  setPrefs({ termOverrides: { ...state.termOverrides, [sessionId]: { ...cur, ...patch } } });
}

// The language the mic listens in right now (VOICE1): the explicit pick, else
// the UI language. Pure — pass the prefs object from usePrefs() to stay reactive.
export function voiceLangFrom(prefs = state) {
  return resolveVoiceLang(prefs.voiceLang, prefs.language);
}

// ---- launcher ticket-filter presets ----------------------------------------
function newId() {
  try {
    return crypto.randomUUID();
  } catch {
    return 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

// Save a named preset (new), return its id. makeDefault marks it the default.
export function saveTicketPreset(name, filters, makeDefault = false) {
  const id = newId();
  const preset = { id, name, filters: sanitizeFilters(filters) };
  const patch = { ticketPresets: [...state.ticketPresets, preset] };
  if (makeDefault) patch.ticketDefaultPresetId = id;
  setPrefs(patch);
  return id;
}

export function deleteTicketPreset(id) {
  setPrefs({
    ticketPresets: state.ticketPresets.filter((p) => p.id !== id),
    ...(state.ticketDefaultPresetId === id ? { ticketDefaultPresetId: '' } : {}),
  });
}

export function setDefaultTicketPreset(id) {
  setPrefs({ ticketDefaultPresetId: state.ticketDefaultPresetId === id ? '' : id });
}

// ---- launcher session-options (skill/model/effort) presets -----------------
// Save a named preset (new), return its id. makeDefault marks it the default.
export function saveSessionPreset(name, options, makeDefault = false) {
  const id = newId();
  const preset = { id, name, ...sanitizeSessionOptions(options) };
  const patch = { sessionPresets: [...state.sessionPresets, preset] };
  if (makeDefault) patch.sessionDefaultPresetId = id;
  setPrefs(patch);
  return id;
}

export function deleteSessionPreset(id) {
  const byMode = { ...state.sessionDefaultPresetByMode };
  for (const mode of LAUNCHER_MODES) if (byMode[mode] === id) byMode[mode] = '';
  setPrefs({
    sessionPresets: state.sessionPresets.filter((p) => p.id !== id),
    ...(state.sessionDefaultPresetId === id ? { sessionDefaultPresetId: '' } : {}),
    sessionDefaultPresetByMode: byMode,
  });
}

export function setDefaultSessionPreset(id) {
  setPrefs({ sessionDefaultPresetId: state.sessionDefaultPresetId === id ? '' : id });
}

// Per-launcher-tab default (ticket / empty / trigger) — overrides the
// any-tab default above when set for that specific tab.
export function setModeDefaultSessionPreset(mode, id) {
  if (!LAUNCHER_MODES.includes(mode)) return;
  const cur = state.sessionDefaultPresetByMode[mode];
  setPrefs({
    sessionDefaultPresetByMode: { ...state.sessionDefaultPresetByMode, [mode]: cur === id ? '' : id },
  });
}
