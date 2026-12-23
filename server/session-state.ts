// The one answer to "where does this session stand", for the list, the side, the search and the alerts.
// Pure: facts in, SessionState out. The facts are host events. Whether a turn that ended waits for the owner is said by the
// chat: the background call reads it (session-brief.ts), and until it answers, what the agent declared (turn_outcome) holds.
import { classify, type SessionView, type Thresholds } from './supervisor.js';

/** By priority: when two apply, the first one shows. */
export const STATE_ORDER = ['screen', 'ask', 'approve', 'fail', 'work', 'wait', 'done', 'finished', 'quiet'] as const;
export type StateName = (typeof STATE_ORDER)[number];
export type StateGroup = 'need' | 'progress' | 'done';

const NEEDS_OWNER: ReadonlySet<StateName> = new Set(['screen', 'ask', 'approve', 'fail']);
export const needsOwner = (s: StateName): boolean => NEEDS_OWNER.has(s);

/** A code the cockpit turns into a sentence in the owner's language. */
export type StateReason =
  | 'screen-request'
  | 'question' | 'card' | 'needs-answer'
  | 'permission' | 'review' | 'setup' | 'over-budget' | 'sign-in' | 'vault' | 'merge-pending'
  | 'turn-failed' | 'limit' | 'auth' | 'process-died' | 'escalated'
  | 'turn' | 'queued' | 'recovering'
  | 'declared' | 'sessions' | 'slot'
  | 'answered' | 'turn-ended' | 'finished'
  | 'owner'
  | 'idle' | 'archived';

export type StateEvent =
  | 'screen-request' | 'permission-request' | 'action-card' | 'setup-request' | 'credential-request' | 'budget'
  | 'review-approved' | 'turn-error' | 'supervisor' | 'turn-start' | 'queue'
  | 'turn-outcome' | 'chat' | 'child-session' | 'pull-request' | 'turn-end' | 'owner' | 'subagent' | 'none';

export interface SessionState {
  state: StateName;
  reason: StateReason;
  /** ISO time of the event that put the session here. */
  since: string;
  sourceEvent: StateEvent;
  /** One of the owner's own states: it gives the name, the icon and the colour. `state` still gives the order and the alerts. */
  stateId?: string;
  /** The helper of this session that asks (lib/subagents.ts). The owner answers it from this session. */
  subagent?: { id: string; title: string };
}

/** How the agent says its turn ended. */
export type OutcomeKind = 'needs_answer' | 'waiting' | 'finished';
/** How the chat says it. answered: the agent answered, and the work of the session is still open. finished: nothing of it is left. */
export type ChatKind = OutcomeKind | 'answered';
export interface TurnOutcome {
  kind: OutcomeKind;
  stateId?: string;
  ask?: string;
  on?: string;
  atSeq: number;
}
/** How the chat says the last turn ended, read by the background call. `atSeq`: the end of the turn it read. */
export interface ChatOutcome {
  kind: ChatKind;
  /** With `finished`: it is about all the work of the session. A host up to 0.38 did not write it, and meant the last request. */
  whole?: true;
  ask?: string;
  on?: string;
  atSeq: number;
  at: string;
}

