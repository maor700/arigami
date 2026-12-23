import { test, expect, describe } from 'bun:test';
import { sessionState, STATE_ORDER, needsOwner, type StateFacts, type ChatKind, type SessionState, type StateGroup } from '../server/session-state.ts';
import { DEFAULT_THRESHOLDS, type SessionView } from '../server/supervisor.ts';

const T = (min: number) => new Date(Date.UTC(2030, 0, 1, 10, min)).toISOString();
const th = { now: Date.parse(T(30)), ...DEFAULT_THRESHOLDS };
const GROUPS: Record<string, StateGroup> = { client: 'progress', sign: 'need', shipped: 'done' };
type Patch = Omit<Partial<StateFacts>, 'view'> & { view?: Partial<SessionView> };
const at = (p: Patch = {}): SessionState =>
  sessionState({ updatedAt: T(0), ...p, view: { id: 's', claudeState: 'idle', ...p.view } }, th, (id) => GROUPS[id] ?? null);
const declared = (kind: 'needs_answer' | 'waiting' | 'finished', stateId?: string): Patch => ({ finishedAt: T(9), outcome: { kind, atSeq: 4, ...(stateId ? { stateId } : {}) } });

const heard = (kind: ChatKind): Patch => ({ finishedAt: T(9), chatOutcome: { kind, atSeq: 5, at: T(10), ...(kind === 'finished' ? { whole: true } : {}) } });
/** The owner read the session after the turn that ended at T(9). */
const read: Patch = { seenAt: T(11) };

const working: Patch = { view: { claudeState: 'working' }, turnStartedAt: T(5) };

/** One way into every state. */
const ONE: Record<string, Patch> = {
  screen: { view: { claudeState: 'awaiting-input' }, screenRequest: { at: T(6) } },
  ask: { cards: [{ at: T(6) }] },
  approve: { cards: [{ kind: 'review', at: T(6) }] },
  fail: { view: { lastErrorClass: 'other' }, errorAt: T(6) },
  work: working,
  wait: declared('waiting'),
  done: { finishedAt: T(6) },
  finished: heard('finished'),
  quiet: {},
};

