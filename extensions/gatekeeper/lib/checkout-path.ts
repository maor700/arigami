// Path-safety for github_checkout — deliberately FREE of any store/env import, so a test (or anything) can use it
// without pulling store.ts, whose module-level DIR would otherwise be frozen (and, with no env, default to a live dir)
// before the caller sets GATEKEEPER_DIR. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Every component from `root` down to `target` is a real dir, no symlink on the way — checked right before a write, to
 * close the realpath→write TOCTOU: the session shares the dir and can swap a parent component for a symlink out of its
 * own directory between the earlier checkoutTarget() realpath check and the copy. Throws if any component is a symlink
 * or leads out of `root`.
 */
export function assertRealChainInside(root: string, target: string): void {
  const realRoot = fs.realpathSync(root);
  const rel = path.relative(realRoot, path.resolve(realRoot, target));
  if (rel === '') return;
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('the checkout must be inside the session\'s own directory');
  let cur = realRoot;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return; // not yet created (the leaf) — its parent chain is verified, mkdir creates it
    if (st.isSymbolicLink()) throw new Error(`refusing to write through a symlink (${part}) in the checkout path`);
  }
}

const within = (p: string, d: string): boolean => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
/** A small plain file of a session's (never a fifo, a directory, a link's target outside is judged by the caller); null: none. */
function pointer(f: string): string | null {
  let fd: number;
  try { fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } // session-io: non-blocking, checked below
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 65536) throw new Error(`the checkout's ${path.basename(f)} is not a plain file`);
    const b = Buffer.alloc(st.size);
    return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)).toString('utf8'); // session-io: the fd just checked
  } finally { fs.closeSync(fd); }
}

/**
 * The git dir of a session's checkout, when all of its git data is the session's: in `roots` (the folders the host gave it), or —
 * for the objects it borrows — exactly one of `objects` (the host's record). A `.git` file, `commondir`, `alternates` or a linked
 * directory naming another repo would make the host read that one. Throws with the reason. (Files are not followed one by one: a
 * linked pack or object is reached only by a name that is the hash of what is in it.)
 */
export function ownGitDir(target: string, roots: string[], objects: string[] = []): string {
  const no = (what: string): never => { throw new Error(`the checkout's ${what} leads out of the session's own directory`); };
  const inside = (p: string, what: string): string => { const r = fs.realpathSync(p); return roots.some((d) => within(r, d)) ? r : no(what); };
  const dot = path.join(target, '.git'), st = fs.statSync(dot, { throwIfNoEntry: false });
  let git: string;
  if (st && !st.isDirectory()) {
    const m = /^gitdir: ([^]+?)[\r\n]*$/.exec(pointer(inside(dot, '.git')) ?? '');
    git = inside(path.resolve(target, m ? m[1] : no('.git')), '.git');
  } else git = inside(st ? dot : target, '.git'); // none: a bare repo, or git says it is no repo
  const cd = fs.existsSync(path.join(git, 'commondir')) ? pointer(inside(path.join(git, 'commondir'), 'commondir')) : null;
  const common = cd === null ? git : inside(path.resolve(git, cd.replace(/[\r\n]+$/, '')), 'commondir');
  const store = (dir: string, depth: number): void => {
    inside(dir, 'objects');
    for (const e of fs.readdirSync(dir)) if (e.length === 2 || e === 'pack' || e === 'info') inside(path.join(dir, e), 'objects');
    const alt = path.join(dir, 'info', 'alternates');
    if (!fs.existsSync(alt)) return;
    for (const l of (pointer(inside(alt, 'alternates')) ?? '').split('\n')) {
      if (!l || l.startsWith('#')) continue;
      if (l.startsWith('"') || depth > 4) no('alternates');
      const d = path.resolve(dir, l);
      if (!fs.existsSync(d)) continue; // git leaves it out
      if (!objects.includes(fs.realpathSync(d))) { inside(d, 'alternates'); store(d, depth + 1); }
    }
  };
  for (const d of ['objects', 'refs']) if (fs.existsSync(path.join(common, d))) inside(path.join(common, d), d);
  if (fs.existsSync(path.join(common, 'objects'))) store(path.join(common, 'objects'), 0);
  return git;
}
