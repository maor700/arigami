// The GitHub source of the statuses on a session (session-statuses.ts). It keeps the status of every session that has a pull
// request: the one in metadata.pr, or else the one it finds by the branch. A found one is for the status only. Approve and
// Merge follow metadata.pr alone.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { subscribe } from './bus.js';
import { getSession, listListeners, listSessions, setSessionStatus, untildify, type Session } from './state.js';
import { onActivity } from './session-activity.js';
import { GITHUB } from './session-statuses.js';
import { onPrRead, readPrBatch, type PrRead } from './pr-reader.js';
import { canChangeGithub } from './lib/gh-action.js';
import { Budget, slowdown } from './lib/gh-budget.js';
import { ghGraphql, ghPausedUntil, ghRate, noteGhRate } from './lib/gh-graphql.js';
import { buildBranchQuery, prOfBranch, rateOf, type BranchTarget } from './lib/pr-branch.js';
import { prStatusOf, type PrStatus } from './lib/pr-stage.js';
import { prRefOf, type PrRef } from './lib/review-approval.js';
import { githubSlug } from './lib/worktree-reap.js';
import { isWritten } from './lib/written-tree.js';
import { PR_BATCH_SIZE, prKey, type PrTarget } from './listeners-pr.js';

const execFileP = promisify(execFile);

const TICK_MS = 10_000;
const OPEN_MS = 30_000;
const CLOSED_MS = 5 * 60_000; // a closed pull request can open again, a merged one cannot
const QUIET: [since: number, every: number][] = [[24 * 3_600_000, 5 * 60_000], [2 * 3_600_000, 60_000]];
const LISTENED_MS = 90_000; // the listener reads it every 30 s, so this is only for a listener that is late
const BRANCH_MS = 5 * 60_000;
const FRESH_MS = 10_000;
const GATHER_MS = 500; // changes that come together become one query
const SOON_MS = 2_000; // the next command of the agent often follows at once
const AGAIN_MS = 7_000; // right after a write GitHub can answer with what was there before it
const RECHECK_MS = 15_000; // GitHub computes a conflict only after somebody asks
const TURN_READS = 6;

/** `status`: null when the pull request is not there, or the login cannot see it. Absent when no read worked yet. */
interface Known { at: number; movedAt: number; status?: PrStatus | null }
interface Reads { left: number; soon?: NodeJS.Timeout; again?: NodeJS.Timeout }

const linked = new Map<string, string>(); // session → the pull request it has now
const known = new Map<string, Known>();
const wanted = new Map<string, { ref: PrTarget; now: boolean }>();
const found = new Map<string, { branch: string; ref: PrRef }>();
const looked = new Map<string, { branch: string; at: number }>();
const unlinked = new Set<string>(); // sessions to find a pull request for
const rechecks = new Set<string>();
const reads = new Map<string, Reads>(); // for the running turn of a session
const budget = new Budget();
let flushing = false;
let timer: NodeJS.Timeout | null = null;
let ticker: NodeJS.Timeout | null = null;

// ---- which pull request -------------------------------------------------------------------------------------------------

/** The branch to find a pull request for. Null: the session has a link, or somebody took it away, or the owner must confirm it. */
function branchOf(s: Session | null): string | null {
  const md: any = s?.metadata || {};
  if (!s || s.archived || s.profile || md.fork || md.pr !== undefined || md.prNumber != null) return null;
  const branch = typeof md.branch === 'string' ? md.branch.trim() : '';
  return branch && branch !== md.base ? branch : null;
}

function refOf(s: Session | null): PrRef | null {
  if (!s || s.archived) return null;
  const set = prRefOf(s.metadata);
  const branch = branchOf(s);
  if (set || !branch) return set;
  const f = found.get(s.id);
  if (f) return f.branch === branch ? f.ref : null;
  const kept = s.sourceStatuses?.[GITHUB];
  return kept?.pr?.branch === branch ? prRefOf({ pr: kept.url }) : null;
}

const stageOf = (ref: PrRef): string | undefined => known.get(prKey(ref))?.status?.stage;
const ended = (ref: PrRef): boolean => ['merged', 'closed'].includes(String(stageOf(ref)));

function show(id: string, p: PrStatus): void {
  const branch = branchOf(getSession(id));
  setSessionStatus(id, GITHUB, { id: p.stage, url: p.url, at: p.at, pr: branch ? { ...p, branch } : p, completed: p.stage === 'merged' });
}

