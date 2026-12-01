// Nothing goes to a person without the owner seeing the exact text first.
//
// A tool that sends to a PERSON — a WhatsApp message, a Slack message, an
// email, a comment — never performs the send when an agent calls it. It files
// the request; the host shows the owner a card with the recipient and the exact
// text; only on the owner's "Send" does the HOST perform it, with exactly the
// arguments the card showed. The agent is told what happened afterwards.
//
// Before this, WhatsApp's send_message and an extension's slack_send_message
// went straight out from an agent's call, with no one shown anything.
//
// Which tools count: an extension names them in its manifest (`outbound`), and
// anything whose name reads as sending is caught regardless — an extension
// that forgets to declare a sender must not thereby get a free pass.
//
// What this is not: a sandbox. An agent with a shell can still call a provider
// API itself. This closes the TOOL path, which is how agents actually send.

/** send_message, slack_send_message, post_reply, save_comment, notion-create-comment, create_pull_request_review, GMAIL_FORWARD_MESSAGE, … */
export const OUTBOUND_RE = /(^|[_-])(sends?|post|reply|comment|review|publish|tweet|email|dm|notify|forward|share|invite)([_-]|$)/i;

export function isOutbound(tool: string, declared: string[] = []): boolean {
  return declared.includes(tool) || OUTBOUND_RE.test(tool);
}

/** The rule mcp/ext-mcp.js applies to an extension's tools. */
export const isExtOutbound = (tool: string, declared: unknown): boolean =>
  (Array.isArray(declared) && declared.map(String).includes(tool)) || /(^|_)(send|post|reply|comment|publish|tweet|email|dm|notify)(_|$)/i.test(tool);

export interface OutboundExec {
  /** How the host performs the send once approved. */
  via: 'whatsapp' | 'ext' | 'composio' | 'mcp' | 'call' | 'sms'; // call/sms: stage 4a, server/voice-outbound.ts
  ext?: string;
  /** mcp: the host-held grant (lib/mcp-grants.ts) it runs through. */
  server?: string;
  /** composio: the connected account it runs under, and that account's user id. */
  account?: string;
  user?: string;
  tool: string;
  args: Record<string, unknown>;
}

const pickKey = (a: Record<string, unknown>, keys: string[]): string | undefined => keys.find((k) => a[k] != null && String(a[k]).trim());
const shown = (v: unknown): string => (typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Recipient and text as a person reads them, whatever the tool calls its fields. */
export function describe(x: OutboundExec): { channel: string; to: string | null; text: string | null; rest: Record<string, unknown> } {
  if (x.via === 'call' || x.via === 'sms') {
    const a = x.args as Record<string, string>;
    const to = a.name ? `${a.name} (${a.to})` : a.to || null;
    return { channel: x.via === 'call' ? 'phone call' : 'SMS', to, text: (x.via === 'call' ? a.goal : a.text) || null, rest: {} };
  }
  const channel = x.via === 'whatsapp' ? 'WhatsApp' : x.via === 'composio' ? `Composio · ${x.tool}` : x.via === 'mcp' ? `${x.server} · ${x.tool}` : `${x.ext} · ${x.tool}`;
  const toKeys = ['recipient', 'recipient_email', 'to', 'target', 'channel', 'chat_jid', 'user', 'email', 'phone', 'attendees', 'issueId', 'issue_id', 'pullNumber', 'issue_number'];
  const textKeys = ['message', 'text', 'markdown_text', 'body', 'content', 'comment'];
  const toKey = pickKey(x.args, toKeys);
  const textKey = pickKey(x.args, textKeys);
  const to = toKey ? shown(x.args[toKey]) : null;
  const text = textKey ? shown(x.args[textKey]) : null;
  // Everything else is shown too — a second recipient or text field must not go out unseen.
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(x.args)) if (k !== toKey && k !== textKey) rest[k] = v;
  return { channel, to, text, rest };
}

