// Tearing a session down: one fixed procedure, run by the host, every time.
//
// Before this, what a deletion removed depended on three things outside the
// host's control: whether the agent had written `metadata.cleanup` (shell
// commands it composed for itself while provisioning), whether it had written
// them correctly, and whether whoever deleted the session passed
// `run_cleanup`. On a busy shared host that left detached Storybooks and vites
// running for sessions long gone, worktrees from the pr-review launcher that
// nothing had ever recorded, and dozens of stray entries in /tmp.
//
// Now: `reapSession()` is the only teardown, it takes no instructions from
// the agent, and it always runs in this order —
//   1. processes   everything carrying this session's ARIGAMI_SESSION_ID, found
//                  by env marker (session-procs.ts) so a detached dev server is
//                  found too; wait for them to exit
//   2. worktree    the one this session owns. A person's delete removes it with
//                  everything in it. Any other delete removes it only if git
//                  proves nothing in it is unique (worktree-reap.ts); otherwise
//                  it is kept and listed in kept-worktrees.json with the reason
//   3. scratch     the session's TMPDIR (scratch.ts)
//   4. transcript  the chat log file
// Processes go first because a worktree removed under a still-running dev
// server or typecheck gets written back into.
//
// `sweep()` is the backstop for anything that escaped — a host crash
// mid-delete, or a session deleted before this existed — and runs on a timer
// in the host, not as an agent's judgement call.
import fs from 'node:fs';
import path from 'node:path';
import * as state from './state.js';
import { worktreeInfo } from './git.js';
import * as procs from './lib/session-procs.js';
import * as wt from './lib/worktree-reap.js';
import { locateRepo } from './lib/git-locate.js';
import { isWritten, plainGit } from './lib/written-tree.js';
import * as scratch from './lib/scratch.js';
import { ARIGAMI_DIR } from './lib/instance.js';
import { CHROME_SESSIONS_DIR, removeSessionProfile } from './lib/chrome.js';

export const KEPT_FILE = path.join(ARIGAMI_DIR, 'kept-worktrees.json');

export interface KeptWorktree {
  dir: string;
  sessionId: string;
  title: string;
  reasons: string[];
  at: string;
  /** The session's PR, so a later sweep can ask GitHub the same question. */
  hints?: wt.ReapHints;
}

export interface ReapReport {
  /** null = this platform can't read process environments (Windows). */
  processes: { found: number; stopped: number; survived: number[] } | null;
  worktree: wt.WorktreeResult | null;
  scratch: boolean;
  transcript: boolean;
  /** a restricted session's own repo (lib/restricted-repo.ts): removed after its commits were brought back, else kept */
  ownRepo?: { removed: boolean; reason?: string };
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  const r = await plainGit(cwd, args, 15_000);
  return r.ok ? r.out : null;
}

const norm = (p: string) => path.resolve(p).replace(/\/+$/, '');
const inside = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);

/**
 * The linked worktree this session owns, or null: the one recorded in `metadata.worktree` (by the host that made it,
 * or by the agent that did). A folder the session was only opened in (`cwd`) belongs to whoever made it.
 *
 * A dispatch WORKER never owns the worktree it runs in unless the host
 * recorded one for it: a read-only worker runs in its master's checkout, and
 * removing that would destroy a live sibling (a real incident — see
 * cleanupPlan in api.ts, same rule).
 */
export async function ownedWorktree(s: any): Promise<{ dir: string; branch: string | null } | null> {
  const made = await madeWorktree(s);
  return made && !inUse(made.dir, s.id) ? made : null;
}

/** False for a session that was only opened in the worktree. A ticket session records the worktree that its branch already had, without a cleanup. */
export const madeItsWorktree = (md: any): boolean => !!md?.worktree && !md.worktreeReused && !(md.ticket && md.role !== 'worker' && !md.cleanup);

/** Another session works there, so a delete must not take the folder away. */
const inUse = (dir: string, except = ''): boolean =>
  state.listSessions({ archived: true }).some((o) => {
    const at = state.untildify((o.metadata as any)?.worktree) || state.untildify(o.cwd);
    return o.id !== except && !!at && inside(norm(at), dir);
  });