async function targetOf(id: string): Promise<(BranchTarget & { id: string }) | null> {
  const s = getSession(id);
  const branch = branchOf(s);
  const dir = untildify(String(s?.metadata?.worktree || s?.cwd || ''));
  if (!branch) return null;
  looked.set(id, { branch, at: Date.now() });
  if (!dir || isWritten(dir)) return null;
  const url = await execFileP('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 10_000 }).then((r) => r.stdout, () => '');
  const [owner, repo] = githubSlug(url)?.split('/') || [];
  return owner && repo ? { id, owner, repo, branch } : null;
}

async function find(ids: string[]): Promise<void> {
  const targets = (await Promise.all(ids.map(targetOf))).filter((t) => t !== null);
  if (!targets.length) return;
  const { query, vars } = buildBranchQuery(targets);
  const res = await ghGraphql(query, vars);
  budget.spend(Number(res.data?.data?.rateLimit?.cost) || 1);
  if (!res.ok) {
    setTimeout(() => { for (const t of targets) unlinked.add(t.id); plan(GATHER_MS); }, BRANCH_MS).unref?.();
    return;
  }
  noteGhRate(rateOf(res.data?.data));
  targets.forEach((t, i) => {
    const s = getSession(t.id);
    const ref = prRefOf({ pr: prOfBranch(res.data?.data?.[`p${i}`], t.branch, s?.createdAt || '') });
    if (!ref || branchOf(s) !== t.branch) return;
    found.set(t.id, { branch: t.branch, ref });
    look(t.id);
  });
}

// ---- when to read it ----------------------------------------------------------------------------------------------------

/** 0: read now. The listeners, the agents and the hourly budget come before a status. */
function waitFor(now: number): number {
  const paused = ghPausedUntil(now);
  if (paused) return paused - now;
  const rate = ghRate(now);
  if (rate && slowdown(rate.remaining) === Infinity) return rate.resetAt - now;
  return budget.wait(now);
}

function everyOf(key: string, k: Known, now: number, listened: Set<string>): number {
  if (k.status?.stage === 'merged') return Infinity;
  if (k.status === null || k.status?.stage === 'closed') return CLOSED_MS;
  if (!k.status) return OPEN_MS;
  const still = now - Math.max(k.movedAt, Date.parse(k.status.at) || 0);
  const every = QUIET.find(([since]) => still > since)?.[1] ?? OPEN_MS;
  return Math.max(every, listened.has(key) ? LISTENED_MS : 0) * slowdown(ghRate(now)?.remaining);
}

/** The pull requests to read again by `now`. */
function due(now: number): PrRef[] {
  const listened = new Set(listListeners().filter((l) => l.type === 'github-pr' && l.status === 'watching').map((l) => prKey(l.params as unknown as PrTarget)));
  const out = new Map<string, PrRef>();
  for (const s of listSessions()) {
    const ref = refOf(s);
    const key = ref && prKey(ref);
    const k = key && known.get(key);
    if (ref && key && (!k || now - k.at >= everyOf(key, k, now, listened))) out.set(key, ref);
  }
  return [...out.values()];
}

/** What the next query of the listeners can take along. `theirs`: what is in it already. */
export function dueForListeners(theirs: Set<string>): PrTarget[] {
  const now = Date.now();
  if (!ticker || waitFor(now)) return [];
  const refs = due(now + TICK_MS).filter((r) => !theirs.has(prKey(r)));
  for (const r of refs) wanted.delete(prKey(r));
  if (refs.length) budget.spend(Math.ceil(refs.length / PR_BATCH_SIZE));
  return refs;
}

function plan(ms: number): void {
  if (timer || flushing) return;
  timer = setTimeout(() => { timer = null; void flush(); }, ms);
  timer.unref?.();
}
function ask(ref: PrTarget, now = true): void {
  const key = prKey(ref);
  wanted.set(key, { ref, now: now || !!wanted.get(key)?.now });
  plan(GATHER_MS);
}

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  let next = GATHER_MS;
  try {
    while (wanted.size || unlinked.size) {
      const wait = waitFor(Date.now());
      if (wait) { next = wait; break; }
      if (unlinked.size) {
        const ids = [...unlinked].slice(0, PR_BATCH_SIZE);
        for (const id of ids) unlinked.delete(id);
        await find(ids);
        continue;
      }
      const batch = [...wanted.values()].sort((a, b) => Number(b.now) - Number(a.now)).slice(0, PR_BATCH_SIZE).map((w) => w.ref);
      for (const ref of batch) wanted.delete(prKey(ref));
      budget.spend((await readPrBatch(batch)).cost);
    }
  } catch (e) {
    console.error('[pr-status]', (e as Error).message);
  } finally {
    flushing = false;
    if (wanted.size || unlinked.size) plan(next);
  }
}

