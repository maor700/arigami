import { t } from '../../lib/i18n.js';

// Built-in "Changes" tab id — distinguishes it from agent-opened tabs.
export const CHANGES_TAB_ID = '__changes';
// The built-in project tab of a session that manages a project.
export const ORCH_TAB_ID = '__orchestration';

/** The session manages a project: it has sessions of its own, or a project folder that is still empty. Its helpers do not count. */
export const managesProject = (session, { sessions, folders }) =>
  sessions.some((s) => s.metadata?.master === session.id && !s.subagentOf) || folders.some((f) => f.controllerSessionId === session.id);

// Resolve the tab list for a session: the base tabs (defaulting to a single
// Session tab) plus a built-in "Changes" tab inserted right after Session —
// UNLESS the agent already opened a tab titled "Changes" (don't duplicate).
// A session that manages a project also gets the project tab after it.
export function resolveTabs(session, project = false) {
  const base = session.tabs?.length
    ? session.tabs
    : [{ id: '__session', type: 'session', title: t('rail.tabSession') }];
  const hasChanges = base.some((tb) => tb.type === 'changes' || tb.id === CHANGES_TAB_ID);
  const sessionIdx = base.findIndex((tb) => tb.type === 'session');
  const inserts = [];
  if (!hasChanges)
    inserts.push({ id: CHANGES_TAB_ID, type: 'changes', title: t('rail.tabChanges'), builtIn: true });
  if (project)
    inserts.push({ id: ORCH_TAB_ID, type: 'orchestration', title: t('rail.tabOrchestration'), builtIn: true });
  if (!inserts.length) return base;
  if (sessionIdx === -1) return [...base, ...inserts];
  return [...base.slice(0, sessionIdx + 1), ...inserts, ...base.slice(sessionIdx + 1)];
}

/** The name a tab shows, in the tab bar, in the side and in the menus. */
export const tabLabel = (tab) =>
  tab.type === 'session' ? (tab.title && tab.title !== 'Session' ? tab.title : t('rail.tabSession'))
  : tab.type === 'changes' ? tab.title || t('rail.tabChanges')
  : tab.type === 'orchestration' ? tab.title || t('rail.tabOrchestration')
  : tab.type === 'subagent' ? tab.title || t('sub.label')
  : tab.title || tab.type;
