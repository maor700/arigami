// The owner edits a message that was sent, flips between its versions, or opens a new session from it
// (docs/ENGINES.md "Editing a message"). The log rules are in lib/chat-versions.ts, what starts the engine is in claude.js.
import * as claude from './claude.js';
import { aftermath, changedFiles, type Aftermath } from './aftermath.js';
import { SwitchRefused, notNow, type RefusalCode } from './engine-switch.js';
import { engineCan, pickEngine, type ConversationPoint, type EngineId } from './lib/engine-driver.js';
import { before, inPath, leftAt, ownWords, pathTo, versionOf } from './lib/chat-versions.js';
import type { ChatEventLike } from './lib/ladder-replay.js';
import * as sandbox from './lib/sandbox.js';
import { createSession, getSession, listSessions, patchSession, setEngine, setStanding, titleSourceOf, type ClaudeState, type Session } from './state.js';

const engineOf = (s: Session): EngineId => s.engine || 'claude';

type Point = ConversationPoint & { engine: EngineId };
interface Said extends ChatEventLike { seq: number; ts: number; at?: Point }

/** What a version needs to go on later, kept on the rewind that left it. */
interface Left {
  engine: EngineId;
  conversation: string | null;
  startsFrom: ClaudeState['startsFrom'];
  threads: Session['engineThreads'];
  ladder: ClaudeState['ladderReplay'];
  /** The approval, the progress, what the agent declared and the summary belong to what was said. */
  review: unknown;
  progress: unknown;
  outcome: Session['outcome'];
  chatOutcome?: Session['chatOutcome'];
  brief: Session['brief'];
  statusSummary: Session['statusSummary'];
}

const refuse = (code: RefusalCode, message: string): never => { throw new SwitchRefused(code, message); };

function messageAt(id: string, seq: unknown): Said {
  const e = Number.isInteger(seq) && Number(seq) > 0 ? (claude.getChatEvent(id, Number(seq)) as Said | null) : null;
  if (e?.kind !== 'user') throw Object.assign(new Error('no such message'), { status: 404 });
  if (!inPath(pathTo(claude.chatRewinds(id), claude.chatSeq(id)), e.seq)) refuse('not-live', 'the message is in another version of the conversation: go back to that version first');
  if (ownWords(e.text || '') === null) refuse('not-yours', 'the owner did not write this message');
  return e;
}

/** How the conversation goes back to right before `m`. An engine that cannot copy its own conversation, or never had the part before `m` in it, gets the history. */
function startBefore(id: string, m: Said, engine: EngineId): NonNullable<ClaudeState['startsFrom']> {
  return m.at?.engine === engine && engineCan(engine).forkAt
    ? { conversation: m.at.conversation, point: m.at.point, uptoSeq: before(claude.chatRewinds(id), m.seq) }
    : { uptoSeq: 0 };
}

export interface EditInfo {
  blocked: { code: RefusalCode; reason: string } | null;
  /** The message as the owner wrote it. */
  text: string;
  files: string[];
  /** Attachments that are no longer on this machine. */
  missing: string[];
  /** Answers that become the earlier version. */
  answers: number;
  happened: Aftermath;
}

export async function editInfo(id: string, seq: unknown): Promise<EditInfo> {
  const s = getSession(id)!;
  const m = messageAt(id, seq);
  const { files, missing } = claude.storedAttachments(id, m);
  const blocked = notNow(s);
  return {
    blocked: blocked && { code: blocked.code, reason: blocked.message },
    text: ownWords(m.text || '')!,
    files: files.map((f: { name: string }) => f.name),
    missing,
    answers: claude.getChat(id, m.seq).filter((e: ChatEventLike) => e.kind === 'assistant-text').length,
    happened: await aftermath(s, m),
  };
}

const leaving = (s: Session): Left => ({
  engine: engineOf(s),
  conversation: s.claude.sessionId,
  startsFrom: s.claude.startsFrom ?? null,
  threads: s.engineThreads,
  ladder: s.claude.ladderReplay,
  review: (s.metadata as { review?: unknown }).review ?? null,
  progress: s.progress ?? null,
  outcome: s.outcome ?? null,
  chatOutcome: s.chatOutcome ?? null,
  brief: s.brief ?? null,
  statusSummary: s.statusSummary ?? null,
});

const eventAt = (id: string, iso: unknown): number => {
  const at = Date.parse(String(iso));
  return (claude.getChat(id, 0) as Said[]).filter((e) => e.ts <= at).at(-1)?.seq ?? 0;
};