/** GitHub said something about a pull request, to this file or to the listeners. */
function got(t: PrTarget, r: PrRead, viewer: string | null): void {
  const key = prKey(t);
  const now = Date.now();
  const had = known.get(key);
  const ids = [...linked].filter(([, k]) => k === key).map(([id]) => id);
  if (!ids.length) return;
  const status = 'snap' in r ? prStatusOf(r.snap, viewer, had?.status) : null;
  if (!('snap' in r) || !status) {
    const gone = 'err' in r && r.err.kind === 'gone';
    known.set(key, { at: now, movedAt: had?.movedAt || 0, status: gone ? null : had?.status });
    if (gone) for (const id of ids) setSessionStatus(id, GITHUB, null);
    return;
  }
  status.url = prRefOf({ repo: `${t.owner}/${t.repo}`, prNumber: t.number })!.url;
  const moved = !!had?.status && JSON.stringify(had.status) !== JSON.stringify(status);
  known.set(key, { at: now, movedAt: moved ? now : had?.movedAt || 0, status });
  for (const id of ids) show(id, status);
  const second = rechecks.delete(key);
  if (r.snap.state === 'OPEN' && r.snap.mergeable === 'UNKNOWN' && !second) {
    rechecks.add(key);
    setTimeout(() => ask(t), RECHECK_MS).unref?.();
  }
}

// ---- what happened ------------------------------------------------------------------------------------------------------

function refresh(id: string): void {
  const s = getSession(id);
  const ref = refOf(s);
  if (ref && stageOf(ref) !== 'merged') ask(ref);
  if (branchOf(s) && (!ref || ended(ref))) {
    unlinked.add(id);
    plan(GATHER_MS);
  }
}

/** Something was written to GitHub for this session: one look soon, and one after the last write. A turn has TURN_READS of them. */
function wrote(id: string, soon = SOON_MS): void {
  const r = reads.get(id) || { left: TURN_READS };
  reads.set(id, r);
  const later = (which: 'soon' | 'again', ms: number): void => {
    r[which] = setTimeout(() => { r[which] = undefined; refresh(id); }, ms);
    r[which]!.unref?.();
  };
  if (!r.soon && r.left > 0) { r.left--; later('soon', soon); }
  if (r.again) clearTimeout(r.again);
  else if (r.left > 0) r.left--;
  else return;
  later('again', AGAIN_MS);
}

/** The host itself changed this pull request. */
export function notePrWrite(ref: PrTarget): void {
  const key = prKey(ref).toLowerCase();
  for (const [id, k] of linked) if (k.toLowerCase() === key) wrote(id, 0);
}

/** The session is new, or something on it changed: maybe its pull request. */
function look(id: string): void {
  const s = getSession(id);
  const branch = branchOf(s);
  const ref = refOf(s);
  if (branch && !ref && looked.get(id)?.branch !== branch) {
    unlinked.add(id);
    plan(GATHER_MS);
  }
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
  else if (had?.stage === 'merged') known.set(key, { at: Date.now(), movedAt: 0, status: had });
  const seen = known.get(key);
  if (seen?.status) show(id, seen.status);
  if (!seen || (seen.status?.stage !== 'merged' && Date.now() - seen.at > FRESH_MS)) ask(ref);
}

function tick(): void {
  const now = Date.now();
  for (const ref of due(now)) ask(ref, false);
  if (![...linked.values()].some((k) => { const s = known.get(k)?.status?.stage; return s && s !== 'merged' && s !== 'closed'; })) return;
  for (const s of listSessions()) {
    if (branchOf(s) && !refOf(s) && now - (looked.get(s.id)?.at || 0) >= BRANCH_MS * slowdown(ghRate(now)?.remaining)) unlinked.add(s.id);
  }
  if (unlinked.size) plan(GATHER_MS);
}

function forget(id: string): void {
  for (const m of [linked, found, looked, reads]) m.delete(id);
  unlinked.delete(id);
}

export function startPrStatus(): void {
  if (ticker) return;
  onPrRead(got);
  subscribe((msg: any) => {
    if (msg?.type === 'session-deleted') forget(msg.id);
    else if (msg?.type === 'session-created' || msg?.type === 'session-updated') look(String(msg.session?.id));
    else if (msg?.type === 'merge.done' && msg.pr) wrote(msg.sessionId, 0);
  });
  onActivity((id, a) => {
    if (a.kind === 'outside') {
      if (canChangeGithub(a.tool, a.command)) wrote(id);
    } else if (a.kind === 'turn-ended') {
      const r = reads.get(id);
      if (r) r.left = TURN_READS;
      refresh(id);
    } else {
      const ref = refOf(getSession(id));
      if (!ref || Date.now() - (known.get(prKey(ref))?.at || 0) > FRESH_MS) refresh(id);
    }
  });
  for (const s of listSessions()) look(s.id);
  ticker = setInterval(tick, TICK_MS);
  ticker.unref?.();
}
