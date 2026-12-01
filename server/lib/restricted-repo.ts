// Every restricted session works in a git repo of its own. No two sessions
// ever share a `.git`: a restricted session opened on the owner's checkout, on a linked worktree, or a child of any
// session gets a PRIVATE repo the host makes from data — never a linked worktree (whose common dir is the owner's
// `.git`), never hard links (a same-uid session could rewrite an owner object).
//
//   source never written by a restricted session (an owner repo) →
//     docker:  `git clone --no-local --no-checkout --reference <owner .git>` — no object copied: the owner's objects
//              are mounted READ-ONLY into the session (planMounts, from this record — never from the fork's own,
//              session-writable alternates file), and a keep-ref per tip in the owner repo stops its gc from pruning
//              what the fork still needs;
//     sidecar: `git clone --no-local --no-checkout` (a copy: owner repos are not mounted into the pod's sandbox);
//   source written by a restricted session (a parent's tree) →
//     `git bundle create` runs INSIDE the source's sandbox; the host reads the bundle as data (safe-fs) and clones
//     it with no global/system config, its objects verified first (verifyBundle) — so nothing of the source's config, hooks or attributes runs here.
// The checkout itself runs in the fork's sandbox: content-borne attributes never meet the owner's global filters.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { cfg } from './config.js';
import { ARIGAMI_DIR } from './instance.js';
import { locateRepo } from './git-locate.js';
import { ensureDirChain, safeReadFile, safeCreateFile, safeOpenRead, safeCopyFile } from './safe-fs.js';
import * as taint from './taint.js';

export interface ForkRecord {
  kind: 'reference' | 'copy' | 'bundle';
  /** The fork's top level (what the session works in). */
  path: string;
  /** The repo it was made from (top level) and that repo's common git dir. */
  origin: string;
  originGitDir: string;
  /** reference kind: the owner's objects dir, mounted read-only into the session. */
  objectsRo?: string;
  /** reference kind: refs/arigami/keep/<sid>/<sha> created in the owner repo. */
  keepRefs?: string[];
  branch: string | null;
  /** The linked worktree the host had made for this session (a ticket's), which the fork took the place of. */
  madeFor?: string;
  /** Branches the last bring-back left out, and why. */
  notBrought?: Record<string, string>;
  createdAt: string;
}

export interface SessionLike { id: string; profile?: unknown; cwd?: string; metadata?: Record<string, any> }
export interface Deps {
  getSession(id: string): SessionLike | null;
  patchSession(id: string, patch: Record<string, unknown>): void;
  /** state.moveSessionCwd — host-only. */
  setCwd(id: string, cwd: string): void;
  /** lib/sandbox.ts routeRun: runs argv in the sandbox of whoever owns `cwd` (the fork is tainted before it is called). */
  routeRun(cwd: string, argv: string[], opts?: { timeoutMs?: number; extraRw?: string[]; extraRo?: string[] }): Promise<{ code: number; out: string; err: string } | null>;
  sidecar: boolean;
  workRoots: string[];
  untildify(p: string): string;
  /** Every session that is not archived. */
  sessions?(): SessionLike[];
  /** session-profile.ts libraryOf: the library profiles a layer stands for. */
  libraryOf?(l: any): string[];
  /** A system line in the session's chat (claude.appendChat). */
  say?(id: string, text: string): void;
}
let deps: Deps | null = null;
export const wire = (d: Deps): void => { deps = d; };

const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const within = (p: string, d: string) => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
/** Max size of a bundle the host accepts from a sandbox (a fork's whole history). */
export const MAX_FORK_BUNDLE = 4 * 1024 * 1024 * 1024;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
export const isRefName = (x: string): boolean => BRANCH_RE.test(x) && !x.includes('..');

/** Host git on a repo it may trust (an owner repo never written by a restricted session, or a fresh clone). */
function hostGit(cwd: string, args: string[], opts: { untrustedData?: boolean } = {}): Promise<{ code: number; out: string; err: string }> {
  // reading data a restricted session produced: none of the owner's global/system config applies to it
  return command('git', ['-C', cwd, ...args], opts.untrustedData ? CLEAN_GIT : {});
}
/** A fetch starts git's own housekeeping in the repo it lands in (from git 2.5x on a repack in the background, each time). Not for
 *  a session's commits, at every turn's end: the owner's repo is repacked when the owner's own git says so. */
const NO_HOUSEKEEPING = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
const CLEAN_GIT = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

/** A host command that does not block the host (a clone of a large repo takes minutes); its answer capped. */
function command(bin: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
    const out: Buffer[] = [], err: Buffer[] = [];
    let size = 0, note = '';
    const t = setTimeout(() => { note = 'timed out'; p.kill('SIGKILL'); }, 600_000);
    const take = (to: Buffer[]) => (d: Buffer) => { if ((size += d.length) > 64 * 1024 * 1024) { note = 'too much output'; p.kill('SIGKILL'); } else to.push(d); };
    p.stdout.on('data', take(out));
    p.stderr.on('data', take(err));
    p.on('error', (e) => { clearTimeout(t); done({ code: 127, out: '', err: e.message }); });
    p.on('close', (code) => { clearTimeout(t); done({ code: note ? 1 : code ?? 1, out: Buffer.concat(out).toString('utf8'), err: note || Buffer.concat(err).toString('utf8') }); });
  });
}

// ---- what a session produced is checked as objects, before anything of it lands -----------------------------------
//
// git does NOT check objects it takes from a BUNDLE (fetch or clone), whatever fetch/transfer.fsckObjects says (a tree
// holding `.git` landed). So every such pack first goes through `git index-pack --strict` into a throwaway repo; only a pack
// that passed is transferred, from the very same file. Everything git calls an error refuses it. Waved through: the
// identity/date/mode quirks old tools wrote into real histories, which `--strict` raises too and which name no path.
const FSCK_QUIRKS = ['zeroPaddedFilemode', 'badTimezone', 'badDate', 'zeroPaddedDate', 'missingSpaceBeforeDate', 'badEmail', 'missingEmail', 'missingSpaceBeforeEmail', 'missingNameBeforeEmail'];
const STRICT = `--strict=${FSCK_QUIRKS.map((q) => `${q}=ignore`).join(',')}`;
const MAX_BUNDLE_HEADER = 16 * 1024 * 1024;
/** What reading a hostile pack may take of the host: half its memory, two cores, below everything else. Linux only. */
let packMemory = Math.max(2 * 1024 ** 3, Math.floor(os.totalmem() / 2));
/** Tests only: a smaller limit. */
export const _setPackMemory = (n: number): void => { packMemory = n; };
const limited = (argv: string[]): string[] => (process.platform === 'linux' ? ['sh', '-c', `ulimit -v ${Math.floor(packMemory / 1024)} 2>/dev/null; exec nice -n 10 "$@"`, 'sh', ...argv] : argv);
// bounded windows: without these git maps a gigabyte of each pack it borrows from, which counts
const PACK_LIMITS = ['-c', 'pack.threads=2', '-c', 'core.packedGitWindowSize=32m', '-c', 'core.packedGitLimit=256m'];

