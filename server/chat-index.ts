// An index of what was said in the chats: the messages of the owner and of the agent, never tool output.
//
// The chat files (CHAT_DIR/<id>.jsonl) stay the only source. The index follows them: `files.bytes` says how far each one was
// read, and "read on from there" is the one step behind a new message, a host that was down, and a build from nothing.
// So the index may be deleted at any time, and no failure here may reach a turn: every entry point catches.
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'bun:sqlite';
import { ARIGAMI_DIR } from './lib/instance.js';
import { inPath, pathTo, type Path } from './lib/chat-versions.js';

/** Raise it when the tables, or what is taken from a message, change: an index of another version is built again. */
const VERSION = 2;
/** Work runs on the host's own thread, so it is cut into slices with a pause between them. */
const SLICE_MS = 8;
const PAUSE_MS = 4;
const SETTLE_MS = 250;
const READ_BYTES = 256 * 1024;
const MERGE_PAGES = 32;
const MAX_FAILURES = 3;
/** A trigram index cannot answer less. */
const MIN_QUERY = 3;
const MAX_QUERY = 200;
/** The chat events the index reads. A `rewind` decides which messages are live (lib/chat-versions.ts): only those are found. */
const KINDS = ['user', 'assistant-text', 'rewind'];
const MAX_GROUPS = 20;
const MAX_HITS = 3;
const PROMPT_CHARS = 200;
/** A row is `file number * 2^32 + seq`: the rows of one chat are one range, and a hit names its chat without a join. */
const FILE = 2 ** 32;

export interface ChatHit { seq: number; eventId: string; by: 'owner' | 'agent'; ts: number; before: string; match: string; after: string }
/** One message of the owner, as a mark beside the chat shows it. */
export interface ChatPrompt { seq: number; ts: number; text: string }
export interface ChatGroup { sessionId: string; count: number; hits: ChatHit[] }
export interface ChatResults {
  groups: ChatGroup[];
  /** chats with a match that are not in `groups` */
  more: number;
  /** some chats are not indexed yet */
  building: boolean;
  /** the index cannot answer now */
  failed?: true;
  /** the query has fewer than MIN_QUERY characters */
  short?: true;
}

