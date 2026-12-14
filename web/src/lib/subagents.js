// The helpers of a session (server/lib/subagents.ts): what the chat, the side and the list show of them.
import { t } from './i18n.js';

export { openHelper } from './go.js';

export const SUB_ORDER = ['approve', 'work', 'fail', 'done', 'stopped'];
export const helpersOf = (session) => session?.subagents || [];
export const helperOf = (session, id) => helpersOf(session).find((x) => x.id === id) || null;

/** "One working · 2 finished", in the order the card shows them. */
export function countText(list) {
  return SUB_ORDER.map((state) => {
    const n = list.filter((x) => x.state === state).length;
    return n === 0 ? '' : n === 1 ? t(`sub.count.${state}One`) : t(`sub.count.${state}`, { n });
  }).filter(Boolean).join(' · ');
}

/**
 * The chat says once that helpers started (decision 21): the lines a turn wrote one after the other become one.
 * Pure. Returns the same array when there is nothing to join.
 */
export function joinAgentLines(events) {
  if (!events.some((e, i) => e.kind === 'agents' && events[i + 1]?.kind === 'agents')) return events;
  const out = [];
  for (const e of events) {
    const last = out[out.length - 1];
    if (e.kind === 'agents' && last?.kind === 'agents') out[out.length - 1] = { ...last, ids: [...(last.ids || []), ...(e.ids || [])], titles: [...(last.titles || []), ...(e.titles || [])] };
    else out.push(e);
  }
  return out;
}
