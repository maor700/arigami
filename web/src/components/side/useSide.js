import { useIsDesktop } from '../../lib/useMedia.js';
import { isSideOpen, ofSession, pinTab, setSide, setView, sideViews, unpinTab, useSideState, OVERVIEW } from '../../lib/side.js';

const STRIP = '2.75rem';
const STRIP_AS_TARGET = '6rem';

/** The side of one session: what it can show, what it shows now, and everything that changes it. null on a phone and on an agent's page. */
export function useSide({ session, tabs, activeTabId, onActivate, project, enabled }) {
  const desktop = useIsDesktop();
  const state = useSideState();
  if (!enabled || !desktop) return null;
  const { tabs: pins, view } = ofSession(state, session.id);
  const { home, views, rest, current } = sideViews({ tabs, project, pins, view });
  const shown = isSideOpen(state) && current !== activeTabId;
  const kind = current === home ? 'home' : 'tab';
  const chat = tabs.find((x) => x.type === 'session');
  // What the side shows cannot be the open tab too, so asking for it here goes back to the chat.
  const leave = (id) => { if (id === activeTabId && chat) onActivate(chat); };
  return {
    home, views, rest, current, shown, kind,
    dragging: state.drag,
    columns: shown ? `min(${state.width[kind]}px, 55%)` : state.drag ? STRIP_AS_TARGET : STRIP,
    width: state.width[kind],
    resize: (px) => setSide((s) => ({ width: { ...s.width, [kind]: px } })),
    select: (id) => { leave(id); setView(session.id, id); setSide({ open: true }); },
    pin: (id) => { leave(id); if (id === home) { setView(session.id, id); setSide({ open: true }); } else pinTab(session.id, id); },
    remove: (id) => unpinTab(session.id, id),
    fold: () => setSide({ open: false }),
    expand: (id) => { const tab = tabs.find((x) => x.id === id); if (tab) onActivate(tab); },
    isTab: (id) => id !== OVERVIEW,
  };
}