describe('each state', () => {
  const rows: [string, Patch, Partial<SessionState>][] = [
    ['screen request', ONE.screen, { state: 'screen', reason: 'screen-request', since: T(6), sourceEvent: 'screen-request' }],
    ['question from the engine', { view: { claudeState: 'awaiting-input' }, permission: { tool: 'AskUserQuestion', at: T(6) } }, { state: 'ask', reason: 'question', sourceEvent: 'permission-request' }],
    ['question card', ONE.ask, { state: 'ask', reason: 'card', since: T(6), sourceEvent: 'action-card' }],
    ['question during a call', { cards: [{ kind: 'call-question', at: T(6) }] }, { state: 'ask', reason: 'card' }],
    ['declared question', declared('needs_answer'), { state: 'ask', reason: 'needs-answer', since: T(9), sourceEvent: 'turn-outcome' }],
    ['permission request', { view: { claudeState: 'awaiting-input' }, permission: { tool: 'Bash', at: T(6) } }, { state: 'approve', reason: 'permission', since: T(6) }],
    ['review card', ONE.approve, { state: 'approve', reason: 'review' }],
    ['card that names its action', { cards: [{ kind: 'send-email', at: T(6) }] }, { state: 'approve', reason: 'card' }],
    ['connection card', { view: { claudeState: 'awaiting-input' }, setupRequest: { at: T(6) } }, { state: 'approve', reason: 'setup' }],
    ['sign-in card', { credential: { kind: 'sign-in', at: T(6) } }, { state: 'approve', reason: 'sign-in', since: T(6), sourceEvent: 'credential-request' }],
    ['vault form or field', { credential: { kind: 'vault', at: T(6) } }, { state: 'approve', reason: 'vault', since: T(6), sourceEvent: 'credential-request' }],
    ['daily budget spent', { view: { budgetExceeded: true } }, { state: 'approve', reason: 'over-budget', sourceEvent: 'budget' }],
    ['a branch without a pull request is approved, only the merge is left', { approvedAt: T(6) }, { state: 'approve', reason: 'merge-pending', since: T(6), sourceEvent: 'review-approved' }],
    ['failed turn', ONE.fail, { state: 'fail', reason: 'turn-failed', since: T(6), sourceEvent: 'turn-error' }],
    ['usage limit', { view: { lastErrorClass: 'limit' } }, { state: 'fail', reason: 'limit' }],
    ['usage limit, the quota comes back at a known time', { view: { lastErrorClass: 'limit', accountsExhausted: true }, quotaBackAt: T(50), errorAt: T(6) }, { state: 'wait', reason: 'limit', since: T(6), sourceEvent: 'turn-error' }],
    ['the same after the host gave up on it', { view: { lastErrorClass: 'limit', escalated: true }, quotaBackAt: T(50) }, { state: 'wait', reason: 'limit' }],
    ['the same while the supervisor is on', { view: { lastErrorClass: 'limit', accountsExhausted: true }, quotaBackAt: T(50), recovers: true }, { state: 'wait', reason: 'limit' }],
    ['the quota is back and the lost turn needs the owner', { view: { lastErrorClass: 'limit' }, quotaBackAt: T(20) }, { state: 'fail', reason: 'limit' }],
    ['the host moves the turn to another account', { view: { lastErrorClass: 'limit' }, switchesAccount: true, quotaBackAt: T(50) }, { state: 'work', reason: 'recovering' }],
    ['a login that the host renews now', { view: { lastErrorClass: 'auth' }, recovers: true }, { state: 'work', reason: 'recovering' }],
    ['a known reset time does not soften another failure', { view: { lastErrorClass: 'other' }, quotaBackAt: T(50) }, { state: 'fail', reason: 'turn-failed' }],
    ['dead process, nobody restarts it', { view: { claudeState: 'dead' } }, { state: 'fail', reason: 'process-died' }],
    ['dead login, nobody renews it', { view: { lastErrorClass: 'auth' } }, { state: 'fail', reason: 'auth' }],
    ['the host gave up', { view: { escalated: true }, escalatedAt: T(6) }, { state: 'fail', reason: 'escalated', since: T(6), sourceEvent: 'supervisor' }],
    ['working', working, { state: 'work', reason: 'turn', since: T(5), sourceEvent: 'turn-start' }],
    ['restarting', { view: { claudeState: 'restarting' } }, { state: 'work', reason: 'turn' }],
    ['the host restarts a dead process', { view: { claudeState: 'dead' }, recovers: true }, { state: 'work', reason: 'recovering' }],
    ['a queued prompt plays now', { finishedAt: T(9), playsNext: true }, { state: 'work', reason: 'queued' }],
    ['declared waiting', ONE.wait, { state: 'wait', reason: 'declared', since: T(9), sourceEvent: 'turn-outcome' }],
    ['its sessions still work', { finishedAt: T(9), view: { hasLiveChildren: true } }, { state: 'wait', reason: 'sessions', sourceEvent: 'child-session' }],
    ['waits for one session', { view: { waitingOn: { sessionId: 'c', since: T(4), what: 'x' } } }, { state: 'wait', reason: 'sessions', since: T(4) }],
    ['held until a slot is free', { heldTurnAt: T(6) }, { state: 'wait', reason: 'slot' }],
    ['finished without a declaration', ONE.done, { state: 'done', reason: 'turn-ended', since: T(6), sourceEvent: 'turn-end' }],
    ['the agent says finished, the chat is not read yet', declared('finished'), { state: 'done', reason: 'answered', sourceEvent: 'turn-outcome' }],
    ['the chat says answered', heard('answered'), { state: 'done', reason: 'answered', since: T(9), sourceEvent: 'chat' }],
    ['the chat says answered, and the owner read it', { ...heard('answered'), ...read }, { state: 'quiet', reason: 'idle' }],
    ['the chat says answered, the agent said finished', { ...declared('finished'), ...heard('answered') }, { state: 'done', reason: 'answered', sourceEvent: 'chat' }],
    ['the chat says finished', heard('finished'), { state: 'finished', reason: 'finished', since: T(9), sourceEvent: 'chat' }],
    ['the chat says finished, and the owner read it', { ...heard('finished'), ...read }, { state: 'finished', reason: 'finished', since: T(9) }],
    ['the chat and the agent say finished', { ...declared('finished'), ...heard('finished') }, { state: 'finished', reason: 'finished', sourceEvent: 'chat' }],
    ['a finished of an older host is only an answer', { finishedAt: T(9), chatOutcome: { kind: 'finished', atSeq: 5, at: T(10) } }, { state: 'done', reason: 'answered' }],
    ['the same after the owner read it', { finishedAt: T(9), chatOutcome: { kind: 'finished', atSeq: 5, at: T(10) }, ...read }, { state: 'quiet' }],
    ['finished after the last look', { finishedAt: T(6), seenAt: T(5) }, { state: 'done' }],
    ['finished and seen', { finishedAt: T(6), seenAt: T(7) }, { state: 'quiet', reason: 'idle', since: T(6) }],
    ['declared finished and seen', { ...declared('finished'), seenAt: T(10) }, { state: 'quiet' }],
    ['the chat asks the owner, nothing declared', heard('needs_answer'), { state: 'ask', reason: 'needs-answer', since: T(9), sourceEvent: 'chat' }],
    ['the chat asks the owner, the agent said finished', { ...declared('finished'), ...heard('needs_answer') }, { state: 'ask', reason: 'needs-answer', sourceEvent: 'chat' }],
    ['the chat waits for something else, the agent said finished', { ...declared('finished'), ...heard('waiting') }, { state: 'wait', reason: 'declared', sourceEvent: 'chat' }],
    ['the chat says finished, the agent asked', { ...declared('needs_answer'), ...heard('finished') }, { state: 'finished', reason: 'finished', sourceEvent: 'chat' }],
    ['the chat says answered, the agent asked', { ...declared('needs_answer'), ...heard('answered') }, { state: 'done', reason: 'answered', sourceEvent: 'chat' }],
    ['the chat agrees with the agent: the declaration stays', { ...declared('waiting'), ...heard('waiting') }, { state: 'wait', reason: 'declared', sourceEvent: 'turn-outcome' }],
    ['new, or stopped by the owner', {}, { state: 'quiet', reason: 'idle', since: T(0), sourceEvent: 'none' }],
  ];
  for (const [name, facts, want] of rows) test(name, () => expect(at(facts)).toMatchObject(want));
});

