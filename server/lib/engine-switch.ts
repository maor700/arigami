// The pure half of switching a session to another engine (IO: server/engine-switch.ts).
// The new engine gets the same material a compacted model-ladder replay gets: a summary and the last turns (lib/ladder-replay.ts).
import { DEFAULT_TAIL_TURNS, TOOL_RESULT_MAX_CHARS, renderEvents, splitTranscript, stripImages, type ChatEventLike } from './ladder-replay.js';

// `claude -p` takes the prompt as one argument and Linux refuses an argument over 128 KB. Hebrew is two bytes a character.
export const SUMMARY_SOURCE_CHARS = 40_000;
export const LAST_TURNS_CHARS = 60_000;

const TOOL_KINDS = new Set(['tool-use', 'tool-result']);

/** Tool output gives way before any message does: shorter results first, then no tool calls at all. */
function renderWithin(events: ChatEventLike[], maxChars: number): string {
  for (const toolResultMax of [TOOL_RESULT_MAX_CHARS, 200]) {
    const r = renderEvents(events, maxChars, { toolResultMax });
    if (!r.omitted) return r.text;
  }
  return renderEvents(events.filter((e) => !TOOL_KINDS.has(e.kind)), maxChars).text;
}

export interface HandoffShape {
  /** The older part, for the summary. Empty = the last turns are the whole conversation. */
  head: ChatEventLike[];
  summarySource: string;
  lastText: string;
  lastTurns: number;
}

/** What an engine has to be told about `events`, or null when nobody said anything in them. */
export function shapeHandoff(events: ChatEventLike[], tailTurns = DEFAULT_TAIL_TURNS): HandoffShape | null {
  if (!events.some((e) => (e.kind === 'user' || e.kind === 'assistant-text') && e.text?.trim())) return null;
  const { head, tail, tailTurns: lastTurns } = splitTranscript(stripImages(events).content, tailTurns);
  return { head, summarySource: renderWithin(head, SUMMARY_SOURCE_CHARS), lastText: renderWithin(tail, LAST_TURNS_CHARS), lastTurns };
}

export interface HandoffText {
  from: string;
  to: string;
  /** The engine ran this session before and gets only what it missed. */
  returns: boolean;
  summary: string | null;
  lastText: string;
}

/** The `[host]` block in front of the new engine's first message. */
export function handoffText(o: HandoffText): string {
  const intro = o.returns
    ? `[host — engine changed] You ran this session before. Then it ran on ${o.from}. Now it is back on you (${o.to}). Below is only the part that you missed.`
    : `[host — engine changed] This session ran on ${o.from} until now. It continues with you (${o.to}), in the same folder and branch. You did not see the conversation, so it is below.`;
  return (
    `${intro} Old images are placeholders. The files on disk are the current state. Do not do again what is already done.\n\n` +
    (o.summary ? `=== SUMMARY OF THE OLDER PART ===\n${o.summary.trim()}\n\n` : '') +
    `=== ${o.summary ? 'THE LAST MESSAGES' : 'THE MESSAGES'} (verbatim) ===\n${o.lastText.trim()}\n=== END ===\n\n`
  );
}

/** The new engine's first turn when the owner wrote nothing meanwhile. */
export const OPENING_REQUEST =
  '[host] Tell the human in one or two sentences, in the language of the conversation, what is open now. ' +
  'Do not introduce yourself. Do not use tools. Do not continue the work until the human writes.';

export interface SwitchEvent extends ChatEventLike {
  kind: 'engine-switch';
  from: string;
  to: string;
  /** The new engine continues its own earlier conversation. */
  returns: boolean;
  /** How many of the last messages went over, and whether a summary of the older part went with them. */
  lastTurns: number;
  summary: boolean;
  /** What the engine that was left ran on, so that a return picks it up again. */
  fromModel: string | null;
  fromEffort: string | null;
  fromTokens: number;
}

/** The chat line of /clear. What came before it is gone for every engine. */
export const CLEARED_LINE = '⟳ conversation cleared — starting fresh';

export function sinceCleared(chat: ChatEventLike[]): ChatEventLike[] {
  return chat.slice(chat.map((e) => e.kind === 'system' && e.text === CLEARED_LINE).lastIndexOf(true) + 1);
}

export const isSwitch = (e: ChatEventLike): e is SwitchEvent => e.kind === 'engine-switch';

/** Messages that arrived while a switch was being prepared, by session id. They run on the new engine. */
export const heldMessages = new Map<string, Array<() => void>>();
