// What a RESTRICTED session ever got to write. Host or Full-session git in
// such a tree reads config, hooks, attributes and scripts the restricted session controls — the host escape. So
// "may the host run git here?" is decided by this registry, NOT by which sessions are alive: it survives archive,
// delete, reap, restore and host restarts.
//
//   - host-only: $ARIGAMI_DIR/sandbox/tainted.json (+ .bak). sandbox/ itself is never mounted into a sandbox (the
//     sidecar mounts only sandbox/sessions; the egress container only sandbox/egress);
//   - an entry is a realpath plus its device+inode+birth time, so a moved/renamed folder (same filesystem), a bind mount
//     of it and a symlinked path to it are still recognised, and a new folder that merely got its inode is not. A COPY (cp -r) is a different inode: it is not tracked — its
//     config and hooks travel with it (docs/SANDBOX.md § What is not isolated);
//   - every sidecar work root is tainted as a whole (every restricted session can write all of it);
//   - fail closed: a registry that existed and is now missing or unreadable, with no good backup, makes EVERY path
//     tainted until the owner rebuilds it (rebuild()), and says so in the log.
// Node built-ins + the instance dir + config only — the sandbox and the git hooks import it.
import fs from 'node:fs';
import path from 'node:path';
import { ARIGAMI_DIR } from './instance.js';
import { cfg } from './config.js';
import { locateRepo } from './git-locate.js';

/** `btimeNs`: the folder's birth time (absent: none was known). */
export interface TaintEntry { path: string; dev: number; ino: number; btimeNs?: string; by: string; reason: string; at: string; objectsRo?: string;
  /** `by` first started here when it was a plain folder: no repos in it, no work area, nobody else's (restricted-repo.ts). */
  plain?: true;
  /** Other sessions that got it read-write later. */
  also?: string[] }

const dir = () => path.join(ARIGAMI_DIR, 'sandbox');
export const TAINT_FILE = (): string => path.join(dir(), 'tainted.json');
const BAK = () => `${TAINT_FILE()}.bak`;
/** Written once, when the first entry is recorded: from then on a missing registry means LOST, not "never used". */
const MARK = () => path.join(dir(), '.taint-initialized');

type State = { entries: TaintEntry[]; lost: boolean; loadedFrom: string | null };
let cache: State | null = null;

const parse = (raw: string): TaintEntry[] | null => {
  try {
    const v = JSON.parse(raw);
    if (!v || !Array.isArray(v.entries)) return null;
    return v.entries.filter((e: any) => e && typeof e.path === 'string' && Number.isFinite(e.dev) && Number.isFinite(e.ino));
  } catch { return null; }
};

function load(): State {
  if (cache) return cache;
  const read = (f: string) => { try { return parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }; // host-only: sandbox/ is never mounted
  const main = read(TAINT_FILE());
  if (main) return (cache = { entries: main, lost: false, loadedFrom: TAINT_FILE() });
  const bak = read(BAK());
  if (bak) {
    console.error(`[taint] ${TAINT_FILE()} is missing or unreadable — using its backup`);
    return (cache = { entries: bak, lost: false, loadedFrom: BAK() });
  }
  if (fs.existsSync(MARK())) {
    console.error(`[taint] the restricted-write registry is LOST (${TAINT_FILE()} and its backup missing or unreadable): every path is treated as written by a restricted session until the owner rebuilds it`);
    return (cache = { entries: [], lost: true, loadedFrom: null });
  }
  return (cache = { entries: [], lost: false, loadedFrom: null });
}

function save(entries: TaintEntry[]): void {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ v: 1, entries }, null, 1);
  for (const f of [TAINT_FILE(), BAK()]) {
    fs.writeFileSync(`${f}.tmp`, body, { mode: 0o600 }); // host-only: sandbox/
    fs.renameSync(`${f}.tmp`, f); // host-only: sandbox/
  }
  if (!fs.existsSync(MARK())) fs.writeFileSync(MARK(), new Date().toISOString(), { mode: 0o600 }); // host-only: sandbox/
}

/** The real path; of one that does not exist yet, through the real path of what does (a link above it counts). */
const real = (p: string): string => {
  let cur = path.resolve(p);
  for (const rest: string[] = []; ; rest.unshift(path.basename(cur)), cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest); } catch { if (path.dirname(cur) === cur) return path.resolve(p); }
  }
};
const within = (p: string, d: string) => p === d || p.startsWith(d.endsWith(path.sep) ? d : d + path.sep);

type Dir = { dev: number; ino: number; born: bigint };
/** The directory at `p` as the registry compares it; `born` 0: this filesystem (or platform) gives no usable birth time. */
function dirAt(p: string): Dir | null {
  try {
    const s = fs.statSync(p, { bigint: true });
    // Linux only: elsewhere a file's owner can set its birth time
    return { dev: Number(s.dev), ino: Number(s.ino), born: process.platform === 'linux' ? s.birthtimeNs : 0n };
  } catch { return null; }
}
/** How much later than an entry's own time a folder must be born to be surely another one (entries without a birth time). */
const BORN_AFTER_MS = 3600_000;

