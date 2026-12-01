// Find a repo's top-level and common git dir WITHOUT running git — so the host never executes a session-controlled
// `.git/config` just to locate a restricted session's tree. `git rev-parse
// --show-toplevel --git-common-dir` reads the repo config (and can trip core.fsmonitor / include.path), which is a
// host-escape when the tree belongs to a restricted session. This reads the on-disk layout instead: a `.git`
// directory, or a linked worktree's `.git` file (`gitdir: …`) plus its `commondir` pointer. No child process, no
// config, no hooks. Node built-ins only — git.ts, reap and lib/sandbox.ts all load it.
import fs from 'node:fs';
import path from 'node:path';
import { safeReadFile } from './safe-fs.js';

export interface RepoInfo {
  /** The work tree's top level (realpath). */
  top: string;
  /** The git dir of THIS work tree (a linked worktree's own gitdir, or `<top>/.git`). */
  gitDir: string;
  /** The common git dir shared by all worktrees of the repo (realpath). */
  commonDir: string;
}

const real = (p: string): string => {
  try { return fs.realpathSync(p); } catch { return p; }
};

/** Resolve the repo `cwd` is inside by reading the filesystem, or null if it is not in a work tree. */
export function locateRepo(cwd: string): RepoInfo | null {
  let dir = real(cwd);
  for (;;) {
    const dotgit = path.join(dir, '.git');
    let st: fs.Stats | undefined;
    // a `.git` that is a link: git follows it, so what it leads to is this tree's git data
    try { st = fs.lstatSync(dotgit); if (st.isSymbolicLink()) st = fs.statSync(dotgit); } catch { st = undefined; }
    if (st) {
      if (st.isDirectory()) {
        const gitDir = real(dotgit);
        return { top: dir, gitDir, commonDir: resolveCommonDir(gitDir) };
      }
      if (st.isFile()) {
        // a linked worktree: `.git` is a file `gitdir: <path to the worktree's gitdir>`
        const gd = readGitdirFile(real(dotgit), dir);
        if (gd) return { top: dir, gitDir: gd, commonDir: resolveCommonDir(gd) };
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// A pointer that cannot be read as a small plain file (a fifo, a directory, oversized): the repo's git data is NOT its own
// as far as anyone here can tell — '/' lies in no tree, so every "is it inside" rule refuses it.
const UNREADABLE = '/';
const MAX_POINTER = 4096;

/** `--git-common-dir`: the worktree gitdir's `commondir` pointer if present, else the gitdir itself. */
function resolveCommonDir(gitDir: string): string {
  const f = path.join(gitDir, 'commondir');
  try {
    const rel = safeReadFile(real(f), MAX_POINTER).toString('utf8').replace(/[\r\n]+$/, ''); // exactly what git cuts; git follows a link here: so do we, then read it safely
    return rel ? real(path.resolve(gitDir, rel)) : gitDir;
  } catch (e) {
    // a normal (non-worktree) .git has no commondir
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? gitDir : UNREADABLE;
  }
}

/** Parse a `.git` FILE (`gitdir: <path>`) to the worktree's gitdir, resolved against the work tree. */
function readGitdirFile(dotgit: string, top: string): string | null {
  let body = '';
  try { body = safeReadFile(dotgit, MAX_POINTER).toString('utf8'); } catch { return null; }
  const m = /^gitdir: ([^]+?)[\r\n]*$/.exec(body); // as git: at the start, one space, only the end of line cut
  if (!m) return null;
  return real(path.isAbsolute(m[1]) ? m[1] : path.resolve(top, m[1]));
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/+@-]{0,199}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * A branch's tip from the ref files (loose, then packed), as data — no git, which in a tree a session wrote could start
 * what its config names (even `rev-parse <ref>^{commit}`: a promisor remote). Null: no such branch, or not a plain sha.
 */
export function readBranchTip(commonDir: string, branch: string): string | null {
  if (!BRANCH.test(branch) || branch.split('/').some((c) => c === '' || c.startsWith('.') || c.endsWith('.lock'))) return null;
  try {
    const v = safeReadFile(path.join(commonDir, 'refs', 'heads', branch), 4096).toString('utf8').trim();
    return SHA.test(v) ? v : null;
  } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EISDIR', 'ENOTREG'].includes((e as NodeJS.ErrnoException).code || '')) return null; }
  try {
    for (const l of safeReadFile(path.join(commonDir, 'packed-refs'), 64 * 1024 * 1024).toString('utf8').split('\n')) {
      const [sha, ref] = l.split(' ');
      if (ref === `refs/heads/${branch}`) return SHA.test(sha) ? sha : null;
    }
  } catch { /* none */ }
  return null;
}
