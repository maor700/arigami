// What the engine's conversation does not hold, in front of the next message: after an edit, a return to another version of a
// message, or a fork. Pure (IO: server/claude.js tellMissed).
import { fallbackDigest, renderEvents, stripImages, TOOL_RESULT_MAX_CHARS, type ChatEventLike } from './ladder-replay.js';

const TOOL_KINDS = new Set(['tool-use', 'tool-result']);
const FILES_MOVED = 'The files in the working folder may be newer than this conversation. Read a file again before you change it.';

/** Attachments stay on disk, so the engine gets their paths. */
function withPaths(events: ChatEventLike[]): ChatEventLike[] {
  return events.map((e) => {
    const files = e.kind === 'user' ? (e.attachments || []) as { name?: string; path?: string }[] : [];
    if (!files.some((a) => a.path)) return e;
    return { ...e, attachments: files.filter((a) => !a.path), text: [e.text || '', ...files.filter((a) => a.path).map((a) => `[attached: ${a.name} → ${a.path}]`)].join('\n').trim() };
  });
}

/** Tool output gives way first, then the tool calls, then the oldest messages of the agent. */
function render(events: ChatEventLike[], maxChars: number): string {
  for (const toolResultMax of [TOOL_RESULT_MAX_CHARS, 200]) {
    const r = renderEvents(events, maxChars, { toolResultMax });
    if (!r.omitted) return r.text;
  }
  const said = events.filter((e) => !TOOL_KINDS.has(e.kind));
  const all = renderEvents(said, maxChars);
  if (!all.omitted) return all.text;
  const asked = fallbackDigest(said, Math.floor(maxChars / 4));
  return `${asked}\n\n${renderEvents(said, maxChars - asked.length).text}`;
}

export function historyText(events: ChatEventLike[], o: { maxChars: number; whole: boolean; filesMoved?: boolean }): string {
  const spoke = events.some((e) => (e.kind === 'user' || e.kind === 'assistant-text') && (e.text?.trim() || e.attachments?.length));
  if (!spoke) return o.filesMoved ? `[host] ${FILES_MOVED}\n\n` : '';
  const intro = o.whole
    ? 'You take part in this conversation, but your own memory of it is gone. Here it is, from the chat log. Do not do again what is already done.'
    : 'The conversation went on with the part below, which was said to you here and has no answer yet. Take it as part of this conversation, right before the message that follows.';
  return (
    `[host — conversation so far] ${intro}${o.filesMoved ? ` ${FILES_MOVED}` : ''}\n\n` +
    `=== THE CONVERSATION (verbatim, long tool output is cut) ===\n${render(stripImages(withPaths(events)).content, o.maxChars)}\n=== END ===\n\n`
  );
}