/** The session at `toSeq`: kept conversations, the parked one of the model ladder and the approval stay only where they know nothing of what is cut off. */
function sessionAt(s: Session, toSeq: number, to: { startsFrom: NonNullable<ClaudeState['startsFrom']>; left?: Left }): Parameters<typeof setEngine>[1] & Pick<Left, 'review' | 'progress'> {
  const rewinds = claude.chatRewinds(s.id);
  const path = pathTo(rewinds, toSeq);
  const known = (seq: number) => inPath(path, pathTo(rewinds, seq).ranges.at(-1)?.[1] ?? 0);
  const threads = Object.fromEntries(Object.entries(to.left?.threads || s.engineThreads || {}).filter(([, t]) => known(t!.uptoSeq)));
  if (to.left && to.left.engine !== engineOf(s) && to.left.conversation && !to.left.startsFrom) threads[to.left.engine] = { conversationId: to.left.conversation, uptoSeq: toSeq };
  delete threads[engineOf(s)];
  const { ladderReplay, turnDiff: _t, ...state } = s.claude;
  const { review } = s.metadata as { review?: { at?: string } };
  const ladder = to.left ? to.left.ladder : ladderReplay && known(eventAt(s.id, ladderReplay.at)) ? ladderReplay : null;
  return {
    engine: engineOf(s),
    claude: {
      ...state,
      sessionId: to.startsFrom.point ? null : to.startsFrom.conversation || null,
      startsFrom: to.startsFrom,
      ...(ladder ? { ladderReplay: ladder } : {}),
    },
    engineThreads: threads,
    review: to.left ? to.left.review : review && known(eventAt(s.id, review.at)) ? review : null,
    progress: to.left ? to.left.progress : null,
  };
}

/** The summary of the version that is shown now. Where none is left, the next call writes one from the start (session-brief.ts). */
function standingAt(s: Session, left?: Left): Parameters<typeof setStanding>[1] {
  const old = left?.statusSummary ?? s.statusSummary;
  const summary = old && s.statusSummary ? { ...old, autoUpdate: s.statusSummary.autoUpdate, lang: s.statusSummary.lang } : old; // the switch and the language are the session's
  const said = (x: { atSeq: number } | null | undefined): boolean => !!x && claude.stillSaid(s.id, x.atSeq);
  return {
    outcome: left?.outcome ?? null,
    chatOutcome: left?.chatOutcome ?? null,
    brief: left ? left.brief : said(s.brief) ? s.brief : null,
    statusSummary: summary && !said(summary) ? { ...summary, text: '', tldr: '', atSeq: 0 } : summary,
  };
}

/** Moves the live chat to `toSeq`, with the engine to match. Undone when the engine cannot start. */
function moveTo(s: Session, toSeq: number, mark: { of: number; version: number }, to: Parameters<typeof sessionAt>[2], start: boolean): void {
  const { id } = s;
  const left = leaving(s);
  const was = { engine: engineOf(s), claude: s.claude, engineThreads: s.engineThreads };
  const { review, progress, ...next } = sessionAt(s, toSeq, to);
  claude.kill(id);
  setEngine(id, { ...next, claude: { ...next.claude, state: 'idle' } });
  if (start) {
    try {
      if (!claude.ensureRunning(id)) throw new Error('the engine did not start');
    } catch (e) {
      setEngine(id, { ...was, claude: { ...was.claude, state: 'idle' } });
      throw Object.assign(e as Error, { status: 409 });
    }
  }
  claude.appendChat(id, { kind: 'rewind', toSeq, ...mark, left });
  patchSession(id, { progress, metadata: { review } });
  setStanding(id, standingAt(s, to.left));
}

/** The session goes on from the message, with the new text. What came after it stays as a version. */
export async function editMessage(id: string, req: { seq: unknown; text: unknown }): Promise<void> {
  const s = getSession(id)!;
  const m = messageAt(id, req.seq);
  const text = typeof req.text === 'string' ? req.text.trim() : '';
  const { files, missing } = claude.storedAttachments(id, m);
  if (missing.length) refuse('files-gone', `no longer on this machine: ${missing.join(', ')}`);
  if (!text && !files.length) throw Object.assign(new Error('text required'), { status: 400 });
  const { happened } = await editInfo(id, m.seq);
  const no = notNow(s); // read after the last await
  if (no) throw no;
  const spent = claude.budgetRefusalFor(id);
  if (spent) throw spent;

  const rewinds = claude.chatRewinds(id);
  const v = versionOf(rewinds, m.seq) || { of: m.seq, count: 1 };
  const startsFrom = { ...startBefore(id, m, engineOf(s)), ...(changedFiles(happened) ? { filesMoved: true } : {}) };
  moveTo(s, before(rewinds, m.seq), { of: v.of, version: v.count + 1 }, { startsFrom }, true);
  claude.sendMessage(id, text, files, { saved: true, at: startsFrom.point ? m.at : null });
}