/**
 * Is `d` the folder of entry `e`, whatever its path is now (a rename, a bind mount)? Same device and inode — and not a
 * NEW folder that got the inode of a deleted one: one born later than the recorded folder was. Every doubt is a
 * match: no birth time here, an earlier one than recorded, or an entry from before birth times were kept, unless `d` was
 * born well after that entry was written (then it cannot be what was recorded).
 */
function sameDir(e: TaintEntry, d: Dir): boolean {
  if (e.dev !== d.dev || e.ino !== d.ino) return false;
  if (d.born <= 0n) return true;
  if (e.btimeNs && /^[1-9]\d*$/.test(e.btimeNs)) return d.born <= BigInt(e.btimeNs);
  const at = Date.parse(e.at);
  return !Number.isFinite(at) || d.born <= BigInt(at + BORN_AFTER_MS) * 1_000_000n;
}

/** Record that restricted session `by` can write `paths` (each is a dir it gets read-write). Idempotent. `extra.objectsRo`:
 *  a private repo's read-only owner objects dir (lib/restricted-repo.ts), so it stays known after the session is gone;
 *  `extra.plain`: the one of `paths` that is a plain folder now — kept only with its first record. */
export function record(paths: string[], by: string, reason: string, extra?: { objectsRo?: string; plain?: string }): void {
  const st = load();
  if (st.lost) return; // fail-closed mode already taints everything; the owner rebuilds the registry
  let changed = false;
  for (const p of paths) {
    if (!p) continue;
    const r = real(p);
    const d = dirAt(r);
    if (!d) continue;
    const known = st.entries.find((e) => e.path === r && sameDir(e, d));
    if (known) {
      if (by && known.by !== by && !known.also?.includes(by)) { known.also = [...(known.also || []), by]; changed = true; }
      continue;
    }
    st.entries.push({ path: r, dev: d.dev, ino: d.ino, ...(d.born > 0n ? { btimeNs: String(d.born) } : {}), by, reason, at: new Date().toISOString(), ...(extra?.objectsRo ? { objectsRo: extra.objectsRo } : {}), ...(extra?.plain && real(extra.plain) === r ? { plain: true as const } : {}) });
    changed = true;
  }
  if (changed) save(st.entries);
}

/** The record of `p` as this very folder: path, inode and — wherever one is known on both sides — the exact birth time.
 *  (Not sameDir: what asks here GRANTS something, so a doubt is not a match.) */
const entryOf = (p: string): TaintEntry | undefined => {
  const r = real(p), d = dirAt(r);
  if (!d) return undefined;
  return load().entries.find((e) => e.path === r && e.dev === d.dev && e.ino === d.ino && (d.born > 0n && e.btimeNs ? e.btimeNs === String(d.born) : sameDir(e, d)));
};
export const isRecorded = (p: string): boolean => !!entryOf(p);

/** Did `by` first start in exactly this folder as a plain one, and was nothing above, in or under it ever another's? */
export function startedPlain(p: string, by: string): boolean {
  const e = entryOf(p);
  if (!e?.plain || e.by !== by) return false;
  const near = [...entriesFor(p), ...load().entries.filter((x) => within(x.path, e.path))];
  return near.every((x) => x.by === by && !x.also?.length);
}

/** Every sidecar work root: all of it is writable by every restricted session in the pod. */
const staticRoots = (): string[] => (cfg.sandbox?.mode === 'sidecar' ? (cfg.sandbox.workRoots || []).map((r) => real(r)) : []);

/**
 * Was `p` (or a folder containing it) ever writable by a restricted session? By realpath, and by device+inode of every
 * ancestor (a moved or bind-mounted tree) — and by the path as written: what a path in a session's folder leads to is that
 * session's to change between a look and a use. A folder that merely CONTAINS a tainted one is not itself tainted.
 */
export function isTainted(p: string, o: { recordedOnly?: boolean } = {}): boolean {
  const st = load();
  if (st.lost) return true;
  let cur = real(p);
  // the path may not exist yet (a target about to be created): judge by its nearest existing ancestor
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
  if (!o.recordedOnly && staticRoots().some((r) => within(cur, r))) return true;
  if (!st.entries.length) return false;
  if (inRecorded(p)) return true;
  const byPath = new Set(st.entries.map((e) => e.path));
  for (let a = cur; ; a = path.dirname(a)) {
    if (byPath.has(a)) return true;
    const d = dirAt(a);
    if (d && st.entries.some((e) => sameDir(e, d))) return true;
    if (path.dirname(a) === a) return false;
  }
}

