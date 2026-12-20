// Slack for the gatekeeper — the declaration and the API calls. The core binds and checks the session's incident thread
// (no other channel or thread, no broadcast) before a tool runs; every request goes through the core's client, which
// allows only `endpoints` — replies of the bound thread, the incident channel's history, a post whose channel and
// thread ARE the bound thread — and attaches the bot token itself. It is also the approval source: the core reads the
// thread through readRoot / readThread and decides on each message's author user id itself.
import type { Service, ToolDef } from '../../lib/types.ts';

type Ctx = any; // the ctx the core builds for each call (lib/runtime.ts)

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

/** One Web API call: GET with query parameters, or POST with a JSON body; `ok: false` is an error. */
async function slack(ctx: Ctx, method: string, params: Record<string, unknown>, post = false): Promise<any> {
  const r = post
    ? await ctx.client.request('POST', `/${method}`, params, { headers: { 'content-type': 'application/json; charset=utf-8' } })
    : await ctx.client.request('GET', `/${method}`, undefined, { query: params });
  if (!r?.ok) throw new ctx.ServiceError('slack', 200, String(r?.error || 'not ok'));
  return r;
}

/** Every message of one thread, root first (paged). */
async function slackThread(ctx: Ctx, channel: string, ts: string, max = 1000, whole = false): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  do {
    const r = await slack(ctx, 'conversations.replies', { channel, ts, limit: 200, ...(cursor ? { cursor } : {}) });
    out.push(...(r.messages || []));
    cursor = r.response_metadata?.next_cursor || undefined;
    if (!r.messages?.length) break; // an empty page that names a next one
  } while (cursor && out.length < max);
  // an approval is read from the whole thread: the part left out may hold the word that takes it back
  if (cursor && whole) ctx.deny(`the thread is too long to read whole (over ${max} messages), so no approval can be read from it`);
  return out;
}

const bot = (ctx: Ctx, m: any) => !ctx.checks.isPersonMessage(m);

const tools: ToolDef[] = [
  {
    name: 'slack_bind_thread',
    target: {"arg": "thread_ts"},
    description: 'Bind this session to its incident thread in the incident channel (once; a binding never changes and children inherit it). Only a thread an alert source or operator started.',
    inputSchema: obj({ thread_ts: str('the thread root message ts'), channel: str('optional; must be the incident channel') }, ['thread_ts']),
    async run(a: any, ctx: Ctx) {
      return { ok: true, ...(await ctx.binding.bind({ thread_ts: a.thread_ts, channel: a.channel })) };
    },
  },
  {
    name: 'slack_read_thread',
    thread: "read",
    description: 'Read this session\'s incident thread (root first). With no thread bound yet, pass the thread_ts of its alert thread and it is bound.',
    inputSchema: obj({ limit: num('max messages (default 100)'), thread_ts: str('optional: the alert thread to bind when none is bound yet'), channel: str('optional; must be the incident channel') }),
    async run(a: any, ctx: Ctx) {
      const b = await ctx.binding.current();
      const msgs = await slackThread(ctx, b.channel, b.thread_ts, Math.min(500, Number(a.limit) || 100));
      return { ok: true, channel: b.channel, thread_ts: b.thread_ts, messages: msgs.map((m: any) => ({ ts: m.ts, user: m.user || null, bot: bot(ctx, m), text: ctx.trimText(m.text, 3000) })) };
    },
  },
  {
    name: 'slack_read_channel',
    needs: [["channel", "no incident channel configured"]],
    description: 'Read the latest top-level messages of the incident channel.',
    inputSchema: obj({ limit: num('max messages (default 20, max 100)') }),
    async run(a: any, ctx: Ctx) {
      const channel = ctx.scope.channel;
      const r = await slack(ctx, 'conversations.history', { channel, limit: Math.min(100, Number(a.limit) || 20) });
      return { ok: true, channel, messages: (r.messages || []).map((m: any) => ({ ts: m.ts, user: m.user || null, bot: bot(ctx, m), thread_ts: m.thread_ts || null, replies: m.reply_count || 0, text: ctx.trimText(m.text, 1500) })) };
    },
  },
  {
    name: 'slack_thread_say',
    target: {"arg": "channel"},
    thread: "write",
    description: 'Write a message in this session\'s own incident thread (the only place it can write in Slack). Mention a person with <@USERID>. Optional images (public https URLs) show under the text. With no thread bound yet, pass the alert thread\'s thread_ts and it is bound.',
    inputSchema: obj({
      text: str('the message'),
      images: { type: 'array', maxItems: 4, description: 'optional; up to 4 images shown under the text', items: obj({ url: str('a public https image URL'), alt: str('a short description of the image') }, ['url', 'alt']) },
      channel: str('optional; must be the thread\'s channel'),
      thread_ts: str('optional; must be the session\'s thread'),
    }, ['text']),
    async run(a: any, ctx: Ctx) {
      const b = await ctx.binding.current();
      const text = String(a.text);
      const images = Array.isArray(a.images) ? a.images : [];
      // the core's slack-image-blocks rule checks these blocks; `text` stays the notification and fallback text
      const blocks = images.length ? [{ type: 'section', text: { type: 'mrkdwn', text } }, ...images.map((i: any) => ({ type: 'image', image_url: String(i?.url ?? ''), alt_text: String(i?.alt ?? '') }))] : undefined;
      const r = await slack(ctx, 'chat.postMessage', { channel: b.channel, thread_ts: b.thread_ts, text, ...(blocks ? { blocks } : {}), reply_broadcast: false, unfurl_links: false, unfurl_media: false }, true);
      return { ok: true, ts: r.ts, channel: b.channel, thread_ts: b.thread_ts };
    },
  },
];