describe('priority', () => {
  const merge = (a: Patch, b: Patch): Patch => ({
    ...a, ...b,
    // the engine has one state: a request that blocks the turn wins over "working"
    view: { ...a.view, ...b.view, ...([a, b].some((x) => x.view?.claudeState === 'awaiting-input') ? { claudeState: 'awaiting-input' } : {}) },
    cards: [...(a.cards || []), ...(b.cards || [])],
  });
  // A running turn hides the failure of the turn before it.
  // A turn has one end, and what the chat says about it is the one that counts.
  const exclusive = new Set(['fail+work', 'wait+finished', 'done+finished']);
  for (let i = 0; i < STATE_ORDER.length; i++)
    for (let j = i + 1; j < STATE_ORDER.length; j++) {
      const [hi, lo] = [STATE_ORDER[i], STATE_ORDER[j]];
      if (exclusive.has(`${hi}+${lo}`)) continue;
      test(`${hi} over ${lo}`, () => {
        expect(at(merge(ONE[hi], ONE[lo])).state).toBe(hi);
        expect(at(merge(ONE[lo], ONE[hi])).state).toBe(hi);
      });
    }

  const rows: [string, Patch, string][] = [
    ['a sign-in card wins over a running turn', { ...working, credential: { kind: 'sign-in', at: T(6) } }, 'approve'],
    ['a sign-in card is not hidden by what the turn declared', { ...declared('finished'), credential: { kind: 'vault', at: T(6) } }, 'approve'],
    ['a spent quota does not hide an approval', { cards: [{ kind: 'review', at: T(1) }], view: { lastErrorClass: 'limit' }, quotaBackAt: T(50) }, 'approve'],
    ['a new turn hides the limit of the one before', { view: { claudeState: 'working', lastErrorClass: 'limit' }, quotaBackAt: T(50) }, 'work'],
    ['a question wins over a review card, whichever came first', { cards: [{ kind: 'review', at: T(1) }, { at: T(2) }] }, 'ask'],
    ['a turn that runs hides the failure before it', { view: { claudeState: 'working', lastErrorClass: 'auth' } }, 'work'],
    ['a turn that runs hides what the turn before it declared', { view: { claudeState: 'working' }, outcome: { kind: 'needs_answer', atSeq: 1 } }, 'work'],
    ['a turn that runs hides what the chat of the turn before it said', { view: { claudeState: 'working' }, chatOutcome: { kind: 'needs_answer', atSeq: 1, at: T(1) } }, 'work'],
    ['the chat cannot take a question card away', { ...ONE.ask, ...heard('finished') }, 'ask'],
    ['a turn that runs hides that the host gave up', { view: { claudeState: 'working', escalated: true } }, 'work'],
    ['a failed turn wins over what it declared', { ...declared('waiting'), view: { lastErrorClass: 'other' } }, 'fail'],
    ['a manager that says finished shows it until the owner reads', { ...declared('finished'), view: { hasLiveChildren: true } }, 'done'],
    ['and then waits for its sessions', { ...declared('finished'), seenAt: T(10), view: { hasLiveChildren: true } }, 'wait'],
    ['a manager is not finished while its sessions work', { ...heard('finished'), view: { hasLiveChildren: true } }, 'done'],
    ['also after the owner read it', { ...heard('finished'), ...read, view: { hasLiveChildren: true } }, 'wait'],
    ['the next message ends a finished', { ...heard('finished'), ...read, ...working }, 'work'],
    ['a request left by a stopped host asks nobody', { screenRequest: { at: T(1) }, permission: { tool: 'Bash', at: T(1) } }, 'quiet'],
    ['an approved branch wins over a running turn', { ...working, approvedAt: T(6) }, 'approve'],
    ['an archived session is quiet', { ...ONE.ask, view: { archived: true } }, 'quiet'],
    ['a child that is gone is not waited for', { view: { waitingOn: { sessionId: 'c', since: T(4), what: 'x' }, waitingOnChildGone: true } }, 'quiet'],
    ['tools that are down are not a failed session', { view: { mcpDown: ['x'] } }, 'quiet'],
  ];
  for (const [name, facts, want] of rows) test(name, () => expect<string>(at(facts).state).toBe(want));
});

