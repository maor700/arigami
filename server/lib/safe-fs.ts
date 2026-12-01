// Host writes into a restricted session's per-session dir without following a symlink the session planted.
// A session shares the uid that owns these dirs, so it can drop a
// symlink at a file the host is about to write (overwriting a host file, or creating one at an attacker path),
// or swap a parent dir. O_NOFOLLOW only guards the FINAL component, so these also verify the whole chain from a
// trusted host-only base: any component that is a symlink (or a non-dir in a dir's place) is removed and recreated by
// the host. What this does NOT close on its own is a DIFFERENT session swapping this session's dir concurrently in a
// shared sandbox — that needs a sandbox per session. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';

const O = fs.constants;

/**
 * Ensure `base`/<parts…> is a real directory chain the host owns: every component is a real dir, never a symlink.
 * `base` must be trusted (a host-only root). A symlink or non-dir planted in place of any component is removed first.
 * Returns the final dir.
 */
export function ensureDirChain(base: string, parts: string[], mode = 0o700): string {
  fs.mkdirSync(base, { recursive: true, mode }); // the trusted host-only base (and its parents) — safe to create recursively
  let dir = base;
  for (const part of parts) {
    dir = path.join(dir, part);
    let st: fs.Stats | undefined;
    try { st = fs.lstatSync(dir); } catch { st = undefined; }
    if (st) {
      if (st.isSymbolicLink()) { fs.unlinkSync(dir); st = undefined; }
      else if (!st.isDirectory()) { fs.rmSync(dir, { force: true }); st = undefined; }
    }
    if (!st) fs.mkdirSync(dir, { mode });
  }
  return dir;
}

/**
 * Remove `base`/<parts…> (a file or a whole tree) only THERE: every component above the last must be a real directory —
 * a symlink in its place ends it (nothing is removed through it). A link AS the last component is removed itself, never
 * its target. `base` must be host-only. Like ensureDirChain, this does not stop a concurrent swap by a live session.
 */
export function safeRemove(base: string, parts: string[]): boolean {
  let dir = base;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    try { if (!fs.lstatSync(dir).isDirectory()) return false; } catch { return false; }
  }
  const last = path.join(dir, parts[parts.length - 1]);
  try {
    if (fs.lstatSync(last).isDirectory()) fs.rmSync(last, { recursive: true, force: true });
    else fs.unlinkSync(last);
    return true;
  } catch { return false; }
}

/**
 * Write `dir`/`name` as a fresh host-owned regular file, never through a symlink: any symlink/non-file in place is
 * removed, then the file is created with O_EXCL|O_NOFOLLOW. `dir` must already be an ensured real dir.
 */
export function safeWriteFile(dir: string, name: string, data: string | Buffer, mode = 0o600): void {
  const p = path.join(dir, name);
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) fs.unlinkSync(p);
    else fs.rmSync(p, { recursive: true, force: true });
  } catch { /* nothing there */ }
  const fd = fs.openSync(p, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW, mode);
  try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
}

/**
 * Create `dir`/`name` only if no regular file is there; never follow or create THROUGH a symlink (closes the
 * dangling-link create of b5). A planted symlink is removed first. Returns false if a regular file already exists.
 */
export function safeCreateFile(dir: string, name: string, data: string | Buffer, mode = 0o600): boolean {
  const p = path.join(dir, name);
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) fs.unlinkSync(p);
    else return false; // a real file (or dir) is already there — leave it
  } catch { /* nothing there */ }
  try {
    const fd = fs.openSync(p, O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_NOFOLLOW, mode);
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; // raced — a file appeared; do not write through it
    throw e;
  }
}

/**
 * Open a file the host READS from a session-writable place (a rollout, a bundle, a copy the session could touch):
 * never through a final symlink (O_NOFOLLOW), never blocking on a fifo/device the session planted (O_NONBLOCK — a fifo
 * opened for reading without a writer used to freeze the whole host), only a regular file, at most `maxBytes`.
 * Returns the fd and size; the caller closes it. Throws on any violation.
 */