/** Back to another version of an edited message, where it was left. Nothing runs: the next message continues it. */
export function showVersion(id: string, req: { seq: unknown; version: unknown }): void {
  const s = getSession(id)!;
  const m = messageAt(id, req.seq);
  const no = notNow(s);
  if (no) throw no;
  const rewinds = claude.chatRewinds(id);
  const v = versionOf(rewinds, m.seq);
  if (!v || !Number.isInteger(req.version) || Number(req.version) < 1 || Number(req.version) > v.count) throw Object.assign(new Error('no such version'), { status: 404 });
  const version = Number(req.version);
  const r = leftAt(rewinds, v.of, version, claude.chatSeq(id));
  if (!r) return; // the live one
  const { left } = claude.getChatEvent(id, r.seq) as unknown as { left: Left };
  const toSeq = r.seq - 1;
  const own = left.engine === engineOf(s);
  const startsFrom = own && left.startsFrom ? left.startsFrom
    : own && left.conversation ? { conversation: left.conversation, uptoSeq: toSeq, filesMoved: true }
      : { uptoSeq: 0, filesMoved: true };
  moveTo(s, toSeq, { of: v.of, version }, { startsFrom, left }, false);
}

// ---- a new session from a message ------------------------------------------------

// Cards that wait for an answer in the session that raised them.
const CARDS = new Set(['setup', 'setup-update', 'agent-card', 'agent-card-update', 'merge-offer', 'rewind']);
const KEPT_METADATA = ['worktree', 'branch', 'base', 'prBase', 'repo', 'ticket', 'prNumber', 'pr', 'agent', 'master', 'chatMode', 'prompts'];

function nextTitle(title: string): string {
  const base = title.replace(/ \(\d+\)$/, '');
  const taken = new Set(listSessions({ archived: true }).map((s) => s.title));
  let n = 2;
  while (taken.has(`${base} (${n})`)) n++;
  return `${base} (${n})`;
}

/** A new session that knows the conversation up to the message, that message included and not answered. The source does not change. */
export async function forkSession(id: string, req: { seq: unknown }): Promise<Session> {
  const s = getSession(id)!;
  const m = messageAt(id, req.seq);
  const engine = engineOf(s);
  const refused = sandbox.launchRefusal(s, pickEngine(s));
  if (refused) refuse('restricted', refused);
  const md = s.metadata as Record<string, unknown>;
  const n = createSession({
    ...(titleSourceOf(s) === 'placeholder' ? {} : { title: nextTitle(s.title), titleSource: s.titleSource === 'owner' ? ('owner' as const) : ('auto' as const) }),
    cwd: s.cwd,
    permissionMode: s.claude.permissionMode,
    // A restricted session's branch and worktree are in a repo of its own. The new one gets a repo made from it, as a child would.
    metadata: Object.fromEntries(KEPT_METADATA.filter((k) => md[k] !== undefined && !(s.profile && /^(worktree|branch|base|prBase)$/.test(k))).map((k) => [k, md[k]])),
    hostMetadata: s.profile ? { boundTo: s.id } : null,
    engine,
    color: s.color,
    folderId: s.folderId,
    ...(s.profile ? { parentId: s.id } : {}),
  });
  const said = (claude.getChat(id, 0) as Said[]).filter((e) => e.seq <= m.seq && !CARDS.has(e.kind));
  claude.importChat(n.id, said);
  claude.appendChat(n.id, { kind: 'forked', from: s.id, title: s.title });

  // The engine's own conversation is copied only between two sessions that the host runs in the same folder, as itself.
  const own = !s.profile && !n.profile ? startBefore(id, m, engine) : { uptoSeq: 0 };
  const native = !!own.point && (engine !== 'codex' || (await import('./codex.js')).copyThread(s.id, n.id, own.conversation!));
  const { modelDowngradedFrom, modelChoice, modelChain, effort, accountId, autoCompactPct, autoCompactTokens } = s.claude;
  setEngine(n.id, {
    engine,
    claude: {
      ...n.claude, modelChoice: modelDowngradedFrom || modelChoice, effort, modelChain, accountId, autoCompactPct, autoCompactTokens,
      startsFrom: native ? { conversation: own.conversation, point: own.point, uptoSeq: said.length - 1 } : { uptoSeq: 0 },
    },
    engineThreads: undefined,
  });
  return n;
}
