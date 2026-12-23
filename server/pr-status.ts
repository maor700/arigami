// Keeps the GitHub status of every session that has a pull request, and links a session to the pull request of its branch. It
// reads GitHub in the background only: one query for many pull requests, on a timer and when something says that one moved.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { subscribe } from './bus.js';
import { getSession, listSessions, patchSession, setSessionStatus, untildify, type Session } from './state.js';
import { GITHUB } from './session-statuses.js';
import { canChangeGithub } from './lib/gh-action.js';
import { ghGraphql, ghPausedUntil, noteGhRate } from './lib/gh-graphql.js';
import { buildBranchQuery, prOfBranch, rateOf, type BranchTarget } from './lib/pr-branch.js';
import { PR_STAGE_FRAGMENT, prStatusOf, type PrStatus } from './lib/pr-stage.js';
import { prRefOf, type PrRef } from './lib/review-approval.js';
import { githubSlug } from './lib/worktree-reap.js';
import { isWritten } from './lib/written-tree.js';
import { buildPrBatchQuery, parsePrBatch, PR_BATCH_SIZE, prKey } from './listeners-pr.js';

const execFileP = promisify(execFile);

const SWEEP_MS = 30_000;
const CLOSED_MS = 5 * 60_000; // a closed pull request can open again, a merged one cannot
const FRESH_MS = 10_000;
const AGAIN_MS = 5_000; // right after a write GitHub can answer with what was there before it
const GATHER_MS = 500; // changes that come together become one query
const RECHECK_MS = 15_000; // GitHub computes a conflict only after somebody asks

const linked = new Map<string, string>(); // session → the pull request it has now
const known = new Map<string, { at: number; status: PrStatus }>();
const wanted = new Map<string, PrRef>();
const rechecks = new Set<string>();
const unlinked = new Set<string>(); // sessions to find a pull request for
const again = new Map<string, NodeJS.Timeout>();
const calls = new Map<string, Set<string>>(); // session → its running tool calls that can change GitHub
const inTurn = new Set<string>();
let flushing = false;
let timer: NodeJS.Timeout | null = null;
let sweeper: NodeJS.Timeout | null = null;

const refOf = (s: Session | null): PrRef | null => (s && !s.archived ? prRefOf(s.metadata) : null);
const show = (id: string, p: PrStatus): void => void setSessionStatus(id, GITHUB, { id: p.stage, url: p.url, at: p.at, pr: p });

function plan(ms: number): void {
  if (timer || flushing) return;
  timer = setTimeout(() => { timer = null; void flush(); }, ms);
  timer.unref?.();
}
function ask(ref: PrRef, ms = GATHER_MS): void {
  wanted.set(prKey(ref), ref);
  plan(ms);
}

/** The branch to find a pull request for. Null: the session has a link, or somebody took it away, or the owner must confirm it. */
function branchOf(s: Session | null): string | null {
  const md: any = s?.metadata || {};
  if (!s || s.archived || s.profile || md.fork || md.pr !== undefined || md.prNumber != null) return null;
  const branch = typeof md.branch === 'string' ? md.branch.trim() : '';
  return branch && branch !== md.base ? branch : null;
}

async function targetOf(id: string): Promise<(BranchTarget & { id: string }) | null> {
  const s = getSession(id);
  const branch = branchOf(s);
  const dir = untildify(String(s?.metadata?.worktree || s?.cwd || ''));
  if (!branch || !dir || isWritten(dir)) return null;
  const url = await execFileP('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 10_000 }).then((r) => r.stdout, () => '');
  const [owner, repo] = githubSlug(url)?.split('/') || [];
  return owner && repo ? { id, owner, repo, branch } : null;
}

async function link(ids: string[]): Promise<void> {
  const targets = (await Promise.all(ids.map(targetOf))).filter((t) => t !== null);
  if (!targets.length) return;
  const { query, vars } = buildBranchQuery(targets);
  const res = await ghGraphql(query, vars);
  if (!res.ok) return;
  noteGhRate(rateOf(res.data?.data));
  targets.forEach((t, i) => {
    const s = getSession(t.id);
    if (branchOf(s) !== t.branch) return;
    const pr = prOfBranch(res.data?.data?.[`p${i}`], t.branch, s!.createdAt);
    if (pr) patchSession(t.id, { metadata: { pr } });
  });
}

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  let next = GATHER_MS;
  try {
    while (wanted.size || unlinked.size) {
      const paused = ghPausedUntil(Date.now());
      if (paused) { next = paused - Date.now(); break; }
      if (unlinked.size) {
        const ids = [...unlinked].slice(0, PR_BATCH_SIZE);
        for (const id of ids) unlinked.delete(id);
        await link(ids);
        continue;
      }
      const batch = [...wanted.values()].slice(0, PR_BATCH_SIZE);
      for (const ref of batch) wanted.delete(prKey(ref));
      await read(batch);
    }
  } catch (e) {
    console.error('[pr-status]', (e as Error).message);
  } finally {
    flushing = false;
    if (wanted.size || unlinked.size) plan(next);
  }
}