export interface StateFacts {
  /** What supervisor.classify() reads. The "owed to a human" flags are ignored here: the facts below carry them with their kind. */
  view: SessionView;
  /** Every pending card, the shown one and the ones behind it. */
  cards?: { kind?: string | null; at?: string | null }[];
  /** The open permission request or question of the engine. `subagent`: one of the engine's own helpers asks it. */
  permission?: { tool: string; at: string; subagent?: { id: string; title: string } } | null;
  /** Host-run helpers of this session that wait for the owner: what each of them asks. */
  helpers?: { state: 'screen' | 'ask' | 'approve'; reason: StateReason; since: string; subagent: { id: string; title: string } }[];
  screenRequest?: { at?: string | null } | null;
  setupRequest?: { at?: string | null } | null;
  /** A sign-in card, or a vault form or field (lib/credentials.ts): the owner fills it, or types it themselves. */
  credential?: { kind: 'sign-in' | 'vault'; at?: string | null } | null;
  /** The owner approved a branch that has no pull request, and the merge is theirs to press. */
  approvedAt?: string | null;
  /** The host itself will act on a dead process, a dead login or an empty account pool. */
  recovers?: boolean;
  errorAt?: string | null;
  /** When the spent quota is back, if that is known. */
  quotaBackAt?: string | null;
  /** The host is moving the turn to another account right now. */
  switchesAccount?: boolean;
  escalatedAt?: string | null;
  turnStartedAt?: string | null;
  /** When the last turn ended well. Empty while a turn runs, and after a stop. */
  finishedAt?: string | null;
  seenAt?: string | null;
  outcome?: TurnOutcome | null;
  /** Only about the last turn that ended: a new turn, or the end of one, clears it. */
  chatOutcome?: ChatOutcome | null;
  /** A state the owner set by hand. It holds until the next turn. */
  ownerState?: { stateId: string; at: string } | null;
  /** A turn the host keeps until a slot is free (profile-limits.ts). */
  heldTurnAt?: string | null;
  /** A queued prompt that plays by itself now. */
  playsNext?: boolean;
  updatedAt: string;
}

/** The group of one of the owner's states, or null when it no longer exists. */
export type GroupOf = (stateId: string) => StateGroup | null;

const BY_GROUP: Record<StateGroup, StateName> = { need: 'ask', progress: 'wait', done: 'finished' };
const BY_KIND: Record<ChatKind, StateName> = { needs_answer: 'ask', waiting: 'wait', answered: 'done', finished: 'finished' };
const KIND_REASON: Record<ChatKind, StateReason> = { needs_answer: 'needs-answer', waiting: 'declared', answered: 'answered', finished: 'finished' };
export const KIND_OF_GROUP: Record<StateGroup, OutcomeKind> = { need: 'needs_answer', progress: 'waiting', done: 'finished' };

/**
 * How the last turn ended. The chat decides, and until it is read the agent's declaration holds. An agent says "finished" about
 * its last request, so by itself that is only an answer. One of the owner's own states stays where the chat does not deny it.
 */
export function turnKind(said: TurnOutcome | null | undefined, chat: ChatOutcome | null | undefined, groupOf: GroupOf): { kind: ChatKind; by: 'chat' | 'agent'; stateId?: string } | null {
  const heard = chat && (chat.kind === 'finished' && !chat.whole ? 'answered' : chat.kind);
  const group = said?.stateId ? groupOf(said.stateId) : null;
  const kind = said && (group ? KIND_OF_GROUP[group] : said.kind);
  if (group && kind && (!heard || heard === kind || (heard === 'answered' && kind === 'finished'))) return { kind, by: 'agent', stateId: said!.stateId };
  if (heard && (heard !== kind || heard === 'finished')) return { kind: heard, by: 'chat' };
  return kind ? { kind: kind === 'finished' ? 'answered' : kind, by: 'agent' } : null;
}

/** request_action without a kind is a question. With one it names the action that waits: "send-email", "review", "outbound". */
const cardAsks = (kind: string | null | undefined): boolean => !kind || kind === 'call-question';

const SYSTEM_REASON: Record<string, StateReason> = { 'proc-dead': 'process-died', auth: 'auth', 'accounts-exhausted': 'limit' };

