// Where a session stands, in words and looks. The host computes `session.sessionState` (server/session-state.ts); this
// turns it into a name, an icon and a colour, with the owner's own changes to them (GET /__api/states).
import { t } from '../../lib/i18n.js';

// By priority, the order the host uses. The first four wait for the owner.
export const STATE_IDS = ['screen', 'ask', 'approve', 'fail', 'work', 'wait', 'done', 'finished'];
const NEEDS = new Set(STATE_IDS.slice(0, 4));

export const COLORS = { ask: 'st-ask', approve: 'st-approve', merge: 'st-merge', fail: 'st-fail', work: 'st-work', done: 'st-done', wait: 'st-wait' };

const FIRST_ICON = { done: 'answer', finished: 'done' };
const FIRST_COLOR = { screen: 'ask', finished: 'done' };
const FIRST_LOOK = STATE_IDS.map((id) => ({ id, name: '', icon: FIRST_ICON[id] || id, color: FIRST_COLOR[id] || id }));
const indexes = new WeakMap();
const NONE = [];
function indexOf(states) {
  const key = states || NONE;
  let byId = indexes.get(key);
  if (!byId) indexes.set(key, (byId = new Map([...FIRST_LOOK, ...key].map((s) => [s.id, s]))));
  return byId;
}

/** A host up to 0.38 has a state "merge" too. */
export function stateOf(session) {
  const { state = 'quiet', reason } = session?.sessionState || {};
  return state !== 'merge' ? state : reason === 'merge-pending' ? 'approve' : 'quiet';
}
/** The owner approved the branch here, and the merge button is what is left. */
export const mergesHere = (session) => session?.sessionState?.reason === 'merge-pending';
export const needsOwner = (session) => NEEDS.has(stateOf(session));
/** The last turn ended with something that the owner did not read. "Finished" stays after that, and "New answer" goes. */
export const isUnread = (session) => ['done', 'finished'].includes(stateOf(session)) && !!session.finishedAt && !(session.seenAt >= session.finishedAt);

/** The name of a state definition: the owner's, or the cockpit's own word. */
export const stateName = (def) => def.name || (STATE_IDS.includes(def.id) ? t(`state.${def.id}`) : '');

/**
 * How a session's state looks. `label` is '' when there is nothing to say: a quiet session, or a state the owner hid.
 * `need`: it waits for the owner. `hot`: it deserves a look, so the name is bold.
 */
export function lookOf(session, states) {
  const ss = session?.sessionState;
  const state = stateOf(session);
  const need = NEEDS.has(state);
  const byId = indexOf(states);
  const def = (ss?.stateId && byId.get(ss.stateId)) || byId.get(state);
  const label = !def || (def.hidden && !need) ? '' : stateName(def);
  return { state, label, need, hot: need || (!!label && (state === 'done' || isUnread(session))), icon: def?.icon || state, color: COLORS[def?.color] || COLORS.wait };
}

/** The host's reason code as a sentence. A code that this cockpit does not know, from a newer host, gives the word of the state. */
export function reasonText(sessionState) {
  if (!sessionState?.reason) return '';
  const { state, reason, subagent } = sessionState;
  const key = state === 'fail' && reason === 'limit' ? 'state.reason.limitLost' : `state.reason.${reason}`;
  const found = t(key);
  const text = found !== key ? found : STATE_IDS.includes(state) ? t(`state.${state}`) : '';
  // One of the session's helpers asks: the session says which one (server/lib/subagents.ts).
  return subagent?.title && text ? t('sub.asks', { name: subagent.title, what: text }) : text;
}

/** How the last turn ended: what the chat says, where that decided the state (server/session-state.ts), else what the agent declared. */
export const saidOutcome = (session) => (session?.sessionState?.sourceEvent === 'chat' ? session.chatOutcome : session?.outcome) || null;

/** The one line that says what is going on: what is asked, what it waits for, or what the summary says happens now. */
export function nowText(session) {
  const state = stateOf(session);
  const said = saidOutcome(session);
  if (state === 'ask' && said?.ask) return said.ask;
  if (state === 'wait' && said?.on) return said.on;
  return session.brief?.now || (state !== 'quiet' && state !== 'done' && state !== 'finished' && state !== 'work' ? reasonText(session.sessionState) : '');
}

const SCRATCH = /^scratch-\d+$/;
/** Until somebody or something names the session, the host's scratch-N is not a name. */
export const isUnnamed = (session) => !session?.title?.trim() || (session.titleSource === 'placeholder' && SCRATCH.test(session.title.trim()));
export const sessionTitle = (session) => (isUnnamed(session) ? t('session.unnamed') : session.title.trim());
