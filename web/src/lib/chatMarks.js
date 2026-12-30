// The owner's messages of a chat as marks to jump to (components/ChatMarks.jsx), and marked text as a quote in the draft.

// What the host and other sessions write as a user message: the same rule as server/lib/chat-versions.ts ownWords.
const NOT_OWNER = /^\[(host\b|Forwarded from |Message from |Task from |Cron:)/;
const QUEUED = /^\[Queued prompt [^\]]*\]\s*/;

/** The words of the owner in this chat event. Null: not a message of the owner. */
export function promptText(e) {
  if (e?.kind !== 'user' || !(e.seq > 0)) return null;
  const raw = e.label || e.text || '';
  if (typeof raw !== 'string' || NOT_OWNER.test(raw)) return null;
  const text = raw.replace(QUEUED, '').replace(/\s+/g, ' ').trim();
  return text || (e.attachments || []).map((a) => a.name).filter(Boolean).join(', ') || null;
}

/** Every message of the owner, oldest first. `older` comes from the host and covers what the page has not loaded. */
export function promptItems(older, events) {
  const first = events.find((e) => e.seq > 0)?.seq ?? Infinity;
  const here = events.flatMap((e) => { const text = promptText(e); return text ? [{ seq: e.seq, ts: e.ts, text }] : []; });
  return [...(older || []).filter((p) => p.seq < first), ...here];
}

/** How many marks fit, each at least `gap` pixels from the next. More messages than that share marks. */
export const markCount = (items, height, gap = 7) => Math.max(1, Math.min(items, Math.floor(height / gap)));
export const markOf = (index, items, marks) => Math.floor((index * marks) / items);
/** The message at `ratio` (0..1) of the strip's height. */
export const itemAt = (ratio, items) => Math.min(items - 1, Math.max(0, Math.floor(ratio * items)));

/** Marked text as it is quoted: no invisible direction marks, no empty lines around it. */
export const quotable = (text) => String(text || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

/** Put a quote into the draft after the line that the caret is on. The caret goes under it, ready for an answer. */
export function insertQuote(draft, caret, text) {
  const quote = quotable(text);
  if (!quote) return { text: draft, caret };
  const eol = draft.indexOf('\n', caret);
  const at = eol < 0 ? draft.length : eol;
  const before = draft.slice(0, at).trimEnd();
  const head = `${before ? `${before}\n\n` : ''}${quote.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')}\n\n`;
  const after = draft.slice(at).trimStart();
  return { text: head + (after ? `\n${after}` : ''), caret: head.length };
}
