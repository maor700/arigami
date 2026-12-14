// What sits beside the chat, on this device: open or folded, how wide, and for each session the tabs the owner brought there.
import { useSyncExternalStore } from 'react';
import { ORCH_TAB_ID } from '../components/session/tabs.js';

export const OVERVIEW = 'overview';
export const WIDTH_LIMITS = [264, 720];
const KEY = 'arigami-side';
const SESSIONS_KEPT = 60;
// Below this a chat with a side next to it is too narrow to read, so the side starts folded.
const ROOMY = 1100;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const width = (v, fallback) => (Number.isFinite(v) ? Math.min(WIDTH_LIMITS[1], Math.max(WIDTH_LIMITS[0], Math.round(v))) : fallback);

function read() {
  let raw = {};
  try { raw = obj(JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { /* no storage, or not JSON */ }
  const sessions = {};
  for (const [id, s] of Object.entries(obj(raw.sessions)))
    sessions[id] = { tabs: Array.isArray(s?.tabs) ? s.tabs.filter((x) => typeof x === 'string') : [], view: typeof s?.view === 'string' ? s.view : null };
  return {
    open: typeof raw.open === 'boolean' ? raw.open : null,
    width: { home: width(raw.width?.home, 320), tab: width(raw.width?.tab, 480) },
    cards: obj(raw.cards),
    sessions,
  };
}

// `drag`: the tab that is being dragged. `sheet`: the overview is open on a phone. `full`: the sessions whose whole summary is open.
// `asked`: {session, card}, a card the owner opened by hand, so it shows although it has nothing yet. `reveal`: the card to scroll to.
let state = { ...read(), drag: null, sheet: false, asked: null, reveal: null, full: {} };
const listeners = new Set();
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const getSide = () => state;
export const useSideState = () => useSyncExternalStore(subscribe, getSide, getSide);

export function setSide(patch) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  const { open, width: w, cards, sessions } = state;
  try { localStorage.setItem(KEY, JSON.stringify({ open, width: w, cards, sessions })); } catch { /* no storage */ }
  for (const fn of listeners) fn();
}

export const isSideOpen = (s = state) => s.open ?? (typeof innerWidth !== 'number' || innerWidth >= ROOMY);
export const ofSession = (s, id) => s.sessions[id] || { tabs: [], view: null };

const patchSession = (id, patch) => (s) => {
  const { [id]: cur, ...others } = s.sessions;
  const kept = Object.entries(others).slice(1 - SESSIONS_KEPT); // the oldest go first: the one that changes is written last
  return { sessions: { ...Object.fromEntries(kept), [id]: { tabs: [], view: null, ...cur, ...patch } } };
};
export const setView = (id, view) => setSide((s) => patchSession(id, { view })(s));
export const pinTab = (id, tabId) => setSide((s) => ({ open: true, ...patchSession(id, { view: tabId, tabs: [...new Set([...ofSession(s, id).tabs, tabId])] })(s) }));
export const unpinTab = (id, tabId) => setSide((s) => patchSession(id, { view: null, tabs: ofSession(s, id).tabs.filter((x) => x !== tabId) })(s));

/** Opens the overview at one card, also at a card that is not shown yet. `sheet`: the overview is a sheet, on a phone. */
export const revealCard = (id, card, { sheet = false } = {}) =>
  setSide((s) => ({ ...(sheet ? { sheet } : { open: true, ...patchSession(id, { view: null })(s) }), reveal: card, asked: { session: id, card } }));

/** A tab that opens in a window of its own, and the chat itself, have no place beside the chat. */
export const canSitBeside = (tab) => tab.type !== 'session' && !isExternal(tab);
export const isExternal = (tab) =>
  tab.external === true || tab.badge === 'external' || tab.badge === '↗' || (typeof tab.badge === 'object' && tab.badge?.type === 'external');

/**
 * What the side can show and what it shows.
 * The first view is the project for the session that manages one, and the overview for any other. A pinned tab that closed is left out.
 */
export function sideViews({ tabs, project, pins, view }) {
  const home = project ? ORCH_TAB_ID : OVERVIEW;
  const fit = tabs.filter((x) => x.id !== home && canSitBeside(x));
  const views = [home, ...pins.filter((id) => fit.some((x) => x.id === id))];
  return { home, views, rest: fit.filter((x) => !views.includes(x.id)), current: views.includes(view) ? view : home };
}

/** Where a tab is on the screen. What is open as a tab is never shown beside itself, so the side steps aside for it. */
export const placeOf = (tabId, { activeTabId, current, shown }) => (tabId === activeTabId ? 'main' : shown && tabId === current ? 'side' : 'hidden');
