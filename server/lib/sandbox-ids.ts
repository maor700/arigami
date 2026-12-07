// SPDX-License-Identifier: Apache-2.0
// A uid (and a group of the same number) per restricted session in the sandbox sidecar (docs/SANDBOX.md § A user per
// session in the sidecar). The host is the one that decides: it gives a session its id the first time the session
// starts there, keeps it for the session's life, and frees it only when the session is gone AND nothing it wrote is
// left on disk. A folder that stays (kept for a reason) keeps its id retired, so a later session can never become the
// owner of an earlier one's files by getting its number.
//
// The first `servers` ids of the range are server ids: id `base + i` serves on port `serverLo + i`, the one port the
// pod's packet filter lets that uid reach (one static rule per server id, set up by the chart's init step).
//
// One host-only file, `<dir>/ids.json` (0600), written whole (tmp + rename). The host is one process; every call is
// synchronous, so two callers never interleave.
import fs from 'node:fs';
import path from 'node:path';

export interface IdsFile {
  v: 1;
  /** session id → its uid/gid */
  ids: Record<string, number>;
  /** uid/gid → what is still on disk of the session that had it (it is free again once none of it exists) */
  retired: Record<string, { sid: string; paths: string[] }>;
}

const SID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export class SessionIds {
  constructor(
    private readonly dir: string,
    private readonly range: [number, number],
    /** how many ids, from `base`, are server ids (one port each) */
    private readonly servers: number,
    private readonly exists: (p: string) => boolean = (p) => fs.existsSync(p),
  ) {}

  private get file(): string { return path.join(this.dir, 'ids.json'); }

  private read(): IdsFile {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); // host-only: sandbox/ids.json, never mounted into a sandbox
      if (j && j.v === 1 && j.ids && typeof j.ids === 'object' && j.retired && typeof j.retired === 'object') return j;
    } catch { /* none yet */ }
    return { v: 1, ids: {}, retired: {} };
  }

  private write(f: IdsFile): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 }); // host-only: sandbox dir
    fs.renameSync(tmp, this.file); // host-only: sandbox dir
  }

  private inRange(n: number): boolean { return Number.isInteger(n) && n >= this.range[0] && n <= this.range[1]; }

  /** The session's id, or null if it has none yet. */
  get(sid: string): number | null {
    const n = this.read().ids[sid];
    return typeof n === 'number' && this.inRange(n) ? n : null;
  }

  /**
   * The session's id, giving it one the first time: the lowest free one, server ids first (a session that asks for a
   * port later gets the one its id maps to, so set sandbox.serverPorts as wide as the range to let every one serve).
   * `server` is kept for callers; it changes nothing. Null when every id is taken.
   */
  assign(sid: string, server = false, want?: number | null, avoid: Set<number> = new Set()): number | null {
    if (!SID_RE.test(sid)) return null;
    const f = this.read();
    const have = f.ids[sid];
    if (typeof have === 'number' && this.inRange(have)) return have;
    // retired ids whose leftovers are gone are free again
    for (const [k, r] of Object.entries(f.retired)) if (!r.paths.some((p) => this.exists(p))) delete f.retired[k];
    const taken = new Set<number>([...Object.values(f.ids), ...Object.keys(f.retired).map(Number)]);
    // the id its port was chosen for (a port given before the session had an id), when that one is still free
    if (typeof want === 'number' && this.inRange(want) && !taken.has(want)) {
      f.ids[sid] = want;
      this.write(f);
      return want;
    }
    for (const a of avoid) if (a !== want) taken.add(a); // reserved by a port another session already holds
    const [lo, hi] = this.range;
    const split = Math.min(lo + this.servers, hi + 1);
    // server ids first for everyone: a session that asks for a port later can only get the one its id maps to
    const order: [number, number][] = [[lo, split - 1], [split, hi]];
    void server;
    for (const [a, b] of order) for (let n = a; n <= b; n++) if (!taken.has(n)) {
      f.ids[sid] = n;
      this.write(f);
      return n;
    }
    return null;
  }

  /** Is `n` held by a session, or retired? */
  isTaken(n: number): boolean {
    const f = this.read();
    return Object.values(f.ids).includes(n) || (String(n) in f.retired && f.retired[String(n)].paths.some((p) => this.exists(p)));
  }

  /** The server id that serves on `port` (null: not a server port of this range). */
  idForPort(port: number, serverLo: number): number | null {
    const i = port - serverLo;
    return Number.isInteger(i) && i >= 0 && i < this.servers && this.range[0] + i <= this.range[1] ? this.range[0] + i : null;
  }

  /** The one port a server id serves on, or null (no id yet, or not a server id). */
  serverPort(sid: string, serverLo: number): number | null {
    const n = this.get(sid);
    if (n === null) return null;
    const i = n - this.range[0];
    return i < this.servers ? serverLo + i : null;
  }

  /**
   * The session is gone. Its id is free at once if none of `leftovers` (what it wrote) is still on disk, otherwise it
   * is retired until they are gone.
   */
  release(sid: string, leftovers: string[]): void {
    const f = this.read();
    const n = f.ids[sid];
    if (typeof n !== 'number') return;
    delete f.ids[sid];
    const left = leftovers.filter((p) => this.exists(p));
    if (left.length) f.retired[String(n)] = { sid, paths: left };
    this.write(f);
  }

  /** Every session that holds an id, and the retired ids — for the sandbox status and tests. */
  snapshot(): IdsFile { return this.read(); }
}