async function read(batch: PrRef[]): Promise<void> {
  const { query, vars } = buildPrBatchQuery(batch, PR_STAGE_FRAGMENT);
  const res = await ghGraphql(query, vars);
  if (!res.ok) return; // what is on the sessions stays until the next look
  const { results, rate, viewer } = parsePrBatch<any>(res.data?.data, res.data?.errors, batch.length, (node) => node || null);
  noteGhRate(rate);
  results.forEach((r, i) => {
    const ref = batch[i];
    const key = prKey(ref);
    const ids = [...linked].filter(([, k]) => k === key).map(([id]) => id);
    if ('err' in r) {
      if (r.err.kind !== 'gone') return;
      known.delete(key);
      for (const id of ids) setSessionStatus(id, GITHUB, null);
      return;
    }
    const status = prStatusOf(r.snap, viewer, known.get(key)?.status);
    if (!status) return;
    status.url = ref.url;
    known.set(key, { at: Date.now(), status });
    for (const id of ids) show(id, status);
    const second = rechecks.delete(key);
    if (r.snap.state === 'OPEN' && r.snap.mergeable === 'UNKNOWN' && !second) {
      rechecks.add(key);
      setTimeout(() => ask(ref), RECHECK_MS).unref?.();
    }
  });
}

/** Something happened on the pull request of this session, or it can have one now. Answers at once. */
export function refreshPrStatus(id: string): void {
  const s = getSession(id);
  const ref = refOf(s);
  if (ref) {
    if (known.get(prKey(ref))?.status.stage !== 'merged') ask(ref);
  } else if (branchOf(s)) {
    unlinked.add(id);
    plan(GATHER_MS);
  }
}

/** Something was written to GitHub for this session: read now, and again when GitHub has it for sure. */
export function noteGithubWrite(id: string): void {
  if (again.has(id) && getSession(id)?.profile) return; // a restricted session does not spend the quota of the host in a loop
  clearTimeout(again.get(id));
  refreshPrStatus(id);
  const t = setTimeout(() => { again.delete(id); refreshPrStatus(id); }, AGAIN_MS);
  t.unref?.();
  again.set(id, t);
}

/** The host itself changed this pull request. */
export function notePrWrite(ref: Pick<PrRef, 'owner' | 'repo' | 'number'>): void {
  const key = prKey(ref).toLowerCase();
  for (const [id, k] of linked) if (k.toLowerCase() === key) noteGithubWrite(id);
}

/** The owner looks at the session now. */
export function prStatusOpened(id: string): void {
  const ref = refOf(getSession(id));
  if (!ref || Date.now() - (known.get(prKey(ref))?.at || 0) > FRESH_MS) refreshPrStatus(id);
}

/** The session is new, or something on it changed: maybe its pull request. */
function look(id: string): void {
  const s = getSession(id);
  const ref = refOf(s);
  const key = ref && prKey(ref);
  if ((linked.get(id) || null) === key) return;
  if (!key) {
    linked.delete(id);
    if (s && !s.archived) setSessionStatus(id, GITHUB, null);
    return;
  }
  linked.set(id, key);
  const had = s!.sourceStatuses?.[GITHUB]?.pr;
  if (had && had.url !== ref.url) setSessionStatus(id, GITHUB, null);
  else if (had?.stage === 'merged') known.set(key, { at: Date.now(), status: had });
  const seen = known.get(key);
  if (seen) show(id, seen.status);
  if (!seen || Date.now() - seen.at > FRESH_MS) ask(ref);
}

function sweep(): void {
  for (const s of listSessions()) {
    const ref = refOf(s);
    const seen = ref && known.get(prKey(ref));
    if (!seen || Date.now() - seen.at > (seen.status.stage === 'closed' ? CLOSED_MS : FRESH_MS)) refreshPrStatus(s.id);
  }
}

/** The end of a turn, on every engine. A question in the middle of one is not its end. */
function noteTurn(id: string): void {
  const state = getSession(id)?.claude?.state;
  if (state === 'working' || state === 'awaiting-input') inTurn.add(id);
  else if (inTurn.delete(id)) refreshPrStatus(id);
}

/** A row of the chat, or of the log of a helper. Every engine writes its tool calls there in the same form. */
function noteCall(id: string, ev: any): void {
  if (ev?.kind === 'tool-use' && canChangeGithub(ev.name, ev.input)) calls.set(id, (calls.get(id) || new Set()).add(ev.toolUseId));
  else if (ev?.kind === 'tool-result' && calls.get(id)?.delete(ev.toolUseId)) noteGithubWrite(id);
}

function forget(id: string): void {
  linked.delete(id);
  calls.delete(id);
  inTurn.delete(id);
  unlinked.delete(id);
}

export function startPrStatus(): void {
  if (sweeper) return;
  subscribe((msg: any) => {
    const type = String(msg?.type);
    const row = /^(?:chat|subagent):(.+)$/.exec(type);
    if (row) noteCall(row[1], msg.event);
    else if (type === 'session-deleted') forget(msg.id);
    else if (type === 'session-created' || type === 'session-updated') {
      look(String(msg.session?.id));
      noteTurn(String(msg.session?.id));
    } else if (type === 'merge.done' && msg.pr) noteGithubWrite(msg.sessionId);
  });
  for (const s of listSessions()) look(s.id);
  sweep();
  sweeper = setInterval(sweep, SWEEP_MS);
  sweeper.unref?.();
}