/** The text as it is read: no emphasis marks, no invisible direction marks, one space between words. */
export const plain = (text: unknown): string =>
  String(text ?? '').replace(/[*`\0‎‏‪-‮⁦-⁩]/g, '').replace(/^#{1,6}\s+/gm, '').replace(/\s+/g, ' ').trim();

// What the host writes around a text before it goes out as a user message (api.ts, triggers.ts, claude.js). Only a queued
// prompt is the owner's own text under the wrapper.
const QUEUED = /^\[Queued prompt [^\]]*\]\s*/;
const NOT_OWNER = /^\[(Forwarded from|Message from|Task from|Cron:) /;

const whole = (s: string) => s.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '');
export function snippet(text: string, needle: string): Pick<ChatHit, 'before' | 'match' | 'after'> {
  const at = new RegExp(needle.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'iu').exec(text);
  const start = at?.index ?? 0;
  const end = start + (at?.[0].length ?? 0);
  const from = start > 30 ? text.lastIndexOf(' ', start - 18) + 1 || start - 18 : 0;
  const to = end + 120;
  return { before: (from ? '…' : '') + whole(text.slice(from, start)), match: text.slice(start, end), after: whole(text.slice(end, to)) + (to < text.length ? '…' : '') };
}

export interface ChatIndexOptions {
  file: string;
  chatDir: string;
  /** the sessions that exist, in the order to index them */
  sessions: () => string[];
  log?: (msg: string) => void;
}

export function createChatIndex({ file, chatDir, sessions, log = (m) => console.error(`[chat-index] ${m}`) }: ChatIndexOptions) {
  let db: Database | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let building = false;
  let failures = 0;
  let closed = false;
  const pending = new Set<string>();

  function open(): Database {
    const { Database: Db } = require('bun:sqlite') as typeof import('bun:sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const conn = new Db(file, { create: true });
    try {
      fs.chmodSync(file, 0o600);
      conn.run('PRAGMA journal_mode = WAL');
      conn.run('PRAGMA synchronous = NORMAL');
      conn.run('PRAGMA secure_delete = ON');
      const { user_version: v } = conn.query('PRAGMA user_version').get() as { user_version: number };
      if (v !== VERSION) {
        if (v || conn.query('SELECT 1 FROM sqlite_master').get()) throw new Error(`version ${v}, not ${VERSION}`);
        conn.transaction(() => {
          conn.run('CREATE TABLE files (n INTEGER PRIMARY KEY, session TEXT UNIQUE, bytes INTEGER NOT NULL)');
          conn.run('CREATE TABLE rewinds (n INTEGER NOT NULL, seq INTEGER NOT NULL, toSeq INTEGER NOT NULL)');
          conn.run(`CREATE VIRTUAL TABLE said USING fts5(text, owner UNINDEXED, ts UNINDEXED, event UNINDEXED, tokenize = 'trigram')`);
          // Without it the words of a deleted session stay readable in the file until a later merge.
          conn.run(`INSERT INTO said (said, rank) VALUES ('secure-delete', 1)`);
          // Left to itself, FTS5 merges its segments inside an insert, and one insert in a large index then takes 0.3 s.
          // The merges run in slices instead (tidy), and the second value only keeps the number of segments finite.
          conn.run(`INSERT INTO said (said, rank) VALUES ('automerge', 0)`);
          conn.run(`INSERT INTO said (said, rank) VALUES ('crisismerge', 500)`);
          conn.run(`PRAGMA user_version = ${VERSION}`);
        })();
      }
      return conn;
    } catch (e) {
      conn.close();
      throw e;
    }
  }

  const wipe = () => {
    try { db?.close(); } catch {}
    db = null;
    for (const end of ['', '-wal', '-shm']) fs.rmSync(file + end, { force: true });
  };

  /** Opens the index and queues every chat. A file that cannot be opened is deleted, and the chats are read again. */
  function start(): void {
    if (closed) return;
    try {
      try {
        db = open();
      } catch (e) {
        if (fs.existsSync(file)) log(`building again: ${(e as Error).message}`);
        wipe();
        db = open();
      }
      const now = sessions();
      const known = new Set(now);
      for (const f of db.query('SELECT n, session FROM files WHERE session IS NOT NULL').all() as { n: number; session: string }[])
        if (!known.has(f.session)) db.run('UPDATE files SET session = NULL WHERE n = ?', [f.n]);
      building = true;
      for (const id of now) pending.add(id);
      plan(0);
    } catch (e) {
      fail(e as Error);
    }
  }

  function fail(e: Error): void {
    log(`${e.message}${++failures < MAX_FAILURES ? ' (building again)' : ' (chat search is off until the host restarts)'}`);
    try { wipe(); } catch {}
    if (timer) clearTimeout(timer);
    timer = null;
    if (failures < MAX_FAILURES) start();
    else close();
  }

  function plan(ms: number): void {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!db) return;
      try {
        if (slice(db)) plan(PAUSE_MS);
      } catch (e) {
        fail(e as Error);
      }
    }, ms);
    timer.unref?.();
  }

  const tidy = (d: Database) => d.query(`INSERT INTO said (said, rank) VALUES ('merge', ${MERGE_PAGES})`).run();

  /** One slice of work. True when there is more. */
  function slice(d: Database): boolean {
    const until = performance.now() + SLICE_MS;
    const left = () => performance.now() < until;
    const total = () => (d.query('SELECT total_changes() c').get() as { c: number }).c;
    const before = total();
    for (const id of pending) {
      if (!left()) break;
      if (readOn(d, id, left)) pending.delete(id);
    }
    if (pending.size) {
      if (total() > before) tidy(d);
      return true;
    }
    building = false;
    const gone = d.query('SELECT n FROM files WHERE session IS NULL LIMIT 1').get() as { n: number } | null;
    if (!gone) {
      const was = total();
      tidy(d);
      return total() - was > 1; // fts5's own sign that there was something to merge
    }
    // Deleting a row costs as much as adding one, so a long chat also leaves in slices.
    const rows = d.query('SELECT rowid FROM said WHERE rowid BETWEEN ? AND ? LIMIT 400').values(gone.n * FILE, (gone.n + 1) * FILE - 1) as [number][];
    d.transaction(() => {
      let i = 0;
      do { if (i < rows.length) d.query('DELETE FROM said WHERE rowid = ?').run(rows[i][0]); } while (++i < rows.length && left());
      if (i < rows.length || rows.length === 400) return;
      d.run('DELETE FROM rewinds WHERE n = ?', [gone.n]);
      d.run('DELETE FROM files WHERE n = ?', [gone.n]);
    })();
    return true;
  }

  /** Reads one chat file on from where the index stands. True when it is at the end of the file. */
  function readOn(d: Database, id: string, left: () => boolean): boolean {
    let fd: number;
    try {
      fd = fs.openSync(path.join(chatDir, `${id}.jsonl`), 'r');
    } catch {
      return true;
    }
    try {
      const size = fs.fstatSync(fd).size;
      const one = () => d.query('SELECT n, bytes FROM files WHERE session = ?').get(id) as { n: number; bytes: number } | null;
      let at = one();
      if (at && at.bytes > size) { // another, shorter file took its place (a restored backup)
        d.run('UPDATE files SET session = NULL WHERE n = ?', [at.n]);
        at = null;
      }
      if (at?.bytes === size) return true;
      if (!at) {
        d.run('INSERT INTO files (session, bytes) VALUES (?, 0)', [id]);
        at = one()!;
      }
      let buf = Buffer.alloc(0);
      let end = -1;
      for (let want = READ_BYTES; end < 0; want *= 2) {
        const from = buf.length;
        const more = Buffer.alloc(Math.min(want, size - at.bytes) - from);
        const got = fs.readSync(fd, more, 0, more.length, at.bytes + from);
        buf = Buffer.concat([buf, more.subarray(0, got)]);
        end = buf.lastIndexOf(10);
        if (end < 0 && (!got || at.bytes + buf.length >= size)) return true; // a line that is still being written
      }
      let pos = 0;
      const { n, bytes } = at;
      d.transaction(() => {
        while (pos <= end) {
          const stop = buf.indexOf(10, pos);
          take(d, n, buf.subarray(pos, stop));
          pos = stop + 1;
          if (!left()) break;
        }
        d.query('UPDATE files SET bytes = ? WHERE n = ?').run(bytes + pos, n);
      })();
      return bytes + pos >= size;
    } finally {
      fs.closeSync(fd);
    }
  }

  function take(d: Database, n: number, line: Buffer): void {
    // Most of a chat file is tool output, and parsing it would be most of the work.
    if (!KINDS.some((k) => line.includes(`"kind":"${k}"`))) return;
    let e: any;
    try { e = JSON.parse(line.toString('utf8')); } catch { return; }
    const seq = Number(e?.seq);
    if (!(seq > 0)) return;
    if (e.kind === 'rewind' && Number(e.toSeq) >= 0) {
      d.query('INSERT INTO rewinds (n, seq, toSeq) VALUES (?, ?, ?)').run(n, seq, Number(e.toSeq));
      return;
    }
    if (e.kind !== 'user' && e.kind !== 'assistant-text') return; // the needle was inside the event, not its kind
    const raw = String(e.text ?? '').replace(QUEUED, '');
    if (e.kind === 'user' && /^\[host[\] ]/.test(raw)) return; // the host's own notices
    const text = plain(raw);
    if (!text) return;
    d.query('INSERT OR REPLACE INTO said (rowid, text, owner, ts, event) VALUES (?, ?, ?, ?, ?)')
      .run(n * FILE + seq, text, e.kind === 'user' && !NOT_OWNER.test(raw) ? 1 : 0, Number(e.ts) || 0, String(e.id ?? ''));
  }

  /** `visible` decides before anything is counted: a chat the caller may not see leaves no trace in the answer. */
  function search(query: string, visible: (sessionId: string) => boolean): ChatResults {
    const none = { groups: [], more: 0, building };
    const needle = plain(query).slice(0, MAX_QUERY);
    if ([...needle].length < MIN_QUERY) return { ...none, short: true };
    if (!db) return { ...none, failed: true };
    try {
      const names = new Map((db.query('SELECT n, session FROM files WHERE session IS NOT NULL').values() as [number, string][]).filter(([, id]) => visible(id)));
      const rewinds = new Map<number, { seq: number; toSeq: number }[]>();
      for (const [n, seq, toSeq] of db.query('SELECT n, seq, toSeq FROM rewinds ORDER BY n, seq').values() as [number, number, number][]) rewinds.set(n, [...(rewinds.get(n) || []), { seq, toSeq }]);
      const live = new Map<number, Path<unknown>>([...rewinds].map(([n, r]) => [n, pathTo(r, Infinity)]));
      const found = new Map<number, { count: number; last: number[] }>();
      for (const [row] of db.query('SELECT rowid FROM said WHERE said MATCH ? ORDER BY rowid').values(`"${needle.replace(/"/g, '""')}"`) as [number][]) {
        const n = Math.floor(row / FILE);
        if (!names.has(n)) continue;
        const seq = row % FILE;
        if (live.has(n) && !inPath(live.get(n)!, seq)) continue;
        const g = found.get(n);
        if (!g) found.set(n, { count: 1, last: [row] });
        else {
          g.count++;
          g.last.push(row);
          if (g.last.length > MAX_HITS) g.last.shift();
        }
      }
      const one = db.query('SELECT text, owner, ts, event FROM said WHERE rowid = ?');
      const at = db.query('SELECT ts FROM said WHERE rowid = ?');
      const newest = [...found].map(([n, g]) => ({ n, g, ts: (at.get(g.last[g.last.length - 1]) as { ts: number }).ts })).sort((a, b) => b.ts - a.ts);
      const groups = newest.slice(0, MAX_GROUPS).map(({ n, g }) => ({
        sessionId: names.get(n)!,
        count: g.count,
        hits: g.last.reverse().map((row) => {
          const r = one.get(row) as { text: string; owner: number; ts: number; event: string };
          return { seq: row % FILE, eventId: r.event, by: r.owner ? 'owner' as const : 'agent' as const, ts: r.ts, ...snippet(r.text, needle) };
        }),
      }));
      return { groups, more: newest.length - groups.length, building };
    } catch (e) {
      fail(e as Error);
      return { ...none, building, failed: true };
    }
  }

  /** Every live message of the owner in one chat, oldest first. Null: the index cannot answer (yet). */
  function prompts(id: string): ChatPrompt[] | null {
    if (!db) return null;
    try {
      const f = db.query('SELECT n FROM files WHERE session = ?').get(id) as { n: number } | null;
      if (!f || (building && pending.has(id))) return null;
      const path = pathTo(db.query('SELECT seq, toSeq FROM rewinds WHERE n = ? ORDER BY seq').all(f.n) as { seq: number; toSeq: number }[], Infinity);
      return (db.query('SELECT rowid, ts, text FROM said WHERE rowid BETWEEN ? AND ? AND owner = 1 ORDER BY rowid').values(f.n * FILE, (f.n + 1) * FILE - 1) as [number, number, string][])
        .map(([row, ts, text]) => ({ seq: row % FILE, ts, text: text.length > PROMPT_CHARS ? `${whole(text.slice(0, PROMPT_CHARS))}…` : text }))
        .filter((p) => inPath(path, p.seq));
    } catch (e) {
      fail(e as Error);
      return null;
    }
  }

  function changed(id: string): void {
    pending.add(id);
    plan(SETTLE_MS);
  }

  function forget(id: string): void {
    pending.delete(id);
    if (!db) return;
    try {
      db.run('UPDATE files SET session = NULL WHERE session = ?', [id]);
      plan(SETTLE_MS);
    } catch (e) {
      fail(e as Error);
    }
  }

  function close(): void {
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try { db?.close(); } catch {}
    db = null;
  }

  start();
  return { search, prompts, changed, forget, close, idle: () => !timer && !pending.size };
}

export const CHAT_INDEX_FILE = path.join(ARIGAMI_DIR, 'chat-index', 'chats.sqlite');

let live: ReturnType<typeof createChatIndex> | null = null;
export function startChatIndex(o: Pick<ChatIndexOptions, 'chatDir' | 'sessions'>): void {
  live ??= createChatIndex({ file: CHAT_INDEX_FILE, ...o });
}
export const chatChanged = (id: string, kind: string): void => { if (KINDS.includes(kind)) live?.changed(id); };
export const forgetChatIndex = (id: string): void => live?.forget(id);
export const chatPrompts = (id: string): ChatPrompt[] | null => live?.prompts(id) ?? null;
export const searchChats = (query: string, visible: (sessionId: string) => boolean): ChatResults =>
  live?.search(query, visible) ?? { groups: [], more: 0, building: false, failed: true };