export function sessionState(f: StateFacts, th: Thresholds, groupOf: GroupOf = () => null): SessionState {
  const v = f.view;
  const ended = f.finishedAt || f.updatedAt;
  if (v.archived) return { state: 'quiet', reason: 'archived', since: f.updatedAt, sourceEvent: 'none' };

  const found: SessionState[] = [];
  const add = (state: StateName, reason: StateReason, since: string | null | undefined, sourceEvent: StateEvent, stateId?: string, subagent?: SessionState['subagent']) =>
    void found.push({ state, reason, since: since || ended, sourceEvent, ...(stateId ? { stateId } : {}), ...(subagent ? { subagent } : {}) });

  const blocked = v.claudeState === 'awaiting-input';
  // The engine state is checked too: a host that stopped in the middle of a request left it on the record, and nobody waits for it.
  if (f.screenRequest && blocked) add('screen', 'screen-request', f.screenRequest.at, 'screen-request');
  if (f.setupRequest) add('approve', 'setup', f.setupRequest.at, 'setup-request');
  if (f.credential) add('approve', f.credential.kind, f.credential.at, 'credential-request');
  if (f.permission && blocked) {
    const sub = f.permission.subagent;
    if (f.permission.tool === 'AskUserQuestion') add('ask', 'question', f.permission.at, 'permission-request', undefined, sub);
    else add('approve', 'permission', f.permission.at, 'permission-request', undefined, sub);
  }
  for (const h of f.helpers || []) add(h.state, h.reason, h.since, 'subagent', undefined, h.subagent);
  for (const c of f.cards || []) {
    if (cardAsks(c.kind)) add('ask', 'card', c.at, 'action-card');
    else add('approve', c.kind === 'review' ? 'review' : 'card', c.at, 'action-card');
  }
  if (v.budgetExceeded) add('approve', 'over-budget', null, 'budget');
  if (f.approvedAt) add('approve', 'merge-pending', f.approvedAt, 'review-approved');

  const sys = classify({ ...v, action: false, screenRequest: false, setupRequest: false, budgetExceeded: false, reviewRequested: false, mergePending: false, queued: 0, claudeState: blocked ? 'working' : v.claudeState, mcpDown: [] }, th);
  const running = blocked || ((v.claudeState === 'working' || v.claudeState === 'restarting') && v.procAlive !== false);
  const spent = !running && (v.lastErrorClass === 'limit' || !!v.accountsExhausted);
  if (spent && f.switchesAccount) add('work', 'recovering', f.errorAt, 'turn-error');
  // Nothing runs and nothing is asked of the owner until then. After it, the turn that was lost needs them: no host code sends it again.
  else if (spent && f.quotaBackAt && Date.parse(f.quotaBackAt) > th.now) add('wait', 'limit', f.errorAt, 'turn-error');
  else if (v.escalated && !running) add('fail', 'escalated', f.escalatedAt, 'supervisor');
  else if (!running && sys.state === 'BLOCKED_SYSTEM') {
    if (f.recovers) add('work', 'recovering', f.errorAt, 'turn-error');
    else add('fail', SYSTEM_REASON[sys.reason] || 'turn-failed', f.errorAt, 'turn-error');
  } else if (!running && v.lastErrorClass) add('fail', v.lastErrorClass === 'limit' ? 'limit' : 'turn-failed', f.errorAt, 'turn-error');

  if (running) add('work', 'turn', f.turnStartedAt, 'turn-start');
  else if (f.playsNext) add('work', 'queued', null, 'queue');
  if (f.heldTurnAt && !running) add('wait', 'slot', f.heldTurnAt, 'queue');

  const unseen = !!f.finishedAt && !(f.seenAt && f.seenAt >= f.finishedAt);
  const ownsWork = v.hasLiveChildren || (!!v.waitingOn && !v.waitingOnChildGone);
  // How the turn ended counts only once it did.
  const last = running ? null : turnKind(f.outcome, f.chatOutcome, groupOf);
  if (last) {
    // With sessions that still work, something is left.
    const kind = last.kind === 'finished' && ownsWork ? 'answered' : last.kind;
    if (kind !== 'answered' || unseen) add(BY_KIND[kind], KIND_REASON[kind], f.finishedAt, last.by === 'chat' ? 'chat' : 'turn-outcome', last.stateId);
  } else if (unseen && !running) add('done', 'turn-ended', f.finishedAt, 'turn-end');

  // A manager that answered the owner has a new answer until they read it, and goes back to "waits for its sessions" after.
  const answered = found.some((x) => x.reason === 'answered');
  if (ownsWork && !running && !answered) add('wait', 'sessions', v.waitingOn?.since, 'child-session');

  const best = STATE_ORDER.map((s) => found.find((x) => x.state === s)).find(Boolean);
  const manual = f.ownerState ? groupOf(f.ownerState.stateId) : null;
  if (manual && !(best && (needsOwner(best.state) || best.state === 'work')))
    return { state: BY_GROUP[manual], reason: 'owner', since: f.ownerState!.at, sourceEvent: 'owner', stateId: f.ownerState!.stateId };
  return best || { state: 'quiet', reason: 'idle', since: ended, sourceEvent: 'none' };
}
