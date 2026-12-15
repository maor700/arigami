// The start and the end of a turn, read from the chat log: every engine writes the same events there.
import { getSession, rebroadcast, sessionStateOf, setStanding, titleSourceOf, type Session } from './state.js';
import { factsOf, noteFacts } from './session-facts.js';
import * as brief from './session-brief.js';
import type { ErrorClass } from './supervisor.js';

interface ChatEvent { kind: string; seq: number; text?: string; isError?: boolean }

/** The first words of the first message, until the background call has a name. '' when the message is not the owner's own words. */
export function firstWords(text: string): string {
  const t = text.replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!t || /^[/[<]/.test(t)) return '';
  if (t.length <= 60) return t;
  const cut = t.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 30)).trimEnd()}…`;
}

const ends = new Map<string, number>(); // session → chat seq of its last finished turn

export function noteChatEvent(id: string, ev: ChatEvent, errorClass: (text: string) => ErrorClass): void {
  if (!['user', 'result', 'error', 'engine-switch', 'rewind'].includes(ev.kind)) return;
  const s = getSession(id);
  if (!s) return;
  if (ev.kind === 'engine-switch') {
    // The failure, or the spent quota, was the former engine's.
    noteFacts(id, { turnStartedAt: new Date().toISOString(), error: null });
    return rebroadcast(id);
  }
  if (ev.kind === 'rewind') {
    // How the last turn ended was about another version of the conversation. A flip has no message after it, so it is said here.
    noteFacts(id, { turnStartedAt: null, error: null });
    setStanding(id, { outcome: null, chatOutcome: null, ownerState: null, finishedAt: null });
    return;
  }
  if (ev.kind === 'user') {
    noteFacts(id, { turnStartedAt: new Date().toISOString(), error: null });
    const words = titleSourceOf(s) === 'placeholder' && /^scratch-\d+$/.test(s.title) ? firstWords(String(ev.text || '')) : '';
    if (words || s.outcome || s.chatOutcome || s.ownerState || s.finishedAt) setStanding(id, { outcome: null, chatOutcome: null, ownerState: null, finishedAt: null, ...(words ? { title: words, titleSource: 'placeholder' as const } : {}) });
    brief.turnStarted(id);
    return;
  }
  if (ev.kind === 'error' || ev.isError) {
    const cls = errorClass(String(ev.text || ''));
    const known = factsOf(id).error;
    // After a limit the host adds its own error line about it. That is still the same limit.
    if (!(known?.cls === 'limit' && cls === 'other')) noteFacts(id, { error: { cls, at: new Date().toISOString() } });
    return rebroadcast(id);
  }
  noteFacts(id, { error: null });
  // An engine can start a turn by itself, with no message: what was declared before the last turn ended is about an older turn.
  const stale = !!s.outcome && s.outcome.atSeq < (ends.get(id) || 0);
  ends.set(id, ev.seq);
  // What the chat said was about the turn before: the background call reads this one.
  setStanding(id, { finishedAt: new Date().toISOString(), chatOutcome: null, ...(stale ? { outcome: null } : {}) });
  brief.turnEnded(id);
  if (awaitsMerge(s)) void import('./api.js').then((m) => m.approvalContext(getSession(id))).catch(() => {});
}

/** The work moved after the approval, or the reviewers answered: worth another look (it asks GitHub when there is a pull request). */
const awaitsMerge = (s: Session): boolean => (s.metadata?.review as any)?.state === 'approved' && !s.metadata?.merged;

export function forgetTurns(id: string): void {
  ends.delete(id);
  brief.forget(id);
}

/** The supervisor's sweep read the slow facts. The error is taken only when no event told it: after a restart. */
export function noteSweep(id: string, v: { lastErrorClass?: ErrorClass | null; accountsExhausted?: boolean; budgetExceeded?: boolean }): void {
  const s = getSession(id);
  if (!s) return;
  const changed = noteFacts(id, {
    accountsExhausted: !!v.accountsExhausted,
    budgetExceeded: !!v.budgetExceeded,
    ...(v.lastErrorClass && !factsOf(id).error ? { error: { cls: v.lastErrorClass, at: s.updatedAt } } : {}),
  });
  const { state, reason } = sessionStateOf(s);
  if (noteFacts(id, { swept: `${state}/${reason}` }) || changed) rebroadcast(id);
}
