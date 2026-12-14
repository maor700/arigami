// May the host run a program in this folder? Not in a tree a restricted session wrote (lib/taint.ts): its git config,
// hooks and scripts are that session's. Every host-side git/install asks here: in such a tree the run is routed to a
// sandbox (lib/sandbox.ts routeRun, wired at boot), and with no route it is REFUSED — never the host.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import * as taint from './taint.js';
import { locateRepo } from './git-locate.js';

/** `unavailable`: it could not be run at all (refused, no sandbox, a timeout) and why — not an answer of the program. */
export interface RunResult { code: number; out: string; err: string; unavailable?: string }
export interface RunOpts { timeoutMs?: number; extraRw?: string[]; needsNet?: boolean }
export type Route = (cwd: string, argv: string[], opts?: RunOpts) => Promise<RunResult | null>;

let route: Route | null = null;
export const setRoute = (r: Route | null): void => { route = r; };

/** Did a restricted session write this tree (or the git data it uses)? */
export const isWritten = (p: string): boolean => taint.isTreeTainted(p);

export const refused = (cwd: string, argv: string[]): RunResult => {
  const why = `refused: ${cwd} was written by a restricted session, and no sandbox is there to run ${argv[0]} in it`;
  return { code: 1, out: '', err: why, unavailable: why };
};

/** The sandbox's answer, or a refusal, for a written tree; null: the host may run it itself. */
export async function routeWritten(cwd: string, argv: string[], opts?: RunOpts): Promise<RunResult | null> {
  if (route) return route(cwd, argv, opts);
  return isWritten(cwd) ? refused(cwd, argv) : null;
}

// Which nested repos a repo tracks — by index mtime, so a render asks once.
const nested = new Map<string, { at: string; links: string[] | null }>();

/** The nested repos `top` tracks, as paths; null: could not tell. */
async function linksOf(repo: { top: string; gitDir: string }): Promise<string[] | null> {
  let at = '';
  try { const s = fs.statSync(path.join(repo.gitDir, 'index')); at = `${s.mtimeMs}:${s.size}`; } catch { return []; }
  const known = nested.get(repo.top);
  if (known?.at === at) return known.links;
  const out = await new Promise<string | null>((done) => execFile('git', ['-C', repo.top, 'ls-files', '-s', '-z'], { maxBuffer: 256 * 1024 * 1024, timeout: 30_000 }, (e, o) => done(e ? null : String(o))));
  const links = out === null ? null : out.split('\0').filter((l) => l.startsWith('160000 ')).map((l) => path.join(repo.top, l.slice(l.indexOf('\t') + 1)));
  nested.set(repo.top, { at, links });
  return links;
}

const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Does a nested repo `top` tracks, or one nested in it at any depth, hold something a restricted session wrote? */
async function nestedWritten(top: string, depth = 0): Promise<boolean> {
  const repo = locateRepo(top);
  if (!repo || (depth && repo.top !== realOr(top))) return false; // a nested repo that is not checked out (no directory, an empty one)
  const links = depth > 8 ? null : await linksOf(repo);
  if (links === null) return true; // could not tell: leave them alone
  for (const l of links) if (taint.isTreeTainted(l) || taint.holdsWritten(l) || await nestedWritten(l, depth + 1)) return true;
  return false;
}

/**
 * git asks every nested repo a repo tracks for its status, with that repo's own config, and those the ones nested in them
 * too. In a repo that tracks one a restricted session wrote, or one that holds such a folder, the host's git leaves nested repos
 * alone, whatever the repo's config or .gitmodules says; any other repo, and a host no restricted session ever wrote on, gets
 * `args` unchanged.
 */
export async function hostArgs(cwd: string, args: string[]): Promise<string[]> {
  if (!['status', 'diff', 'diff-index', 'commit', 'add', 'stash'].includes(args[0]) || !taint.snapshot().entries.length) return args;
  const repo = locateRepo(cwd);
  if (!repo || !fs.existsSync(path.join(repo.gitDir, 'index')) || !(await nestedWritten(repo.top).catch(() => true))) return args; // could not tell: leave them alone, never fail the call
  const [cmd, ...rest] = args;
  return ['-c', 'diff.ignoreSubmodules=all', cmd, ...(['status', 'diff', 'diff-index'].includes(cmd) ? ['--ignore-submodules=all'] : []), ...rest];
}

/**
 * git in a tree NO restricted session wrote (the caller asked isWritten / routeWritten first), without blocking the host.
 * `out` loses only its last line end: a row of `git status --porcelain` can start with a space that means something.
 */
export function plainGit(cwd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((done) => execFile('git', ['-C', cwd, ...args], { maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL' },
    (e, out, err) => done({ ok: !e, out: String(out).replace(/\n$/, ''), err: String(err).trim() || (e ? e.message : '') })));
}