export function safeOpenRead(p: string, maxBytes = Number.MAX_SAFE_INTEGER): { fd: number; size: number } {
  const fd = fs.openSync(p, O.O_RDONLY | O.O_NOFOLLOW | O.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error(`not a regular file: ${p}`), { code: 'ENOTREG' });
    if (st.size > maxBytes) throw Object.assign(new Error(`too large (${st.size} > ${maxBytes} bytes): ${p}`), { code: 'ETOOBIG' });
    return { fd, size: st.size };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

/** Read a whole file from a session-writable place with safeOpenRead's guarantees (and never more than `maxBytes`). */
export function safeReadFile(p: string, maxBytes: number): Buffer {
  const { fd, size } = safeOpenRead(p, maxBytes);
  try {
    const buf = Buffer.alloc(Math.min(size, maxBytes) + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null);
      if (r <= 0) break;
      n += r;
      if (n > maxBytes) throw Object.assign(new Error(`grew past ${maxBytes} bytes while reading: ${p}`), { code: 'ETOOBIG' });
      if (n === buf.length) break;
    }
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * safeReadFile for a path whose PARENT a session can rearrange too: the file behind the open descriptor (the kernel's own
 * record on Linux; elsewhere the path's realpath right after the open) must satisfy `inside`, and have a single link (a
 * hard link would bring in a file from elsewhere).
 */
export function safeReadInside(p: string, maxBytes: number, inside: (realPath: string) => boolean): Buffer {
  return withOwnFile(p, maxBytes, inside, (fd, size) => readRange(fd, 0, size));
}

/** The last `maxBytes` of a regular file, never blocking; with `inside`, under safeReadInside's rule. */
export function safeReadTail(p: string, maxBytes: number, inside?: (realPath: string) => boolean): { data: Buffer; truncated: boolean } {
  const tail = (fd: number, size: number) => { const start = Math.max(0, size - maxBytes); return { data: readRange(fd, start, size - start), truncated: start > 0 }; };
  if (inside) return withOwnFile(p, Number.MAX_SAFE_INTEGER, inside, tail);
  const { fd, size } = safeOpenRead(p);
  try { return tail(fd, size); } finally { fs.closeSync(fd); }
}

function withOwnFile<T>(p: string, maxBytes: number, inside: (realPath: string) => boolean, use: (fd: number, size: number) => T): T {
  const { fd, size } = safeOpenRead(p, maxBytes);
  try {
    let at: string;
    try { at = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { at = fs.realpathSync(p); }
    if (fs.fstatSync(fd).nlink !== 1 || !inside(at)) throw Object.assign(new Error(`not the session's own file: ${p}`), { code: 'ENOTOWN' });
    return use(fd, size);
  } finally { fs.closeSync(fd); }
}

function readRange(fd: number, from: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let n = 0;
  while (n < length) { const r = fs.readSync(fd, buf, n, length - n, from + n); if (!r) break; n += r; }
  return buf.subarray(0, n);
}

/**
 * Copy a file from a session-writable place into a new host-owned one, in pieces and without blocking the host: the source
 * under safeOpenRead's rules, never more than `maxBytes` (also if it grows meanwhile), the target created, never replaced.
 */
export async function safeCopyFile(src: string, dest: string, maxBytes: number): Promise<number> {
  const { fd } = safeOpenRead(src, maxBytes);
  let out: fs.promises.FileHandle | null = null;
  try {
    out = await fs.promises.open(dest, 'wx', 0o600);
    const buf = Buffer.alloc(1 << 20);
    for (let n = 0; ;) {
      const got = await new Promise<number>((done, no) => fs.read(fd, buf, 0, buf.length, n, (e, r) => (e ? no(e) : done(r))));
      if (!got) { await out.close(); out = null; return n; }
      if ((n += got) > maxBytes) throw Object.assign(new Error(`too large (over ${maxBytes} bytes): ${src}`), { code: 'ETOOBIG' });
      await out.write(buf, 0, got);
    }
  } catch (e) {
    if (out) { await out.close().catch(() => {}); fs.rmSync(dest, { force: true }); } // half a copy is no copy
    throw e;
  } finally { fs.closeSync(fd); }
}