describe("the owner's own states", () => {
  const set = (stateId: string): Patch => ({ ownerState: { stateId, at: T(11) } });
  test('a declared one keeps its group and names itself', () => {
    expect(at(declared('waiting', 'client'))).toMatchObject({ state: 'wait', stateId: 'client' });
    expect(at(declared('needs_answer', 'sign'))).toMatchObject({ state: 'ask', stateId: 'sign' });
    for (const seen of [{}, read]) expect(at({ ...declared('finished', 'shipped'), ...seen })).toMatchObject({ state: 'finished', stateId: 'shipped' });
  });
  test('the group decides, also when it changed after the declaration', () => {
    expect(at(declared('waiting', 'sign'))).toMatchObject({ state: 'ask', reason: 'needs-answer', stateId: 'sign' });
  });
  test('a deleted one falls back to what was declared', () => {
    const s = at(declared('waiting', 'gone'));
    expect(s.state).toBe('wait');
    expect(s.stateId).toBeUndefined();
  });
  test('set by hand: covers quiet, done and wait, also after the owner looked', () => {
    for (const p of [{}, ONE.done, ONE.wait, { finishedAt: T(1), seenAt: T(2) }]) expect(at({ ...p, ...set('shipped') })).toMatchObject({ state: 'finished', reason: 'owner', since: T(11), stateId: 'shipped', sourceEvent: 'owner' });
  });
  test('a system state that waits for the owner, and a running turn, always win', () => {
    for (const k of ['screen', 'ask', 'approve', 'fail', 'work']) {
      const s = at({ ...ONE[k], ...set('client') });
      expect<string>(s.state).toBe(k);
      expect(s.stateId).toBeUndefined();
    }
  });
  test('the chat keeps a state of the owner that the agent named, when it agrees with its group', () => {
    expect(at({ ...declared('waiting', 'client'), ...heard('waiting') })).toMatchObject({ state: 'wait', stateId: 'client', sourceEvent: 'turn-outcome' });
    for (const kind of ['answered', 'finished'] as const) expect(at({ ...declared('finished', 'shipped'), ...heard(kind), ...read })).toMatchObject({ state: 'finished', stateId: 'shipped' });
    for (const [kind, state] of [['needs_answer', 'ask'], ['waiting', 'wait']] as const) {
      const s = at({ ...declared('finished', 'shipped'), ...heard(kind) });
      expect(s).toMatchObject({ state, sourceEvent: 'chat' });
      expect(s.stateId).toBeUndefined();
    }
  });
  test('a declaration, or what the chat says, can never hide an approval, a screen or a failure', () => {
    for (const k of ['screen', 'approve', 'fail'])
      for (const o of [declared('finished'), declared('waiting', 'client'), declared('finished', 'shipped'), heard('finished'), heard('answered'), heard('waiting')])
        expect<string>(at({ ...o, ...ONE[k] }).state).toBe(k);
  });
});

test('exactly the first four wait for the owner', () => {
  expect(STATE_ORDER.filter(needsOwner)).toEqual(['screen', 'ask', 'approve', 'fail']);
});