/** The card's text: the exact message, nothing paraphrased. */
export function cardPrompt(x: OutboundExec, why?: string): string {
  if (x.via === 'call' || x.via === 'sms') {
    const vo = require('../voice-outbound.js') as typeof import('../voice-outbound.js');
    return x.via === 'call' ? vo.callCardText(x.args as unknown as import('../voice-outbound.js').CallArgs, why) : vo.smsCardText(x.args as unknown as import('../voice-outbound.js').SmsArgs, why);
  }
  const d = describe(x);
  const lines = [`Send on ${d.channel}${d.to ? ` to ${d.to}` : ''}?`];
  if (why) lines.push(`Why: ${why}`);
  lines.push('', d.text ?? '(no message text)');
  if (Object.keys(d.rest).length) lines.push('', `Also: ${JSON.stringify(d.rest)}`);
  return lines.join('\n');
}

// ---- one card for several messages (send_batch) ------------------------------

/** One message on a batch card: what the owner reads, next to exactly what the host will call. */
export interface BatchItem {
  exec: OutboundExec;
  channel: string;
  to: string | null;
  text: string | null;
  rest: Record<string, unknown>;
}

export const BATCH_MAX_ITEMS = 100;
export const BATCH_MAX_BYTES = 200_000;

export const batchItem = (exec: OutboundExec): BatchItem => ({ exec, ...describe(exec) });

const itemHead = (it: BatchItem, i: number): string => `${i + 1}. ${it.channel}${it.to ? ` to ${it.to}` : ''}`;

/** The whole batch as text — every item verbatim, so a surface without the batch list still shows it all. */
export function batchPrompt(items: BatchItem[], why?: string): string {
  const lines = [`Send ${items.length} messages?`];
  if (why) lines.push(`Why: ${why}`);
  items.forEach((it, i) => {
    lines.push('', itemHead(it, i), it.text ?? '(no message text)');
    if (Object.keys(it.rest).length) lines.push(`Also: ${JSON.stringify(it.rest)}`);
  });
  return lines.join('\n');
}

/** Which items the owner left ticked. Absent = all of them; anything malformed is null (refused, nothing sent). */
export function pickedItems(raw: unknown, count: number): number[] | null {
  if (raw === undefined || raw === null) return Array.from({ length: count }, (_, i) => i);
  if (!Array.isArray(raw) || !raw.length || new Set(raw).size !== raw.length) return null;
  if (!raw.every((i) => Number.isInteger(i) && i >= 0 && i < count)) return null;
  return [...(raw as number[])].sort((a, b) => a - b);
}

export type ItemState = 'skipped' | 'queued' | 'sending' | 'sent' | 'failed';
export interface BatchRun {
  id: string;
  sessionId: string;
  items: BatchItem[];
  states: ItemState[];
  errors: Record<number, string>;
}

/** The one "[host] …" message: a line per item. `interrupted` = the host restarted while it was sending. */
export function batchReport(run: BatchRun, interrupted = false): string {
  const n = (s: ItemState): number => run.states.filter((x) => x === s).length;
  const picked = run.items.length - n('skipped');
  const head = interrupted
    ? `[host] The owner approved ${picked} of ${run.items.length} messages, but the host restarted while sending: ${n('sent')} sent, ${n('failed')} failed, ${n('sending')} unknown, ${n('queued')} not sent. The host did not resume and sends none of them again.`
    : `[host] The owner approved ${picked} of ${run.items.length} messages: ${n('sent')} sent exactly as approved, ${n('failed')} failed.`;
  const word: Record<ItemState, string> = {
    sent: 'SENT',
    failed: 'FAILED',
    skipped: 'NOT SENT (the owner unticked it — do not send it another way)',
    sending: 'UNKNOWN (it may have been sent — check before proposing it again)',
    queued: 'NOT SENT (interrupted)',
  };
  const flat = (t: string): string => t.replace(/\s+/g, ' '); // one line per item, whatever a recipient or a vendor error contains
  const lines = run.items.map((it, i) => flat(`${itemHead(it, i)} — ${word[run.states[i]]}${run.errors[i] ? `: ${run.errors[i]}` : ''}`));
  const tail = n('failed') ? ['Tell the owner; do not retry on your own — a failure by timeout may still have been sent.'] : [];
  return [head, ...lines, ...tail].join('\n');
}