function cleanScope(sl: Record<string, any>, cur: Record<string, any>): Record<string, any> {
  const c: Record<string, any> = JSON.parse(JSON.stringify(cur));
  if (typeof sl.apiUrl === 'string' && /^https?:\/\//.test(sl.apiUrl)) c.apiUrl = sl.apiUrl.replace(/\/+$/, '');
  if ('channel' in sl) {
    if (sl.channel && !/^[CG][A-Z0-9]{4,20}$/.test(sl.channel)) throw new Error('slack.channel must be a channel id (C…)');
    c.channel = String(sl.channel || '');
  }
  if (Array.isArray(sl.operators)) {
    c.operators = sl.operators
      .map((o: any) => (typeof o === 'string' ? { id: o } : { id: String(o?.id || ''), ...(o?.name ? { name: String(o.name).slice(0, 60) } : {}) }))
      .filter((o: { id: string }) => /^[UW][A-Z0-9]{4,20}$/.test(o.id));
  }
  if (Array.isArray(sl.threadOpeners)) c.threadOpeners = sl.threadOpeners.map(String).filter((x: string) => /^[UWBA][A-Z0-9]{4,20}$/.test(x));
  if (typeof sl.bindOnFirstUse === 'boolean') c.bindOnFirstUse = sl.bindOnFirstUse;
  return c;
}

const service: Service = {
  name: 'slack',
  label: 'Slack',
  identity: { fields: ['botToken'], missing: 'no Slack bot identity configured', auth: { kind: 'token', field: 'botToken', scheme: 'Bearer', baseUrl: 'apiUrl' } },
  defaults: { apiUrl: 'https://slack.com/api', channel: '', operators: [], threadOpeners: [], bindOnFirstUse: true },
  actions: {
    read: { label: 'Read its own incident thread and the incident channel', tools: ['slack_read_thread', 'slack_read_channel', 'slack_bind_thread'] },
    post: { label: 'Write in its own incident thread', tools: ['slack_thread_say', 'slack_bind_thread'] },
  },
  tools,
  endpoints: [
    {"method": "GET", "path": "/auth.test"},
    {"method": "GET", "path": "/conversations.replies", "strict": true, "query": {"channel": {"eq": "scope.channel"}, "ts": {"rule": "incident-thread"}, "limit": {}, "cursor": {"optional": true}}},
    {"method": "GET", "path": "/conversations.history", "strict": true, "query": {"channel": {"eq": "scope.channel"}, "limit": {}}},
    {"method": "POST", "path": "/chat.postMessage", "strict": true, "body": {"channel": {"eq": "binding.channel"}, "thread_ts": {"eq": "binding.thread_ts"}, "text": {"rule": "no-broadcast"}, "blocks": {"rule": "slack-image-blocks", "optional": true}, "reply_broadcast": {"const": false}, "unfurl_links": {"const": false}, "unfurl_media": {"const": false}}},
  ],
  cleanScope,
  status: (s) => ({ slackChannel: s.channel || null }),
  async test(ctx: Ctx) {
    const r = await slack(ctx, 'auth.test', {});
    return { ok: true, bot: r.user_id, team: r.team };
  },
  approvalSource: {
    keys: { channel: 'channel', operators: 'operators', threadOpeners: 'threadOpeners', bindOnFirstUse: 'bindOnFirstUse' },
    readRoot: async (ctx: Ctx, channel: string, ts: string) => ((await slack(ctx, 'conversations.replies', { channel, ts, limit: 1 })).messages || [])[0] || null,
    readThread: (ctx: Ctx, channel: string, ts: string, max?: number) => slackThread(ctx, channel, ts, max ?? 10_000, true),
    // the session's origin as the host records it (opaque to the host): this thread, by its channel and ts
    toOrigin: (b) => ({ kind: 'slack', target: `${b.channel}/${b.thread_ts}`, channel: b.channel, thread_ts: b.thread_ts }),
    fromOrigin(o) {
      if (o.kind !== undefined && o.kind !== 'slack') return null;
      if (o.channel && o.thread_ts) return { channel: String(o.channel), thread_ts: String(o.thread_ts) };
      const m = /^([CG][A-Z0-9]{4,20})\/(\d{6,12}\.\d{1,8})$/.exec(String(o.target || ''));
      return m ? { channel: m[1], thread_ts: m[2] } : null;
    },
  },
};

export default service;