async function madeWorktree(s: any): Promise<{ dir: string; branch: string | null } | null> {
  const md = s?.metadata || {};
  // a restricted session works in a repo or folder of its own (removeOwnRepo): a linked worktree it sits on is not its
  if (s?.profile) return null;
  if (!madeItsWorktree(md)) return null;
  let dir: string | null = null;
  const at = (state.untildify(md.worktree) as string) || '';
  if (md.role !== 'worker' && at && isWritten(at)) {
    // a Full session on a tree a restricted session wrote: the disk layout only, never that tree's own answers
    const r = locateRepo(at);
    if (!r || r.commonDir === r.gitDir) return null;
    dir = r.top;
  } else if (md.role === 'worker') {
    const recorded = Array.isArray(md.cleanup) && md.cleanup.length > 0;
    if (!recorded) return null;
    dir = state.untildify(md.worktree) || null;
  } else {
    const info = await worktreeInfo(s);
    if (!info.linked || !info.dir) return null;
    dir = info.dir;
  }
  if (!dir) return null;
  // cwd may be a subdirectory of the worktree; the worktree is its toplevel.
  const written = isWritten(dir);
  const top = written ? locateRepo(dir)?.top || null : await git(dir, ['rev-parse', '--show-toplevel']);
  const root = norm(top || dir);
  return { dir: root, branch: written ? null : await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']) };
}

/** The linked worktree a session sits on but does not own (ownedWorktree), so it stays — and the host says so. */
function notItsWorktree(s: any): { dir: string; reasons: string[] } | null {
  const md = s?.metadata || {};
  if (!s?.profile && (madeItsWorktree(md) || md.role === 'worker')) return null;
  const at = (state.untildify(md.worktree || s?.cwd) as string) || '';
  const r = at ? locateRepo(at) : null;
  if (!r || r.gitDir === r.commonDir) return null;
  return { dir: r.top, reasons: [s.profile ? 'a restricted session does not own the linked worktree it was opened on — remove it by hand if nothing else needs it' : 'this session was opened in it and did not create it'] };
}

function readKept(): KeptWorktree[] {
  try {
    const v = JSON.parse(fs.readFileSync(KEPT_FILE, 'utf8')); // host-only: state dir
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writeKept(rows: KeptWorktree[]): void {
  fs.mkdirSync(path.dirname(KEPT_FILE), { recursive: true });
  fs.writeFileSync(KEPT_FILE, JSON.stringify(rows, null, 2)); // host-only: state dir
}

/** Worktrees a deletion refused to remove, still on disk. */
export function keptWorktrees(): KeptWorktree[] {
  const rows = readKept();
  const alive = rows.filter((r) => fs.existsSync(r.dir));
  if (alive.length !== rows.length) writeKept(alive);
  return alive;
}

/** A person deletes one kept worktree with everything in it. null = it is not on the list. */
export async function discardKept(dir: string): Promise<wt.WorktreeResult | null> {
  const row = keptWorktrees().find((r) => r.dir === dir);
  if (!row) return null;
  if (inUse(dir, row.sessionId)) return { dir, outcome: 'kept', reasons: [IN_USE] };
  const res = await wt.reap(dir, { hints: row.hints, discard: true });
  if (res.outcome === 'removed') writeKept(readKept().filter((r) => r.dir !== dir));
  return res;
}

function chatFiles(sessionId: string): string[] {
  try {
    return fs
      .readdirSync(state.CHAT_DIR)
      .filter((n) => n === `${sessionId}.jsonl` || n.startsWith(`${sessionId}.`))
      .map((n) => path.join(state.CHAT_DIR, n));
  } catch {
    return [];
  }
}

/**
 * The teardown. Which parts run is fixed per caller, not chosen by an agent:
 *
 *   delete    reapSession(s, ALL)                         — plus { discard: true } when a person deletes
 *   archive   reapSession(s, { processes: true })            — work and history stay,
 *             plus { worktree: true } when the operator ticks "remove worktree"
 *   merge     reapSession(s, { worktree: true })             — the session lives on
 */
export const ALL = { processes: true, worktree: true, ephemera: true } as const;

const WRITTEN_WT = 'written by a restricted session: remove it by hand';
/** The ticket worktree the host made for this restricted session, which it never worked in (its fork took its place). */
async function ticketWorktree(s: any): Promise<{ dir: string; written: boolean } | null> {
  const made = s?.profile ? s.metadata?.fork?.madeFor : null;
  if (typeof made !== 'string' || !fs.existsSync(made)) return null;
  if (isWritten(made)) return { dir: made, written: true };
  const owned = await ownedWorktree({ id: s.id, cwd: made, metadata: { worktree: made } });
  return owned && { dir: owned.dir, written: false };
}

const IN_USE = 'another session works in it';

async function reapWorktree(s: any, dir: string, report: ReapReport, discard: boolean): Promise<void> {
  const hints = wt.hintsFrom(s.metadata);
  report.worktree = inUse(dir, s.id) ? { dir, outcome: 'kept', reasons: [IN_USE] } : await wt.reap(dir, { hints, discard });
  if (report.worktree.outcome !== 'kept') return;
  const rows = readKept().filter((r) => r.dir !== dir);
  rows.push({ dir, sessionId: s.id, title: String(s.title || s.id), reasons: report.worktree.reasons || [], at: new Date().toISOString(), hints });
  writeKept(rows);
}

export async function reapSession(
  s: any,
  { processes = false, worktree = false, ephemera = false, discard = false }: { processes?: boolean; worktree?: boolean; ephemera?: boolean; discard?: boolean }
): Promise<ReapReport> {
  const report: ReapReport = { processes: null, worktree: null, scratch: false, transcript: false };

  if (processes) {
    const rows = procs.list();
    if (rows) {
      const mine = procs.ofSession(rows, s.id, procs.HOST_MARK);
      const r = await procs.stop(mine.map((m) => m.pid));
      report.processes = { found: mine.length, stopped: r.stopped.length, survived: r.survived };
    }
  }

  // nothing of the session runs while what it wrote is removed: a process left there could rearrange the tree meanwhile
  const sbx = s.profile ? await import('./lib/sandbox.js') : null;
  const stop = async (): Promise<string | null> => {
    if (sbx && !(await sbx.stopSessionContainers(s.id).catch(() => false))) return 'kept: its container could not be stopped';
    await sbx?.stopWarmExec(s.id);
    return null;
  };
  if (worktree && (s.metadata?.fork || s.metadata?.ownFolder)) {
    const rr = await import('./lib/restricted-repo.js');
    report.ownRepo = await rr.removeOwnRepo(s, stop);
    // the ticket worktree the host made for it, which it never worked in: the same conservative rule as any other
    const made = report.ownRepo.removed ? await ticketWorktree(s) : null;
    if (made && !made.written) await reapWorktree(s, made.dir, report, discard);
    else if (made) report.worktree = { dir: made.dir, outcome: 'kept', reasons: [WRITTEN_WT] };
  }
  // its warm exec container (lib/sandbox.ts) goes with it
  if (sbx) try { if (processes || ephemera) await stop(); else await sbx.stopWarmExec(s.id); } catch {}
  if (worktree && !s.metadata?.fork) {
    const other = notItsWorktree(s); // never on the sweep's list: it is not ours to remove later either
    if (other) report.worktree = { ...other, outcome: 'kept' };
    const owned = await madeWorktree(s);
    if (owned) await reapWorktree(s, owned.dir, report, discard);
  }

  // a user per session (sandbox.sessionUsers): its sandbox dir goes, and its id is free (or retired while its folder stays)
  if (sbx && ephemera) try { sbx.releaseSessionUser(s); } catch {}
  if (ephemera) {
    report.scratch = await scratch.remove(s.id);
    for (const f of chatFiles(s.id)) {
      try {
        fs.rmSync(f, { force: true }); // host-only: the chat logs
        report.transcript = true;
      } catch {
        /* best effort — a log file is not worth failing a delete over */
      }
    }
  }
  return report;
}

/** What a delete WOULD do — for the confirmation dialog. Changes nothing. */
export async function preview(s: any): Promise<{
  processes: { pid: number }[] | null;
  worktree: wt.WorktreeVerdict | null;
  scratch: string | null;
}> {
  const rows = procs.list();
  const own = await madeWorktree(s);
  const owned = own && !inUse(own.dir, s.id) ? own : null;
  const other = own && !owned ? { dir: own.dir, reasons: [IN_USE] } : notItsWorktree(s);
  const made = await ticketWorktree(s);
  let scratchDir: string | null = null;
  try {
    const d = scratch.dirFor(s.id);
    if (fs.existsSync(d)) scratchDir = d;
  } catch {
    /* unsafe id — nothing to show */
  }
  return {
    processes: rows ? procs.ofSession(rows, s.id, procs.HOST_MARK).map((r) => ({ pid: r.pid })) : null,
    worktree: owned ? await wt.inspect(owned.dir, { hints: wt.hintsFrom(s?.metadata) }) : other ? { ...other, action: 'keep', branch: null }
      : made ? made.written ? { dir: made.dir, action: 'keep', branch: null, reasons: [WRITTEN_WT] } : await wt.inspect(made.dir, { hints: wt.hintsFrom(s?.metadata) }) : null,
    scratch: scratchDir,
  };
}

export interface SweepReport {
  processes: number;
  scratch: number;
  chrome: number;
  transcripts: number;
  /** Kept worktrees of deleted sessions that are clean now and were removed. */
  worktrees: number;
}

/**
 * Remove what belongs to sessions that no longer exist. Archived sessions are
 * alive for this purpose — their files are kept on purpose so unarchiving
 * resumes where it left off.
 */
export async function sweep(): Promise<SweepReport> {
  const live = new Set(state.listSessions({ archived: true }).map((s) => s.id));
  const out: SweepReport = { processes: 0, scratch: 0, chrome: 0, transcripts: 0, worktrees: 0 };

  const rows = procs.list();
  if (rows) {
    const orphans = procs.orphans(rows, live, procs.HOST_MARK);
    if (orphans.length) out.processes = (await procs.stop(orphans.map((o) => o.pid))).stopped.length;
  }
  for (const id of scratch.ids()) if (!live.has(id) && (await scratch.remove(id))) out.scratch++;
  try {
    for (const id of fs.readdirSync(CHROME_SESSIONS_DIR)) {
      if (!/^sess_[A-Za-z0-9_-]+$/.test(id) || live.has(id)) continue;
      removeSessionProfile(id);
      out.chrome++;
    }
  } catch {
    /* no profiles dir */
  }
  try {
    for (const n of fs.readdirSync(state.CHAT_DIR)) {
      const id = /^(sess_[A-Za-z0-9_-]+)\./.exec(n)?.[1];
      if (!id || live.has(id)) continue;
      fs.rmSync(path.join(state.CHAT_DIR, n), { force: true }); // host-only: the chat logs
      out.transcripts++;
    }
  } catch {
    /* no chat dir */
  }
  // A worktree a delete refused to remove may have become safe since (committed
  // and pushed, or its stray edit dropped): ask the same conservative rule again.
  // Also re-asked: whether GitHub has it in a PR (merged since, say).
  const rows2 = readKept();
  if (rows2.length) {
    const left: KeptWorktree[] = [];
    for (const r of rows2) {
      if (live.has(r.sessionId) || inUse(r.dir)) {
        left.push(r);
        continue;
      }
      const res = await wt.reap(r.dir, { hints: r.hints });
      if (res.outcome === 'kept' || res.outcome === 'failed') left.push(res.reasons ? { ...r, reasons: res.reasons } : r);
      else if (res.outcome === 'removed') out.worktrees++;
    }
    if (left.length !== rows2.length || left.some((r, i) => r !== rows2[i])) writeKept(left);
  }
  return out;
}

const SWEEP_EVERY_MS = 10 * 60_000;

/** Start the periodic sweep. The first pass waits so sessions can respawn. */
export function startSweeper(log: (m: string) => void = console.log): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await sweep();
      const n = r.processes + r.scratch + r.chrome + r.transcripts + r.worktrees;
      if (n)
        log(
          `[reap] swept leftovers of deleted sessions: ${r.processes} processes, ${r.scratch} scratch dirs, ` +
            `${r.chrome} browser profiles, ${r.transcripts} transcripts, ${r.worktrees} worktrees`
        );
    } catch (e) {
      log(`[reap] sweep failed: ${(e as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(tick, 90_000);
  const every = setInterval(tick, SWEEP_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
