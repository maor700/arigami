// The chat log only grows. An edited message, or a return to an earlier version of it, adds a `rewind` event: what is said
// next follows the event `toSeq`, not the one before it in the file. So the log is a tree, and the live chat is the path from
// its root to the newest event. Pure: server/claude.js reads the log with it.

/** `of` is the first version's message, and `version` the number of the version that goes on from here. */
export interface Rewind {
  seq: number;
  toSeq: number;
  of: number;
  version: number;
  /** The first user message after it. Read from the log, not stored. */
  said?: number;
}

/** Inclusive. */
export type Range = [from: number, to: number];

export interface Path<R = Rewind> {
  ranges: Range[];
  /** The rewinds the path goes through, oldest first. */
  rewinds: R[];
}

/** The path from the start of the log to the event `seq` (Infinity = the newest one). `rewinds` in log order. */
export function pathTo<R extends Pick<Rewind, 'seq' | 'toSeq'>>(rewinds: R[], seq: number): Path<R> {
  const path: Path<R> = { ranges: [], rewinds: [] };
  let at = seq;
  for (let i = rewinds.length - 1; at > 0; i--) {
    while (i >= 0 && rewinds[i].seq > at) i--;
    const r = rewinds[i];
    const from = r ? r.seq + 1 : 1;
    if (from <= at) path.ranges.unshift([from, at]);
    if (!r) break;
    path.rewinds.unshift(r);
    at = r.toSeq;
  }
  return path;
}

export const inPath = (path: Path<unknown>, seq: number): boolean => path.ranges.some(([from, to]) => seq >= from && seq <= to);

/** Is everything that was live when `seq` was the newest event still live? A summary or a kept conversation that covers it is then still true. */
export function stillLive(rewinds: Rewind[], live: Path, seq: number): boolean {
  const end = pathTo(rewinds, seq).ranges.at(-1)?.[1];
  return end === undefined || inPath(live, end);
}

/** The last event before `seq` on its own path. 0 = nothing comes before it. */
export function before(rewinds: Rewind[], seq: number): number {
  const { ranges } = pathTo(rewinds, seq);
  const [from, to] = ranges.at(-1)!;
  return from < to ? to - 1 : ranges.at(-2)?.[1] ?? 0;
}

const isEdit = (rewinds: Rewind[], r: Rewind): boolean => rewinds.find((x) => x.of === r.of && x.version === r.version) === r && r.version > 1;

export interface Version {
  of: number;
  version: number;
  count: number;
}

/** Which version of an edited message the user message `seq` is, or null when it was never edited. */
export function versionOf(rewinds: Rewind[], seq: number): Version | null {
  const r = rewinds.find((x) => x.said === seq && isEdit(rewinds, x));
  const of = r ? r.of : seq;
  const count = Math.max(0, ...rewinds.filter((x) => x.of === of).map((x) => x.version));
  return count > 1 ? { of, version: of === seq ? 1 : r!.version, count } : null;
}

/** Where version `version` of the message `of` was left, as the rewind that left it. Null = it is the live one, or it does not exist. */
export function leftAt(rewinds: Rewind[], of: number, version: number, head: number): Rewind | null {
  const edit = rewinds.find((r) => r.of === of && r.version === version && isEdit(rewinds, r));
  if (version !== 1 && !edit) return null;
  const within = (seq: number): boolean => {
    const path = pathTo(rewinds, seq);
    return edit ? path.rewinds.includes(edit) : inPath(path, of);
  };
  if (within(head)) return null;
  return rewinds.filter((r) => within(r.seq - 1)).at(-1) ?? null;
}

// What the host and other sessions write into a chat as a user message (api.ts, triggers.ts, claude.js playWrapper).
const NOT_OWNER = /^\[(host\b|Forwarded from |Message from |Task from |Cron:)/;
const QUEUED = /^\[Queued prompt [^\]]*\]\s*/;
const QUEUE_NOTE = /\n\n(?:\(\d+ more queued prompts? (?:is|are) waiting after this one\.\)|If the conversation state makes starting this unwise right now)[\s\S]*$/;

/** The owner's own words, without what the queue put around them. Null = the owner did not write this message. */
export function ownWords(text: string): string | null {
  if (NOT_OWNER.test(text)) return null;
  return QUEUED.test(text) ? text.replace(QUEUED, '').replace(QUEUE_NOTE, '') : text;
}
