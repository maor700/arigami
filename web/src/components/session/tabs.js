import { t } from '../../lib/i18n.js';

// Built-in "Changes" tab id — distinguishes it from agent-opened tabs.
export const CHANGES_TAB_ID = '__changes';
// Built-in "Orchestration" tab id — auto-appears on any session that has workers.
export const ORCH_TAB_ID = '__orchestration';

// Resolve the tab list for a session: the base tabs (defaulting to a single
// Session tab) plus a built-in "Changes" tab inserted right after Session —
// UNLESS the agent already opened a tab titled "Changes" (don't duplicate).
// When the session has workers (hasChildren), an "Orchestration" tab follows it.
export function resolveTabs(session, hasChildren = false) {
  const base = session.tabs?.length
    ? session.tabs
    : [{ id: '__session', type: 'session', title: t('rail.tabSession') }];
  const hasChanges = base.some((tb) => tb.type === 'changes' || tb.id === CHANGES_TAB_ID);
  const sessionIdx = base.findIndex((tb) => tb.type === 'session');
  const inserts = [];
  if (!hasChanges)
    inserts.push({ id: CHANGES_TAB_ID, type: 'changes', title: t('rail.tabChanges'), builtIn: true });
  if (hasChildren)
    inserts.push({ id: ORCH_TAB_ID, type: 'orchestration', title: t('rail.tabOrchestration'), builtIn: true });
  if (!inserts.length) return base;
  if (sessionIdx === -1) return [...base, ...inserts];
  return [...base.slice(0, sessionIdx + 1), ...inserts, ...base.slice(sessionIdx + 1)];
}