/**
 * May the host run git in `p`? (`recordedOnly`: judge by what restricted sessions were recorded writing, not by a
 * sidecar work root's mere membership — the Full-session launch rule; host git keeps the stricter answer.) Not if `p` is tainted, nor if the repo it belongs to keeps its git data (its git dir or
 * the common dir of a linked worktree) in a tainted place — host git reads that config and those hooks even when the
 * work tree itself is clean (a restricted worktree's common dir is the owner's `.git`).
 */
export function isTreeTainted(p: string, o: { recordedOnly?: boolean } = {}): boolean {
  if (isTainted(p, o)) return true;
  const r = locateRepo(p);
  return !!r && (isTainted(r.gitDir, o) || isTainted(r.commonDir, o));
}

/** The entries whose tree contains `p` (by realpath, or by device+inode of an ancestor), deepest first. */
export function entriesFor(p: string): TaintEntry[] {
  const st = load();
  let cur = real(p);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
  const out: TaintEntry[] = [];
  for (let a = cur; ; a = path.dirname(a)) {
    const d = dirAt(a);
    for (const e of st.entries) if (e.path === a || (d && sameDir(e, d))) out.push(e);
    if (path.dirname(a) === a) return out;
  }
}

/** Every folder on the way to `p` as written, outermost first, `p` last. */
function wayTo(p: string): string[] {
  const way: string[] = [];
  for (let a = path.resolve(p); ; a = path.dirname(a)) { way.unshift(a); if (path.dirname(a) === a) return way; }
}

/** The entries a path is in as WRITTEN: the first folder on the way to it that is in a recorded one (also under another name: a
 *  linked reposDir), whatever the rest of the path leads to. */
function namedIn(p: string): TaintEntry[] {
  const st = load();
  if (!st.entries.length) return [];
  for (const a of wayTo(p)) {
    const r = real(a), hit = st.entries.filter((e) => within(a, e.path) || within(r, e.path));
    if (hit.length) return hit;
  }
  return [];
}

/** Does the path `p`, as written, name a place in a recorded folder? */
export const inRecorded = (p: string): boolean => namedIn(p).length > 0;

/** Does a path in a recorded folder lead out of it (a link its session put there)? */
export function leadsOut(p: string): boolean {
  const given = namedIn(p);
  return given.length > 0 && !entriesFor(p).some((e) => given.includes(e));
}

/** Is a recorded folder in `p`, at its recorded path? (isTainted asks the other way round: is `p` in one.) */
export const holdsWritten = (p: string): boolean => { const r = real(p); return load().entries.some((e) => within(e.path, r) && fs.existsSync(e.path)); };

/** Did session `id` get exactly this folder, or one above it, read-write? */
export const wrote = (p: string, id: string): boolean => entriesFor(p).some((e) => e.by === id || !!e.also?.includes(id));

/** Was `id` given a folder at this very path, or above it? By the path as written, not by what it leads to now. */
export function givenAt(p: string, id: string): boolean {
  const mine = load().entries.filter((e) => e.by === id || !!e.also?.includes(id));
  return mine.length > 0 && wayTo(p).some((a) => { const r = real(a); return mine.some((e) => within(a, e.path) || within(r, e.path)); });
}

/** The recorded folder `p` is in, where it is NOW (a moved one too) — the one its session had as a whole, so nothing in it
 *  can swap it — deepest first. */
export function rootOf(p: string): string | null {
  const st = load();
  let cur = real(p);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
  for (let a = cur; ; a = path.dirname(a)) {
    const d = dirAt(a);
    if (st.entries.some((e) => e.path === a || (d && sameDir(e, d)))) return a;
    if (path.dirname(a) === a) return null;
  }
}

/** Which restricted sessions ever wrote `p` (by recorded tree; a sidecar work root alone names nobody). */
export const ownersOf = (p: string): Set<string> => new Set(entriesFor(p).map((e) => e.by).filter(Boolean));

/** Every restricted session that was ever given `p` read-write (ownersOf names only the first one per folder). */
export const writersOf = (p: string): Set<string> => new Set(entriesFor(p).flatMap((e) => [e.by, ...(e.also || [])]).filter(Boolean));

/** For the API: the registry as it stands, and whether it is in fail-closed mode. */
export function snapshot(): { entries: TaintEntry[]; lost: boolean; file: string } {
  const st = load();
  return { entries: [...st.entries], lost: st.lost, file: TAINT_FILE() };
}

/** The owner rebuilds a lost registry from what is known (session records, archived ones too): leaves fail-closed mode. */
export function rebuild(entries: Array<{ path: string; by: string; reason: string; objectsRo?: string }>): void {
  cache = { entries: [], lost: false, loadedFrom: null };
  save([]);
  record([], '', '');
  for (const e of entries) record([e.path], e.by, e.reason, e.objectsRo ? { objectsRo: e.objectsRo } : undefined);
}

/** Tests only: forget the in-memory copy so the next call reads the files again (a host restart). */
export function _reload(): void { cache = null; }