/** Where a bundle's pack starts, from its header alone. A filtered (partial) bundle is refused: it is not complete. */
function bundlePack(file: string): { offset: number; format: string } | string {
  let head: Buffer;
  const { fd, size } = safeOpenRead(file);
  try {
    head = Buffer.alloc(Math.min(size, MAX_BUNDLE_HEADER));
    let n = 0;
    while (n < head.length) { const r = fs.readSync(fd, head, n, head.length - n, n); if (!r) break; n += r; } // session-io: the fd safeOpenRead just checked
  } finally { fs.closeSync(fd); }
  const sep = head.indexOf('\n\n');
  if (sep < 0) return 'no header end';
  const lines = head.subarray(0, sep).toString('utf8').split('\n');
  if (!/^# v[23] git bundle$/.test(lines[0])) return 'not a git bundle';
  let format = 'sha1';
  for (const l of lines.slice(1)) {
    if (!l.startsWith('@')) break;
    const m = /^@object-format=(sha1|sha256)$/.exec(l);
    if (!m) return `it asks for ${l.slice(0, 60)} (a filtered bundle is not complete)`;
    format = m[1];
  }
  return { offset: sep + 2, format };
}

/**
 * Check a bundle's pack on the host, in a throwaway repo under sandbox/build (no config, no network). `objects`: the
 * destination's object dir, for a thin pack's bases and the links to what it already has — only a dir the host trusts.
 * True, or git's reason.
 */
export async function verifyBundle(file: string, o: { objects?: string } = {}): Promise<true | string> {
  let at: ReturnType<typeof bundlePack>;
  try { at = bundlePack(file); } catch (e) { return (e as Error).message; }
  if (typeof at === 'string') return at;
  const q = path.join(ensureDirChain(path.join(ARIGAMI_DIR, 'sandbox'), ['build']), `quarantine-${crypto.randomBytes(6).toString('hex')}`);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  let fd: number | null = null;
  try {
    const init = await command('git', ['init', '--quiet', '--bare', '--template=', ...(at.format === 'sha256' ? ['--object-format=sha256'] : []), q], CLEAN_GIT);
    if (init.code !== 0) return `it could not be checked: ${init.err.trim().slice(0, 200)}`;
    if (o.objects) {
      fs.mkdirSync(path.join(q, 'objects', 'info'), { recursive: true });
      fs.writeFileSync(path.join(q, 'objects', 'info', 'alternates'), `${o.objects}\n`); // host-only: sandbox/build
    }
    fd = safeOpenRead(file).fd;
    for (let left = at.offset; left > 0;) { const n = fs.readSync(fd, Buffer.alloc(Math.min(left, 1 << 20)), 0, Math.min(left, 1 << 20), null); if (!n) return 'cut off'; left -= n; } // session-io: the fd safeOpenRead just checked — the header, so git reads the pack
    return await new Promise<true | string>((done) => {
      const [bin, ...argv] = limited(['git', ...PACK_LIMITS, '--git-dir', q, 'index-pack', STRICT, '--fix-thin', '--stdin']);
      const p = spawn(bin, argv, { cwd: q, env, stdio: [fd!, 'ignore', 'pipe'] });
      let err = '';
      const t = setTimeout(() => p.kill('SIGKILL'), 600_000);
      p.stderr!.on('data', (d) => { if (err.length < 4000) err += d; });
      p.on('error', (e) => { clearTimeout(t); done(e.message); });
      p.on('close', (code, sig) => { clearTimeout(t); done(code === 0 ? true : fsckReason(err) || `git index-pack ended with ${sig || code}`); });
    });
  } catch (e) {
    return (e as Error).message;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    fs.rmSync(q, { recursive: true, force: true }); // host-only: sandbox/build
  }
}
const fsckReason = (err: string): string => err.split('\n').map((l) => l.trim()).filter((l) => /^(error|fatal):/.test(l)).join('; ').slice(0, 300);

/** The same check, run INSIDE a written repo's own sandbox (its objects may name others: the host does not follow them). */
const VERIFY_IN_SANDBOX = `set -e
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1
q=$(mktemp -d); trap 'rm -rf "$q"' EXIT
git init --quiet --bare --template= "$q/r"; mkdir -p "$q/r/objects/info"; printf '%s\\n' "$3" > "$q/r/objects/info/alternates"
tail -c +"$2" "$1" | git --git-dir "$q/r" index-pack ${STRICT} --fix-thin --stdin > /dev/null`;

/** The session's cwd (or worktree) as given. */
const untilde = (p: string): string => deps ? deps.untildify(p) : p;
const cwdOf = (s: SessionLike): string => untilde(String(s.metadata?.worktree || s.cwd || ''));

/**
 * Does this restricted session still need a repo of its own? Yes when its folder is inside a git repo that is not
 * solely its own: an owner repo, another session's tree, or a linked worktree (its common dir lives elsewhere).
 */
export function needsOwnRepo(s: SessionLike): boolean {
  if (!s.profile) return false; // (not wired: still answered, from the disk and the registry — the launch is then refused)
  const cwd = cwdOf(s);
  if (!cwd) return false;
  const repo = locateRepo(cwd);
  if (!repo) return false; // a plain folder: it is the session's own (tainted at launch)
  const fork = s.metadata?.fork as ForkRecord | undefined;
  if (fork?.path && madeFor(s, fork.path) && within(real(cwd), real(fork.path)) && within(repo.commonDir, real(fork.path))) return false;
  if (!within(repo.commonDir, repo.top)) return true; // a linked worktree: its git data is shared
  const owners = taint.writersOf(repo.top); // every session that ever got it, not only the first
  return !(owners.size === 1 && owners.has(s.id));
}

/**
 * Did the HOST make `p` for this session? Its registry recorded exactly that folder for it, under the folder the host
 * keeps that session's own places in. The record in the session's metadata (fork / ownFolder) only says where to look.
 */
function madeFor(s: SessionLike, p: unknown): string | null {
  if (typeof p !== 'string' || !p) return null;
  const r = real(p), holder = path.dirname(r);
  if (path.basename(holder) !== s.id || path.basename(path.dirname(holder)) !== '.arigami-restricted') return null;
  return taint.snapshot().entries.some((e) => e.path === r && e.by === s.id) ? r : null;
}
const NOT_MADE = 'its record names a folder the host did not make for it';
const notMade = (): string => (taint.snapshot().lost ? 'the host\'s record of what restricted sessions wrote is lost — the owner rebuilds it (Settings › Permissions)' : NOT_MADE);
/** The owner objects its own repo borrows, from the host's registry only (never from the session's record). */
export function objectsOf(s: SessionLike): string | undefined {
  const at = madeFor(s, (s.metadata?.fork as ForkRecord | undefined)?.path);
  return at ? taint.snapshot().entries.find((e) => e.path === at && e.by === s.id && e.objectsRo)?.objectsRo : undefined;
}

/**
 * What the owner's rebuild of a lost registry records for a session: every folder the host's records name for it — and, for a repo
 * made by reference, the owner's objects it borrows (its record is the host's alone; without them its history cannot be read).
 */
export function rebuiltEntries(s: SessionLike): Array<{ path: string; by: string; reason: string; objectsRo?: string }> {
  const fork = s.metadata?.fork as ForkRecord | undefined, own = s.metadata?.ownFolder as OwnFolder | undefined;
  const git = fork?.kind === 'reference' && typeof fork.originGitDir === 'string' ? real(fork.originGitDir) : '';
  const objects = git && ['HEAD', 'objects', 'refs'].every((n) => fs.existsSync(path.join(git, n))) ? path.join(git, 'objects') : undefined;
  return [s.cwd, s.metadata?.worktree, fork?.path, own?.path].filter((p): p is string => typeof p === 'string' && !!p).map(untilde)
    .map((p) => ({ path: p, by: s.id, reason: 'rebuilt by the owner from session records', ...(objects && fork && real(p) === real(fork.path) ? { objectsRo: objects } : {}) }));
}

/** The folder of its own the host made for this session, while it works there. */
export const placeOf = (s: SessionLike, given = cwdOf(s)): string | null =>
  [(s.metadata?.fork as ForkRecord | undefined)?.path, (s.metadata?.ownFolder as OwnFolder | undefined)?.path].find((p) => p && within(path.resolve(given), p)) || null;

/**
 * Why a restricted session must not be given the folder its record names: what it points to NOW is not what the host gave
 * it. A session writes its tree — it can swap a subfolder for a link, or write a `.git` file that names another repo.
 */
export function placeError(s: SessionLike, given = cwdOf(s)): string | null {
  if (!s.profile) return null; // (not wired: still answered)
  return given && fs.existsSync(given) ? leadsTo(s, given, real(given)) : null;
}
/** The same, for what that path was FOUND to lead to: who judges a folder and then uses it resolves it once. */
function leadsTo(s: SessionLike, given: string, cwd: string, repo = locateRepo(cwd)): string | null {
  const place = placeOf(s, given);
  if (place && !within(cwd, real(place))) return 'its folder leads out of the one the host made for it';
  if (place && !madeFor(s, place)) return notMade();
  // any folder it was given: what its path leads to now must be a folder the host recorded for it. The owner's "use this
  // folder anyway" for the session names the new one (moved to another disk, say).
  const accepted = (s as { folderAccepted?: { path?: string } | null }).folderAccepted?.path;
  if (!place && !(accepted && within(cwd, accepted)) && !taint.wrote(cwd, s.id) && taint.givenAt(path.resolve(given), s.id)) return 'its folder leads out of the one it was given';
  const bound = s.metadata?.boundTo as string | undefined;
  if (bound && !place && !taint.wrote(cwd, bound) && !taint.wrote(cwd, s.id)) return 'its folder is not one its parent session was given';
  // a child's repo is made from the one its parent was given, not from one its folder merely lies in
  if (bound && !place && repo && !taint.wrote(repo.top, bound) && !taint.wrote(repo.top, s.id)) return 'its repo is not one its parent session was given';
  return repoError(repo);
}
/**
 * A restricted session's folder as it is now, for what the HOST reads, sends or writes there while the session runs (a publish, a
 * gatekeeper call): the real path that was judged, or why not. Not `session.cwd` itself: that path is the session's to swap.
 */
export function rootNow(s: SessionLike, given = cwdOf(s)): { root: string } | { error: string } {
  const at = untilde(given);
  if (!at || !fs.existsSync(at)) return { error: 'its folder does not exist' };
  const root = real(at), error = leadsTo(s, at, root);
  return error ? { error } : { root };
}
/** In a tree a restricted session wrote, git data outside what that session was given is not that tree's. */
function repoError(repo: ReturnType<typeof locateRepo>): string | null {
  if (!repo || !taint.isTainted(repo.top)) return null;
  if (taint.snapshot().lost) return 'the record of what restricted sessions wrote is lost — the owner rebuilds it (Settings › Permissions)';
  const area = taint.rootOf(repo.top) || (deps?.workRoots ?? cfg.sandbox?.workRoots ?? []).map(real).find((w) => within(repo.top, w));
  const out = [repo.gitDir, repo.commonDir].find((d) => !area || !within(d, area));
  return out ? `its .git leads to ${out}, outside the folder it was given` : null;
}

/** The folder a restricted session may start a child in, for the one it named: inside its own (a path of the repo it was
 *  made from means the same place in its own copy), as a real path. '': none in
 *  particular (the host's default, where it gets a folder of its own). Null: not its own. */
export function childCwd(parent: SessionLike, want: string): string | null {
  if (!deps || !parent.profile) return null;
  let p = path.resolve(deps.untildify(want));
  const fork = parent.metadata?.fork as ForkRecord | undefined, own = parent.metadata?.ownFolder as OwnFolder | undefined;
  // the shared folder the parent was kept out of: the child is too — it gets an empty one of its own
  if (own?.path && real(p) === real(own.origin)) return '';
  if (fork?.path && within(real(p), real(fork.origin)) && !within(real(p), real(fork.path))) p = path.join(fork.path, path.relative(real(fork.origin), real(p)));
  if (!fs.existsSync(p)) return null;
  p = real(p);
  return [fork?.path, own?.path, cwdOf(parent)].some((d) => d && within(p, real(d))) && taint.wrote(p, parent.id) ? p : null;
}

/** Where forks live: docker — under the repos dir; sidecar — inside a work root (the only folders the pod shares). */
function forkBase(): string {
  if (deps!.sidecar) {
    if (!deps!.workRoots.length) throw new Error('the sandbox shares no work root to put the session\'s own repo in');
    return ensureDirChain(real(deps!.workRoots[0]), ['.arigami-restricted']);
  }
  const repos = cfg.reposDir ? path.resolve(deps!.untildify(cfg.reposDir)) : path.join(ARIGAMI_DIR, 'repos');
  return ensureDirChain(repos, ['.arigami-restricted']);
}

// one job per session: the readiness gate, the launch backstop and a direct call all join the same one
const inflight = new Map<string, Promise<unknown>>();
const failed = new Map<string, string>();
function joined<T>(id: string, make: () => Promise<T>): Promise<T> {
  let p = inflight.get(id) as Promise<T> | undefined;
  if (!p) {
    p = make().finally(() => inflight.delete(id));
    inflight.set(id, p);
  }
  return p;
}

/**
 * Readiness gate for the profile-limits queue: 'ready', or 'pending' (the fork is being made — the turn waits in the
 * queue and is retried), or an error (shown to the session). Starts the fork the first time it is asked.
 */
export function readiness(id: string): { ready: true } | { pending: string } | { error: string } {
  if (!deps) return { error: 'the host has not finished starting (a restricted session\'s own repo or folder cannot be made yet)' };
  const s = deps.getSession(id);
  const bad = s && placeError(s);
  if (bad) return { error: `restricted session not started: ${bad}` };
  const repo = !!s && needsOwnRepo(s);
  const folder = !!s && !repo ? ownFolderReason(s) : null;
  if (!s || (!repo && !folder)) { failed.delete(id); return { ready: true }; }
  const f = failed.get(id);
  if (f) { failed.delete(id); return { error: f }; }
  if (!inflight.has(id)) {
    const what = repo ? 'repo' : 'folder';
    (repo ? makeOwnRepo(s) : makeOwnFolder(s, folder!)).then(() => undefined, (e) => { failed.set(id, `could not make the session's own ${what}: ${(e as Error).message}`); });
  }
  if (!needsOwnPlace(s)) return { ready: true }; // made at once (an own folder with nothing to copy: the session moved in)
  return { pending: repo
    ? 'making this session a repo of its own (it never works in a shared .git) — the turn starts when it is ready'
    : `giving this session a folder of its own (${folder}) — the turn starts when it is ready` };
}

/** needsOwnRepo, or a plain folder it must not work in (ownFolderReason): the launch backstop in lib/sandbox.ts. */
export const needsOwnPlace = (s: SessionLike): boolean => needsOwnRepo(s) || !!ownFolderReason(s);

/** What `base` is in the repo a fork is made from: a commit, and the full ref it was named by (none: it was a commit's own name). */
interface Base { sha: string; ref: string }
/** A name git could read as a range, an option, a path or a search is not a base. */
const isBase = (b: string): boolean => /^[^\s\x00-\x1f\x7f~^:?*[\\-][^\s\x00-\x1f\x7f~^:?*[\\]{0,199}$/.test(b) && !b.includes('..') && !b.includes('@{');
const FULL_REF = /^refs\/(heads|tags|remotes)\/[^\s\x00-\x1f\x7f~^:?*[\\]{1,240}$/;
/** A branch there, then what git itself takes the name for (a tag, a remote's branch, a commit), then origin's branch of that name — as
 *  a linked worktree's base is found. `run`: git in that repo, where the rest of making the fork runs too; its answer is data. */
async function baseIn(run: (argv: string[]) => Promise<{ code: number; out: string } | null>, base: string): Promise<Base | null> {
  if (!isBase(base)) return null;
  for (const name of [`refs/heads/${base}`, base, `refs/remotes/origin/${base}`]) {
    const c = await run(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]), sha = c?.code === 0 ? c.out.trim() : '';
    if (!SHA_RE.test(sha)) continue;
    const f = (await run(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', name]))?.out.trim() || '';
    return { sha, ref: FULL_REF.test(f) && !f.includes('..') ? f : '' };
  }
  return null;
}

/** Make the fork, check it out in its sandbox, and move the session into it. */
export function makeOwnRepo(s: SessionLike): Promise<ForkRecord> { return joined(s.id, () => doMakeOwnRepo(s)); }
async function doMakeOwnRepo(s: SessionLike): Promise<ForkRecord> {
  if (!deps) throw new Error('restricted-repo is not wired');
  // resolved once, and what was judged is what is used: a live parent can swap the folder between two looks
  const given = cwdOf(s), cwd = real(given);
  const src = locateRepo(cwd);
  if (!src) throw new Error(`${cwd} is not in a git repository`);
  const bad = leadsTo(s, given, cwd, src);
  if (bad) throw new Error(bad);
  const pending = s.metadata?.forkPending as { branch?: string; base?: string } | undefined;
  const rel = path.relative(src.top, cwd);
  const dir = path.join(ensureDirChain(forkBase(), [s.id]), path.basename(src.top) || 'repo');
  if (within(src.top, dir) || within(dir, src.top)) throw new Error('its own repo is not usable any more'); // never remove what it works in
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); // host-only: a half-made fork; its parent chain was just verified (ensureDirChain)
  // by its path as well: a path in a session's folder is a session's, whatever it leads to at this moment
  const sourceTainted = taint.inRecorded(src.top) || taint.isTreeTainted(src.top) || !within(src.commonDir, src.top);
  const record: ForkRecord = { kind: 'copy', path: dir, origin: src.top, originGitDir: src.commonDir, branch: null, createdAt: new Date().toISOString() };
  // `cleanup` is the host's record of a worktree it made (no session sets it); not one a restricted session ever wrote
  if (!within(src.commonDir, src.top) && s.metadata?.cleanup?.length && real(deps.untildify(String(s.metadata.worktree || ''))) === src.top && !taint.isTreeTainted(src.top)) record.madeFor = src.top;
  let headBranch: string | null = null;
  let headSha: string | null = null;
  const inSource = async (argv: string[]) => (sourceTainted ? deps!.routeRun(src.top, ['git', ...argv], { timeoutMs: 120_000 }) : hostGit(src.top, argv));
  const base = pending?.base ? await baseIn(inSource, pending.base) : null;
  if (pending?.base && !base) throw new Error(`base ${String(pending.base).slice(0, 100)} is not a branch, tag or commit of ${src.top}`);

  if (sourceTainted) {
    // 1. the bundle is made INSIDE the source's sandbox (its config runs there, harmlessly)
    const name = `arigami-fork-${crypto.randomBytes(6).toString('hex')}.bundle`;
    const inSrc = path.join(src.gitDir, name);
    const b = await deps.routeRun(src.top, ['git', 'bundle', 'create', '--quiet', inSrc, '--branches', '--tags', 'HEAD', ...(base && !/^refs\/(heads|tags)\//.test(base.ref) ? [base.ref || base.sha] : [])], { timeoutMs: 600_000 });
    if (!b || b.code !== 0) throw new Error(`the source repo could not be bundled in its sandbox: ${(b?.err || 'not routed').trim().slice(0, 200)}`);
    // 2. read as data (no-follow, non-blocking, regular, capped) into a host-only file, then drop it from the source
    const hostTmp = path.join(ensureDirChain(path.join(ARIGAMI_DIR, 'sandbox'), ['build']), name);
    try {
      await safeCopyFile(inSrc, hostTmp, MAX_FORK_BUNDLE);
    } finally { try { fs.rmSync(inSrc, { force: true }); } catch {} } // session-io: the host's own random name; worst case that name is removed elsewhere
    try {
      const ok = await verifyBundle(hostTmp);
      if (ok !== true) throw new Error(`the source repo holds objects git refuses: ${ok}`);
      const heads = await hostGit(path.dirname(hostTmp), ['bundle', 'list-heads', hostTmp], { untrustedData: true });
      const m = /^([0-9a-f]{40}) HEAD$/m.exec(heads.out);
      headSha = m ? m[1] : null;
      for (const l of heads.out.split('\n')) { const x = /^([0-9a-f]{40}) refs\/heads\/(.+)$/.exec(l); if (x && x[1] === headSha && BRANCH_RE.test(x[2])) { headBranch = x[2]; break; } }
      const c = await command('git', ['clone', '--quiet', '--no-checkout', hostTmp, dir], CLEAN_GIT);
      if (c.code !== 0) throw new Error(`clone from the bundle failed: ${c.err.trim().slice(0, 200)}`);
    } finally { fs.rmSync(hostTmp, { force: true }); } // host-only: sandbox/build
    record.kind = 'bundle';
    await hostGit(dir, ['remote', 'set-url', 'origin', 'arigami-parent'], { untrustedData: true });
  } else {
    // an owner repo: host git in it reads only the owner's own config
    const h = await hostGit(src.top, ['symbolic-ref', '-q', '--short', 'HEAD']);
    headBranch = h.code === 0 && BRANCH_RE.test(h.out.trim()) ? h.out.trim() : null;
    headSha = (await hostGit(src.top, ['rev-parse', '--verify', '-q', 'HEAD'])).out.trim() || null;
    const args = deps.sidecar
      ? ['clone', '--quiet', '--no-local', '--no-checkout', `file://${src.top}`, dir]
      : ['clone', '--quiet', '--no-local', '--no-checkout', '--reference', src.commonDir, `file://${src.top}`, dir];
    const c = await command('git', args);
    if (c.code !== 0) throw new Error(`clone failed: ${c.err.trim().slice(0, 200)}`);
    // a clone takes branches and tags: the base may be a remote's branch
    if (base?.ref && (await hostGit(dir, ['cat-file', '-e', `${base.sha}^{commit}`], { untrustedData: true })).code !== 0) await hostGit(dir, [...NO_HOUSEKEEPING, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', `file://${src.top}`, `+${base.ref}:refs/arigami/base`]);
    if (!deps.sidecar) {
      record.kind = 'reference';
      record.objectsRo = path.join(src.commonDir, 'objects');
      // the owner's gc must not prune what the fork's history needs
      const tips = (await hostGit(dir, ['for-each-ref', '--format=%(objectname)'])).out.split('\n').filter((x) => /^[0-9a-f]{40}$/.test(x));
      record.keepRefs = [];
      for (const sha of new Set([...tips, ...(headSha ? [headSha] : []), ...(base ? [base.sha] : [])])) {
        const ref = `refs/arigami/keep/${s.id}/${sha}`;
        if ((await hostGit(src.top, ['update-ref', ref, sha])).code === 0) record.keepRefs.push(ref);
      }
    } else record.kind = 'copy';
  }

  // a branch by the fork's own ref for it (which the new one then tracks); anything else by its commit
  const own = base ? (base.ref.startsWith('refs/heads/') ? base.ref.slice('refs/heads/'.length) : '') : headBranch;
  const tracked = own && BRANCH_RE.test(own) ? `refs/remotes/origin/${own}` : '';
  const at = tracked && (!base || (await hostGit(dir, ['rev-parse', '--verify', '--quiet', `${tracked}^{commit}`], { untrustedData: true })).out.trim() === base.sha) ? tracked : base?.sha || headSha;

  // from here on the fork is the session's: restricted-written, and every git in it runs in a sandbox
  taint.record([dir], s.id, `own repo (${record.kind}) of ${src.top}`, record.objectsRo ? { objectsRo: record.objectsRo } : undefined);
  const branch = pending?.branch && BRANCH_RE.test(pending.branch) ? pending.branch : headBranch;
  const co = branch
    ? ['git', 'checkout', '-q', '-B', branch, ...(at ? [at] : [])]
    : headSha ? ['git', 'checkout', '-q', '--detach', headSha] : null;
  if (co) {
    const r = await deps.routeRun(dir, co, { timeoutMs: 600_000, ...(record.objectsRo ? { extraRo: [record.objectsRo] } : {}) });
    if (!r || r.code !== 0) throw new Error(`checkout in the session's sandbox failed: ${(r?.err || 'not routed').trim().slice(0, 200)}`);
  }
  record.branch = branch || null;
  const newCwd = rel && !rel.startsWith('..') ? path.join(dir, rel) : dir;
  deps.setCwd(s.id, newCwd);
  deps.patchSession(s.id, { metadata: { ...(s.metadata?.worktree || pending ? { worktree: dir } : {}), ...(branch ? { branch } : {}), fork: record, forkPending: null } });
  return record;
}

// ---- bringing the session's commits back into the repo it was made from ------------------------------------------

/** Where a restricted session's branch shows up in its origin repo — never over a local branch. */
export const restrictedRef = (sid: string, branch: string): string => `refs/remotes/restricted/${sid}/${branch}`;
/** Max size of one bring-back bundle (new commits only). */
export const MAX_BRING_BUNDLE = 1024 * 1024 * 1024;
const MAX_BRANCHES = 64;
const SHA_RE = /^[0-9a-f]{40}$/;

let maxBring = MAX_BRING_BUNDLE;
/** Tests only: a smaller cap. */
export const _setMaxBring = (n: number): void => { maxBring = n; };

/**
 * Accept a bundle a session produced, as DATA: readable (not truncated), only `refs/heads/<valid name>` heads, each
 * exactly one of the tips its repo reported. Never runs anything of the session's repo.
 */
export async function acceptBundle(file: string, tips: Record<string, string>): Promise<{ ok: true; heads: Map<string, string> } | { ok: false; reason: string }> {
  let size = 0;
  try { size = fs.lstatSync(file).size; } catch { return { ok: false, reason: 'its bundle is missing' }; }
  if (size > maxBring) return { ok: false, reason: `its bundle is too large (${size} > ${maxBring} bytes)` };
  const whole = await packIntact(file);
  if (whole !== true) return { ok: false, reason: `its bundle is truncated or corrupt (interrupted?): ${whole}` };
  const lh = await hostGit(path.dirname(file), ['bundle', 'list-heads', file], { untrustedData: true });
  if (lh.code !== 0) return { ok: false, reason: `its bundle is unreadable (interrupted?): ${lh.err.trim().slice(0, 200)}` };
  const heads = new Map<string, string>();
  for (const l of lh.out.split('\n').filter(Boolean)) {
    const m = /^([0-9a-f]{40}) refs\/heads\/(\S+)$/.exec(l);
    if (m && BRANCH_RE.test(m[2]) && tips[m[2]] === m[1]) heads.set(m[2], m[1]);
    else if (!/^[0-9a-f]{40} HEAD$/.test(l)) return { ok: false, reason: `its bundle carries an unexpected ref: ${l.slice(0, 120)}` };
  }
  return { ok: true, heads };
}

/**
 * A bundle is a header, a blank line, then a pack ending in a checksum of itself. `git bundle list-heads` reads only the
 * header, so a cut-off bundle passes it: check the pack's signature and trailing checksum here, as data.
 */
export async function packIntact(file: string): Promise<true | string> {
  let at: ReturnType<typeof bundlePack>;
  try { at = bundlePack(file); } catch (e) { return (e as Error).message; }
  if (typeof at === 'string') return at;
  const { fd, size } = safeOpenRead(file, maxBring);
  try {
    const len = at.format === 'sha256' ? 32 : 20, end = size - len;
    if (end - at.offset < 12) return 'no pack data';
    const read = (n: number, pos: number): Promise<Buffer> => new Promise((done, no) => { const b = Buffer.alloc(n); fs.read(fd, b, 0, n, pos, (e, got) => (e ? no(e) : done(b.subarray(0, got)))); });
    if ((await read(4, at.offset)).toString('latin1') !== 'PACK') return 'no pack data';
    const h = crypto.createHash(at.format);
    for (let pos = at.offset; pos < end;) { const b = await read(Math.min(1 << 20, end - pos), pos); if (!b.length) return 'cut off'; h.update(b); pos += b.length; }
    return h.digest().equals(await read(len, end)) ? true : 'pack checksum mismatch';
  } finally { fs.closeSync(fd); }
}

/** `skipped`: what was left out, said to the owner; `left`: the tips of those branches. */
export type BringResult = { ok: true; refs: Record<string, string>; skipped: string[]; left: string[] } | { ok: false; reason: string };
const bringing = new Map<string, Promise<BringResult>>();

/**
 * Bring the session's branches back as `refs/remotes/restricted/<sid>/<branch>` in its origin repo. Everything that
 * reads the fork runs in the fork's sandbox (its tips, and a bundle of the commits the origin does not have); the host
 * takes the bundle as data (no-follow, non-blocking, size cap), keeps only `refs/heads/<valid name>` heads that are
 * among the tips, verifies its objects (verifyBundle), and only then fetches each — into the origin on the host when the origin is an owner repo, or
 * inside the origin's own sandbox when the origin was itself written by a restricted session (a parent's repo).
 * One at a time per session; an interrupted or oversized bundle fails with the reason.
 */
export function bringBack(s: SessionLike): Promise<BringResult> {
  const cur = bringing.get(s.id);
  if (cur) return cur;
  const p = doBringBack(s).finally(() => bringing.delete(s.id));
  bringing.set(s.id, p);
  return p;
}

async function doBringBack(s: SessionLike): Promise<BringResult> {
  if (!deps) return { ok: false, reason: 'not wired' };
  const fork = s.metadata?.fork as ForkRecord | undefined;
  if (!fork?.path || !fs.existsSync(fork.path)) return { ok: false, reason: 'the session has no repo of its own' };
  if (!madeFor(s, fork.path)) return { ok: false, reason: notMade() };
  const origin = locateRepo(fork.origin);
  if (!origin) return { ok: false, reason: `its origin ${fork.origin} is gone` };
  // a parent's repo: the host puts its bundle into that repo's git dir, so not where the parent's `.git` merely points
  const astray = taint.leadsOut(fork.origin) ? 'it leads out of the folder it was given' : repoError(origin);
  if (astray) return { ok: false, reason: `its origin ${fork.origin} is not used: ${astray}` };
  const objectsRo = objectsOf(s), ro = objectsRo ? { extraRo: [objectsRo] } : {};
  // 1. its branch tips — read in its sandbox, validated here
  const t = await deps.routeRun(fork.path, ['git', 'for-each-ref', '--sort=-committerdate', '--format=%(refname) %(objectname)', 'refs/heads'], { timeoutMs: 120_000, ...ro });
  if (!t || t.code !== 0) return { ok: false, reason: `could not read its branches: ${(t?.err || 'not routed').trim().slice(0, 200)}` };
  const tips: Record<string, string> = {};
  // left out, each with its reason: what the host does not take does not keep the rest from coming back
  const not: Record<string, string> = {};
  const left = new Set<string>();
  const leave = (branch: string, sha: string, why: string) => { not[branch.slice(0, 200)] = why; if (SHA_RE.test(sha)) left.add(sha); };
  const lines = t.out.split('\n').filter(Boolean).map((l) => /^refs\/heads\/(\S+) (\S+)$/.exec(l) || ['', l.slice(0, 120), '']);
  // over the limit: its own branch, then the newest
  const own = new Set([s.metadata?.branch, fork.branch].filter(Boolean).map(String));
  for (const [, name, sha] of [...lines.filter((l) => own.has(l[1])), ...lines.filter((l) => !own.has(l[1]))]) {
    if (!BRANCH_RE.test(name) || name.includes('..') || name.endsWith('.lock') || !SHA_RE.test(sha)) leave(name, sha, 'its name has characters the host does not take: rename it (letters, digits, . _ / -)');
    else if (Object.keys(tips).length >= MAX_BRANCHES) leave(name, sha, `more than ${MAX_BRANCHES} branches`);
    else tips[name] = sha;
  }
  const said = () => Object.entries(not).map(([b, why]) => `${b} (${why})`);
  if (!Object.keys(tips).length) { recordLeft(s, not); return { ok: true, refs: {}, skipped: said(), left: [...left] }; }
  // 2. a bundle of what the origin lacks, made in its sandbox, taken as data
  const name = `arigami-bring-${crypto.randomBytes(6).toString('hex')}.bundle`;
  const inFork = path.join(fork.path, '.git', name);
  const b = await deps.routeRun(fork.path, ['git', 'bundle', 'create', '--quiet', inFork, ...Object.keys(tips).map((b) => `refs/heads/${b}`), '--not', '--remotes=origin'], { timeoutMs: 600_000, ...ro });
  let hostBundle: string | null = null;
  let heads = new Map<string, string>();
  try {
    if (b && b.code === 0) {
      hostBundle = path.join(ensureDirChain(path.join(ARIGAMI_DIR, 'sandbox'), ['build']), name);
      try {
        await safeCopyFile(inFork, hostBundle, maxBring);
      } catch (e) {
        return { ok: false, reason: `its bundle was refused: ${(e as Error).message}` };
      }
      const acc = await acceptBundle(hostBundle, tips);
      if (!acc.ok) return { ok: false, reason: acc.reason };
      heads = acc.heads;
    } else if (!(b && /empty bundle/i.test(b.err))) return { ok: false, reason: `could not bundle its commits: ${(b?.err || 'not routed').trim().slice(0, 200)}` };
  } finally { try { fs.rmSync(inFork, { force: true }); } catch {} } // session-io: the host's own random name; worst case that name is removed elsewhere
  // 3. into the origin: its objects verified first, then exactly the expected refs
  const originTainted = taint.isTreeTainted(origin.top);
  const refs: Record<string, string> = {};
  let bundleForOrigin = hostBundle;
  try {
    if (hostBundle && originTainted) {
      // the origin's own sandbox reads it: copy it into the origin's git dir as a fresh file (never through a link)
      bundleForOrigin = path.join(origin.gitDir, name);
      await fs.promises.copyFile(hostBundle, bundleForOrigin, fs.constants.COPYFILE_EXCL); // session-io: a new file in the origin's git dir, never over or through a link
    }
    const run = async (argv: string[]) => originTainted
      ? deps!.routeRun(origin.top, ['git', ...argv], { timeoutMs: 600_000 })
      : await hostGit(origin.top, argv);
    if (bundleForOrigin) {
      const at = bundlePack(hostBundle!); // the host's own copy
      const ok = typeof at === 'string' ? at : !originTainted ? await verifyBundle(hostBundle!, { objects: path.join(origin.commonDir, 'objects') })
        : await deps.routeRun(origin.top, ['sh', '-c', VERIFY_IN_SANDBOX, 'sh', bundleForOrigin, String(at.offset + 1), path.join(origin.commonDir, 'objects')], { timeoutMs: 600_000 })
          .then((r) => (r?.code === 0 ? true as const : fsckReason(r?.err || '') || (r?.err || 'not routed').trim().slice(0, 200)));
      if (ok !== true) return { ok: false, reason: `its bundle holds objects git refuses: ${ok}` };
      const v = await run(['bundle', 'verify', '-q', bundleForOrigin]);
      if (!v || v.code !== 0) return { ok: false, reason: `its bundle does not verify against the origin: ${(v?.err || '').trim().slice(0, 200)}` };
    }
    for (const [branch, sha] of Object.entries(tips)) {
      const target = restrictedRef(s.id, branch);
      const r = heads.has(branch) && bundleForOrigin
        ? await run([...NO_HOUSEKEEPING, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', bundleForOrigin, `+refs/heads/${branch}:${target}`])
        : (await run(['cat-file', '-e', `${sha}^{commit}`]))?.code === 0 ? await run(['update-ref', target, sha]) : { code: 1, out: '', err: `${sha} is not in the origin` };
      if (r && r.code === 0) refs[branch] = sha;
      else leave(branch, sha, `did not come back: ${(r?.err || '').trim().slice(0, 200)}`);
    }
    if (!Object.keys(refs).length) return { ok: false, reason: said().join('; ').slice(0, 400) };
  } finally {
    if (bundleForOrigin && bundleForOrigin !== hostBundle) try { fs.rmSync(bundleForOrigin, { force: true }); } catch {} // session-io: in a written origin's git dir; the host's own random name
    if (hostBundle) fs.rmSync(hostBundle, { force: true }); // host-only: sandbox/build
  }
  deps.patchSession(s.id, { metadata: { fork: { ...fork, brought: refs, broughtAt: new Date().toISOString(), notBrought: not } } });
  sayLeft(s, not, fork.notBrought);
  return { ok: true, refs, skipped: said(), left: [...left] };
}

function recordLeft(s: SessionLike, not: Record<string, string>): void {
  const fork = s.metadata?.fork as ForkRecord;
  deps!.patchSession(s.id, { metadata: { fork: { ...fork, notBrought: not } } });
  sayLeft(s, not, fork.notBrought);
}
/** In the chat, once for each branch that is left out. */
function sayLeft(s: SessionLike, not: Record<string, string>, before: Record<string, string> = {}): void {
  const fresh = Object.entries(not).filter(([b]) => !(b in before));
  if (fresh.length) deps!.say?.(s.id, `[host] not brought back to the owner's repo: ${fresh.slice(0, 20).map(([b, why]) => `${b} (${why})`).join('; ')}${fresh.length > 20 ? `; and ${fresh.length - 20} more` : ''}. The session's other branches were.`);
}

/** Turn end: bring its commits back so the owner sees them (fire and forget; the result is logged). */
export function afterTurn(id: string): void {
  const s = deps?.getSession(id);
  if (!s?.profile || !s.metadata?.fork) return;
  void bringBack(s).then((r) => { if (!r.ok) console.error(`[restricted-repo] ${id}: bring-back failed: ${r.reason}`); else if (r.skipped.length) console.error(`[restricted-repo] ${id}: skipped ${r.skipped.join('; ')}`); });
}

/** Session delete: bring it back one last time, then drop the fork and its keep-refs. Keeps the fork if that fails.
 *  `last`: after the last git in it, before anything is removed: stops what still runs there, or says why it may not go. */
export async function removeOwnRepo(s: SessionLike, last: () => Promise<string | null> = async () => null): Promise<{ removed: boolean; reason?: string }> {
  const own = s.metadata?.ownFolder as OwnFolder | undefined;
  if (own?.path && !s.metadata?.fork) { // its own plain folder: nothing to bring back (its files are its own)
    const at = madeFor(s, own.path);
    if (!at) return { removed: false, reason: `kept ${own.path}: ${notMade()}` };
    const not = await last();
    if (not) return { removed: false, reason: not };
    try { await fs.promises.rm(at, { recursive: true, force: true }); } catch (e) { return { removed: false, reason: (e as Error).message }; } // session-io: a folder the host made for exactly this session (madeFor), as a real path
    return { removed: true };
  }
  const fork = s.metadata?.fork as ForkRecord | undefined;
  if (!fork?.path) return { removed: false, reason: 'no own repo' };
  const at = madeFor(s, fork.path);
  if (!at) return { removed: false, reason: `kept ${fork.path}: ${notMade()}` };
  const r = await bringBack(s);
  if (!r.ok) return { removed: false, reason: `kept: ${r.reason}` };
  if (r.left.length) { // commits only a left-out branch has would go with the repo
    const ro = objectsOf(s);
    const u = await deps!.routeRun(fork.path, ['git', 'rev-list', '--max-count=1', ...r.left, '--not', '--remotes=origin', ...Object.values(r.refs)], { timeoutMs: 120_000, ...(ro ? { extraRo: [ro] } : {}) });
    if (!u || u.code !== 0 || u.out.trim()) return { removed: false, reason: `kept: branches with commits nothing else has were not brought back — ${r.skipped.join('; ').slice(0, 400)} (Import a clean copy takes them)` };
  }
  const not = await last();
  if (not) return { removed: false, reason: not };
  const origin = locateRepo(fork.origin);
  if (origin && fork.keepRefs?.length && !taint.isTreeTainted(origin.top)) for (const ref of fork.keepRefs.filter((r) => r.startsWith(`refs/arigami/keep/${s.id}/`) && SHA_RE.test(r.slice(`refs/arigami/keep/${s.id}/`.length)))) await hostGit(origin.top, ['update-ref', '-d', ref]);
  try { await fs.promises.rm(at, { recursive: true, force: true }); } catch (e) { return { removed: false, reason: (e as Error).message }; } // session-io: a folder the host made for exactly this session (madeFor), as a real path
  return { removed: true };
}

// ---- a plain folder a restricted session must not work in: a folder of its own ------------------------------------
//
// A restricted session on a plain folder owns it: read-write, and everything under it counts as restricted-written
// (host git sandboxed, Full sessions refused) — and readable by the session. Fine for a folder of its own; not for a
// work-area root (the workspace, the repos dir, a sidecar work root, the home), a folder holding git repos, or one
// another session works in (a child on its parent's folder). Those get a folder of their own instead — the session is
// told in its chat — unless the OWNER chose "use this folder anyway" for the session or its profile. A child on its
// parent's folder gets a copy of that folder's files, packed in the parent's sandbox and unpacked in its own.

export interface OwnFolder { path: string; origin: string; reason: string; seededFrom?: string; createdAt: string }
const ANYWAY_FILE = (): string => path.join(ARIGAMI_DIR, 'sandbox', 'folder-anyway.json');
/** Host-only: profiles (by id) whose sessions use the folder they are given, whatever it holds. */
export function profilesAnyway(): Record<string, { by: string; at: string }> {
  try { const j = JSON.parse(fs.readFileSync(ANYWAY_FILE(), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } // host-only: sandbox/ (never mounted)
}
export function setProfileAnyway(name: string, on: boolean, by: string): void {
  const all = profilesAnyway();
  if (on) all[name] = { by, at: new Date().toISOString() }; else delete all[name];
  const f = ANYWAY_FILE();
  ensureDirChain(path.join(ARIGAMI_DIR, 'sandbox'), []);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 }); // host-only: sandbox/ (never mounted)
  fs.renameSync(`${f}.tmp`, f); // host-only: sandbox/ (never mounted)
}
const layerNames = (s: SessionLike): string[] => {
  const ls = (s.profile as { layers?: Array<{ name?: string; ref?: string }> } | undefined)?.layers;
  // by profile id, not by its display name; a changed session's copy counts as the profiles it was made from
  return Array.isArray(ls) ? ls.flatMap((l) => deps?.libraryOf?.(l) ?? [String(l?.ref || l?.name || '')]).filter(Boolean) : [];
};
function acceptedAnyway(s: SessionLike, cwd: string): boolean {
  const mine = (s as { folderAccepted?: { path?: string } | null }).folderAccepted?.path;
  if (mine && within(cwd, mine)) return true;
  const names = layerNames(s), ok = profilesAnyway();
  return names.length > 0 && names.every((n) => ok[n]);
}

/** Work-area roots: a session folder must not be one of these, nor contain one. */
function workAreaRoots(): string[] {
  return [cfg.reposDir, path.join(ARIGAMI_DIR, 'workspace'), path.join(ARIGAMI_DIR, 'repos'), path.join(ARIGAMI_DIR, 'worktrees'),
    cfg.defaultCwd, ...(deps?.workRoots ?? cfg.sandbox?.workRoots ?? []), process.env.HOME, ARIGAMI_DIR].filter(Boolean).map((p) => real(untilde(String(p))));
}

/** Git repos under `dir` (a bounded walk, links never followed): up to `max` of them. */
function reposUnder(dir: string, max = 3, depth = 4, budget = 20_000): string[] {
  const found: string[] = [];
  const walk = (d: string, k: number) => {
    if (found.length >= max || k > depth || budget <= 0) return;
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (--budget <= 0 || found.length >= max) return;
      if (e.name === '.git') { found.push(d); continue; }
      if (e.isDirectory() && e.name !== 'node_modules') walk(path.join(d, e.name), k + 1);
    }
  };
  walk(dir, 0);
  return found;
}

/** Why this restricted session must not work in its plain folder (null: it may). */
export function ownFolderReason(s: SessionLike, { accepted = true } = {}): string | null {
  if (!s.profile) return null;
  const given = cwdOf(s);
  if (!given || !fs.existsSync(given)) return null;
  const cwd = real(given);
  if (locateRepo(cwd)) return null; // a repo: needsOwnRepo decides
  const own = s.metadata?.ownFolder as OwnFolder | undefined;
  if (own?.path && madeFor(s, own.path) && within(cwd, real(own.path))) return null;
  if (accepted && acceptedAnyway(s, cwd)) return null;
  const roots = workAreaRoots();
  const root = roots.find((r) => within(r, cwd)); // cwd IS a work-area root or holds one
  if (root) return root === cwd ? 'its folder is a shared work area' : `its folder holds the work area ${root}`;
  const repos = reposUnder(cwd);
  if (repos.length && !keptPlain(s, cwd)) return `its folder holds git repositories (${repos.map((r) => path.relative(cwd, r) || '.').join(', ')}${repos.length >= 3 ? ', …' : ''})`;
  if (!deps && parentIdOf(s)) return 'whether it is its parent session\'s folder is not known yet';
  if (parentFolderOf(s, cwd)) return 'it is its parent session\'s folder';
  const writers = [...taint.ownersOf(cwd)].filter((x) => x !== s.id);
  if (writers.length) return `another session (${writers.join(', ')}) works in its folder`;
  return null;
}

const parentIdOf = (s: SessionLike): string | null => (s.profile as { parent?: string | null } | undefined)?.parent || (s.metadata?.master as string | undefined) || null;
/**
 * A plain folder this session first started in stays its own when it clones a repo there: the host recorded then that it
 * held none (lib/taint.ts, host-only), and nobody else got it since — another restricted session, a Full one the owner
 * opened there anyway, its parent. Everything under it counts as written by it, so host git there is sandboxed.
 */
function keptPlain(s: SessionLike, cwd: string): boolean {
  if (!taint.startedPlain(cwd, s.id)) return false;
  const pid = parentIdOf(s);
  return !others(s, cwd).some((o) => o.id === pid || (!o.profile && (o as { taintAccepted?: unknown }).taintAccepted));
}
/** The other sessions whose folder is `cwd` or in it. */
const others = (s: SessionLike, cwd: string): SessionLike[] =>
  (deps?.sessions?.() || []).filter((o) => o.id !== s.id && !!cwdOf(o) && within(real(cwdOf(o)), cwd));

/** Is `cwd`, where this session is about to start for the first time, a plain folder of nobody else's? (for taint.record) */
export function isPlainStart(s: SessionLike, cwd: string): boolean {
  if (!deps || taint.isRecorded(cwd) || locateRepo(cwd)) return false;
  return ownFolderReason(s, { accepted: false }) === null && !others(s, real(cwd)).some((o) => !o.profile);
}

/** The parent session's folder when `cwd` is in it (a child must not write what its parent — Full or not — runs in). */
function parentFolderOf(s: SessionLike, cwd: string): string | null {
  const pid = parentIdOf(s);
  const p = pid && deps ? deps.getSession(pid) : null;
  if (!p) return null;
  const pf = cwdOf(p);
  if (!pf) return null;
  const pr = real(pf);
  return within(cwd, pr) ? pr : null;
}

/** Make the session's own folder (a copy of its parent's files when it sat on its parent's folder) and move it in. */
export function makeOwnFolder(s: SessionLike, reason: string): Promise<OwnFolder> { return joined(s.id, () => doMakeOwnFolder(s, reason)); }
async function doMakeOwnFolder(s: SessionLike, reason: string): Promise<OwnFolder> {
  if (!deps) throw new Error('restricted-repo is not wired');
  const bad = placeError(s);
  if (bad) throw new Error(bad);
  const origin = real(cwdOf(s));
  const dir = ensureDirChain(forkBase(), [s.id, 'work']);
  taint.record([dir], s.id, `own folder (instead of ${origin})`);
  let seededFrom: string | undefined;
  // only its parent's folder is copied — never a work area or a tree of repos (the session would read all of it)
  if (parentFolderOf(s, origin) && !workAreaRoots().some((r) => within(r, origin)) && !reposUnder(origin).length) {
    const name = `.arigami-seed-${crypto.randomBytes(6).toString('hex')}.tar`;
    const inOrigin = path.join(origin, name), inDir = path.join(dir, name);
    const argv = ['tar', '-C', origin, `--exclude=./${name}`, '-cf', inOrigin, '.'];
    // packed where the folder's own rules run it: its sandbox if a restricted session wrote it, else the host (tar
    // stores links as links and runs nothing from the folder)
    const t = taint.isTreeTainted(origin) ? await deps.routeRun(origin, argv, { timeoutMs: 600_000 })
      : await command(argv[0], argv.slice(1));
    try {
      if (!t || t.code !== 0) throw new Error(`its parent's folder could not be packed: ${(t?.err || 'not routed').trim().slice(0, 200)}`);
      if (!safeCreateFile(dir, name, safeReadFile(inOrigin, MAX_SEED_TAR))) throw new Error('its own folder already holds a file by that name'); // data: no-follow, regular, capped
    } finally { try { fs.rmSync(inOrigin, { force: true }); } catch {} } // session-io: the host's own random name; worst case that name is removed elsewhere
    const x = await deps.routeRun(dir, ['tar', '-C', dir, '--no-same-owner', '--no-same-permissions', '-xf', inDir], { timeoutMs: 600_000 });
    try { fs.rmSync(inDir, { force: true }); } catch {} // session-io: the host's own random name; worst case that name is removed elsewhere
    if (!x || x.code !== 0) throw new Error(`the copy could not be unpacked in its own sandbox: ${(x?.err || 'not routed').trim().slice(0, 200)}`);
    seededFrom = origin;
  }
  const rec: OwnFolder = { path: dir, origin, reason, ...(seededFrom ? { seededFrom } : {}), createdAt: new Date().toISOString() };
  deps.setCwd(s.id, dir);
  deps.patchSession(s.id, { metadata: { ownFolder: rec } });
  deps.say?.(s.id, `This restricted session works in a folder of its own, ${dir}, not ${origin}: ${reason}.` +
    (seededFrom ? ' It starts with a copy of its parent\'s files.' : '') +
    ' The owner can choose "use this folder anyway" (everything under it then counts as written by a restricted session, and the session can read all of it).');
  return rec;
}
/** Max size of the copy of a parent's folder. */
export const MAX_SEED_TAR = 512 * 1024 * 1024;

/** The owner chose "use this folder anyway" for this session: back to the folder it was given (host-only). */
export function useFolderAnyway(id: string): { ok: true; path: string } | { ok: false; error: string } {
  const s = deps?.getSession(id);
  if (!s) return { ok: false, error: 'no such session' };
  if (!s.profile) return { ok: false, error: 'a Full session needs no override' };
  const own = s.metadata?.ownFolder as OwnFolder | undefined;
  const target = own?.origin || real(cwdOf(s));
  if (own?.path && within(real(cwdOf(s)), real(own.path))) deps!.setCwd(id, target);
  return { ok: true, path: target };
}

// ---- the owner takes a restricted-written repo back: a clean clone ------------------------------------------------

/**
 * "Import": a fresh clone of a repo a restricted session wrote, made from DATA — its branches and tags bundled inside
 * the repo's sandbox, its objects verified, cloned and checked out by the host with no global/system config — so the new repo's
 * git config, hooks and info/ are the host's, not that session's. The FILES are still its work: reviewing them before
 * running anything (an install, a build) is the owner's job, as with any contribution. Returns the new folder.
 */
export async function importClean(src: string): Promise<{ path: string } | { error: string }> {
  if (!deps) return { error: 'not wired' };
  const repo = locateRepo(src);
  if (!repo) return { error: `${src} is not a git repository (only a repo can be imported)` };
  if (!taint.isTreeTainted(repo.top)) return { error: `${repo.top} was never written by a restricted session — nothing to import` };
  const name = `arigami-import-${crypto.randomBytes(6).toString('hex')}.bundle`;
  const inSrc = path.join(repo.gitDir, name);
  const b = await deps.routeRun(repo.top, ['git', 'bundle', 'create', '--quiet', inSrc, '--branches', '--tags', 'HEAD'], { timeoutMs: 600_000 });
  if (!b || b.code !== 0) return { error: `could not bundle it in its sandbox: ${(b?.err || 'not routed').trim().slice(0, 200)}` };
  const hostTmp = path.join(ensureDirChain(path.join(ARIGAMI_DIR, 'sandbox'), ['build']), name);
  try {
    await safeCopyFile(inSrc, hostTmp, MAX_FORK_BUNDLE);
  } catch (e) { return { error: `its bundle was refused: ${(e as Error).message}` }; }
  finally { try { fs.rmSync(inSrc, { force: true }); } catch {} } // session-io: the host's own random name; worst case that name is removed elsewhere
  try {
    const whole = await packIntact(hostTmp);
    if (whole !== true) return { error: `its bundle is truncated or corrupt: ${whole}` };
    const ok = await verifyBundle(hostTmp);
    if (ok !== true) return { error: `it holds objects git refuses: ${ok}` };
    const dest = path.join(path.dirname(repo.top), `${path.basename(repo.top)}-imported-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
    const c = await command('git', ['clone', '--quiet', hostTmp, dest], CLEAN_GIT);
    if (c.code !== 0) return { error: `clone failed: ${c.err.trim().slice(0, 200)}` };
    await hostGit(dest, ['remote', 'set-url', 'origin', 'arigami-imported'], { untrustedData: true });
    return { path: dest };
  } finally { fs.rmSync(hostTmp, { force: true }); } // host-only: sandbox/build
}
