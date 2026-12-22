// Keeps the GitHub status of every session that has a pull request. It reads GitHub in the background only: one query for
// many pull requests, on a slow timer and when something says that a pull request moved.
import { subscribe } from './bus.js';
import { getSession, listSessions, setSessionStatus, type Session } from './state.js';
import { GITHUB } from './session-statuses.js';
import { ghGraphql, ghPausedUntil, noteGhRate } from './lib/gh-graphql.js';
import { PR_STAGE_FRAGMENT, prStatusOf, type PrStatus } from './lib/pr-stage.js';
import { prRefOf, type PrRef } from './lib/review-approval.js';
import { buildPrBatchQuery, parsePrBatch, PR_BATCH_SIZE, prKey } from './listeners-pr.js';

const SLOW_MS = 5 * 60_000;
const FRESH_MS = 60_000;
const GATHER_MS = 500; // changes that come together become one query
const RECHECK_MS = 15_000; // GitHub computes a conflict only after somebody asks

const linked = new Map<string, string>(); // session → the pull request it has now
const known = new Map<string, { at: number; status: PrStatus }>();
const wanted = new Map<string, PrRef>();
const rechecks = new Set<string>();
let flushing = false;
let timer: NodeJS.Timeout | null = null;
let slow: NodeJS.Timeout | null = null;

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

async function flush(): Promise<void> {
  if (flushing) return;
  flushing = true;
  let next = GATHER_MS;
  try {
    while (wanted.size) {
      const paused = ghPausedUntil(Date.now());
      if (paused) { next = paused - Date.now(); break; }
      const batch = [...wanted.values()].slice(0, PR_BATCH_SIZE);
      for (const ref of batch) wanted.delete(prKey(ref));
      await read(batch);
    }
  } catch (e) {
    console.error('[pr-status]', (e as Error).message);
  } finally {
    flushing = false;
    if (wanted.size) plan(next);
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

/** Something happened on the pull request of this session. Answers at once. */
export function refreshPrStatus(id: string): void {
  const ref = refOf(getSession(id));
  if (ref) ask(ref);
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
    if (!ref || known.get(prKey(ref))?.status.stage === 'merged') continue;
    if (Date.now() - (known.get(prKey(ref))?.at || 0) > FRESH_MS) ask(ref);
  }
}

export function startPrStatus(): void {
  if (slow) return;
  subscribe((msg: any) => {
    if (msg?.type === 'session-deleted') linked.delete(msg.id);
    else if (msg?.type === 'session-created' || msg?.type === 'session-updated') look(String(msg.session?.id));
  });
  for (const s of listSessions()) look(s.id);
  slow = setInterval(sweep, SLOW_MS);
  slow.unref?.();
}
