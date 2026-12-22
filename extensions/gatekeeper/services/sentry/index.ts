// Sentry for the gatekeeper — the declaration and the API calls. Every request goes through the core's client: only
// `endpoints`, an issue only once the core checked it is in the configured project, an alert rule only one of the
// managed ones, a rule change only with the approval the core granted for that rule — and only that request gets the
// alert-rule credential, which the core attaches itself. Both tokens stay in the core.
import type { Service, ToolDef } from '../../lib/types.ts';

type Ctx = any; // the ctx the core builds for each call (lib/runtime.ts)

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

const sentry = (ctx: Ctx, method: string, p: string, body?: unknown, opts: { alerts?: boolean } = {}) =>
  ctx.client.request(method, p, body, opts.alerts ? { credential: 'alertsToken' } : {});

/** An issue (numeric id or short id); the core verifies it is in the configured project before this sees it. */
async function sentryIssue(ctx: Ctx, id: unknown) {
  const s = ctx.scope;
  const key = String(id || '').trim();
  let issue: any;
  if (/^\d{1,20}$/.test(key)) issue = await sentry(ctx, 'GET', `/api/0/organizations/${s.org}/issues/${key}/`);
  else if (/^[A-Za-z0-9_-]{1,80}$/.test(key)) issue = (await sentry(ctx, 'GET', `/api/0/organizations/${s.org}/shortids/${key}/`))?.group;
  else ctx.deny('id must be a Sentry issue id or short id');
  return issue;
}

const tools: ToolDef[] = [
  {
    name: 'sentry_get_issue',
    target: {"arg": "id"},
    needs: [["org", "no Sentry project configured"], ["project", "no Sentry project configured"]],
    description: 'An issue of the configured Sentry project (numeric id or short id), with its latest event\'s exception and top frames.',
    inputSchema: obj({ id: str('issue id or short id (PROJECT-1)') }, ['id']),
    async run(a: any, ctx: Ctx) {
      const i = await sentryIssue(ctx, a.id);
      let latest: any = null;
      try {
        const ev = await sentry(ctx, 'GET', `/api/0/organizations/${ctx.scope.org}/issues/${i.id}/events/latest/`);
        const exc = (ev.entries || []).find((e: any) => e.type === 'exception');
        latest = {
          eventId: ev.eventID,
          when: ev.dateCreated,
          message: ev.message || ev.title,
          url: (ev.tags || []).find((t: any) => t.key === 'url')?.value || null,
          exception: (exc?.data?.values || []).map((v: any) => ({ type: v.type, value: v.value, frames: (v.stacktrace?.frames || []).slice(-8).map((f: any) => `${f.filename || f.module}:${f.lineNo} ${f.function || ''}`) })),
        };
      } catch {
        /* an issue without a readable event is still an issue */
      }
      return { ok: true, id: i.id, shortId: i.shortId, title: i.title, status: i.status, level: i.level, count: i.count, firstSeen: i.firstSeen, lastSeen: i.lastSeen, url: i.permalink, latest };
    },
  },
  {
    name: 'sentry_list_issues',
    needs: [["org", "no Sentry project configured"], ["project", "no Sentry project configured"]],
    description: 'Issues of the configured Sentry project (Sentry search syntax, default "is:unresolved").',
    inputSchema: obj({ query: str('search, e.g. is:unresolved'), limit: num('max 50') }),
    async run(a: any, ctx: Ctx) {
      const s = ctx.scope;
      const q = encodeURIComponent(String(a.query || 'is:unresolved'));
      const r = await sentry(ctx, 'GET', `/api/0/projects/${s.org}/${s.project}/issues/?query=${q}&limit=${Math.min(50, Number(a.limit) || 20)}`);
      return { ok: true, issues: (r || []).map((i: any) => ({ id: i.id, shortId: i.shortId, title: i.title, status: i.status, count: i.count, lastSeen: i.lastSeen })) };
    },
  },
  {
    name: 'sentry_add_note',
    target: {"arg": "id"},
    needs: [["org", "no Sentry project configured"], ["project", "no Sentry project configured"]],
    description: 'Add a note to an issue of the configured Sentry project.',
    inputSchema: obj({ id: str('issue id or short id'), text: str('the note') }, ['id', 'text']),
    async run(a: any, ctx: Ctx) {
      const i = await sentryIssue(ctx, a.id);
      if (!String(a.text || '').trim()) ctx.deny('empty note');
      const body = { text: String(a.text).slice(0, 10000) };
      try {
        await sentry(ctx, 'POST', `/api/0/organizations/${ctx.scope.org}/issues/${i.id}/comments/`, body);
      } catch (e) {
        if ((e as any).status !== 404) throw e;
        await sentry(ctx, 'POST', `/api/0/issues/${i.id}/comments/`, body);
      }
      return { ok: true, id: i.id, shortId: i.shortId };
    },
  },
  {
    name: 'sentry_set_status',
    target: {"arg": "id"},
    description: 'Resolve (or unresolve) an issue of the configured Sentry project.',
    inputSchema: obj({ id: str('issue id or short id'), status: str('resolved | unresolved') }, ['id', 'status']),
    async run(a: any, ctx: Ctx) {
      const status = String(a.status || '');
      if (!['resolved', 'unresolved'].includes(status)) ctx.deny('status must be resolved or unresolved (ignoring/muting is not delegated)');
      const i = await sentryIssue(ctx, a.id);
      try {
        await sentry(ctx, 'PUT', `/api/0/organizations/${ctx.scope.org}/issues/${i.id}/`, { status });
      } catch (e) {
        if ((e as any).status !== 404) throw e;
        await sentry(ctx, 'PUT', `/api/0/organizations/${ctx.scope.org}/issues/?id=${i.id}`, { status });
      }
      return { ok: true, id: i.id, shortId: i.shortId, status };
    },
  },
  {
    name: 'sentry_get_alert_rule',
    target: {"arg": "id"},
    inScope: {"list": "alertRules", "pattern": "^\\d{1,20}$", "invalid": "alert rule id must be numeric", "empty": "no alert rules configured for the gatekeeper", "outside": "alert rule {value} is not one the gatekeeper manages"},
    description: 'Read an alert rule the gatekeeper manages.',
    inputSchema: obj({ id: str('the alert rule (workflow) id') }, ['id']),
    async run(a: any, ctx: Ctx) {
      const r = await sentry(ctx, 'GET', `/api/0/organizations/${ctx.scope.org}/workflows/${a.id}/`);
      return { ok: true, id: String(a.id), rule: r };
    },
  },
  {
    name: 'sentry_update_alert_rule',
    target: {"arg": "id"},
    inScope: {"list": "alertRules", "pattern": "^\\d{1,20}$", "invalid": "alert rule id must be numeric", "empty": "no alert rules configured for the gatekeeper", "outside": "alert rule {value} is not one the gatekeeper manages"},
    approvalTs: "approval_ts",
    description: 'Change an alert rule the gatekeeper manages. Runs ONLY when an operator approved it in this session\'s incident thread (checked by Slack user id; e.g. "apply filters"). `changes` is merged into the rule.',
    inputSchema: obj({ id: str('the alert rule (workflow) id'), changes: { type: 'object', description: 'fields to change' }, approval_ts: str('optional: the ts of the operator\'s message'), thread_ts: str('optional: the incident thread, when none is bound yet') }, ['id', 'changes']),
    async run(a: any, ctx: Ctx) {
      if (!a.changes || typeof a.changes !== 'object' || Array.isArray(a.changes) || !Object.keys(a.changes).length) ctx.deny('changes must be a non-empty object');
      const ap = await ctx.approve();
      const cur = await sentry(ctx, 'GET', `/api/0/organizations/${ctx.scope.org}/workflows/${a.id}/`);
      const r = await sentry(ctx, 'PUT', `/api/0/organizations/${ctx.scope.org}/workflows/${a.id}/`, { ...cur, ...a.changes }, { alerts: true });
      return { ok: true, id: String(a.id), approvedBy: ap, rule: { name: r?.name, enabled: r?.enabled } };
    },
  },
];

function cleanScope(se: Record<string, any>, cur: Record<string, any>): Record<string, any> {
  const c: Record<string, any> = JSON.parse(JSON.stringify(cur));
  if (typeof se.baseUrl === 'string' && /^https?:\/\//.test(se.baseUrl)) c.baseUrl = se.baseUrl.replace(/\/+$/, '');
  for (const k of ['org', 'project']) if (k in se) c[k] = String(se[k] || '');
  if (Array.isArray(se.alertRules)) c.alertRules = se.alertRules.map(String).filter((x: string) => /^\d{1,20}$/.test(x));
  return c;
}

const service: Service = {
  name: 'sentry',
  label: 'Sentry',
  identity: { fields: ['token', 'alertsToken'], afterApproval: { alertsToken: 'no alert-rule identity configured (sentry.alertsToken) — approved rule changes cannot run' }, missing: 'no Sentry identity configured', auth: { kind: 'token', field: 'token', scheme: 'Bearer', baseUrl: 'baseUrl' } },
  defaults: { baseUrl: 'https://sentry.io', org: '', project: '', alertRules: [] },
  actions: {
    read: { label: 'Read issues, events and alert rules of the project', tools: ['sentry_get_issue', 'sentry_list_issues', 'sentry_get_alert_rule'] },
    note: { label: 'Add notes to issues', tools: ['sentry_add_note'] },
    resolve: { label: 'Resolve / unresolve issues', tools: ['sentry_set_status'] },
    alerts: { label: 'Change an alert rule', noun: 'alert-rule changes', approval: { operator: ['apply', 'approve', 'approved'] }, tools: ['sentry_update_alert_rule'] },
  },
  tools,
  endpoints: [
    {"method": "GET", "path": "/api/0/organizations/{org}/issues/{id:int}/", "verify": {"check": "sentry-issue", "kind": "issue", "key": "id"}},
    {"method": "GET", "path": "/api/0/organizations/{org}/shortids/{sid:id}/", "verify": {"check": "sentry-issue", "kind": "issue", "at": "group", "key": "id"}},
    {"method": "GET", "path": "/api/0/organizations/{org}/issues/{id:int}/events/latest/", "vars": {"id": {"verified": "issue"}}},
    {"method": "GET", "path": "/api/0/projects/{org}/{project}/issues/"},
    {"method": "GET", "path": "/api/0/projects/{org}/{project}/"},
    {"method": "POST", "path": "/api/0/organizations/{org}/issues/{id:int}/comments/", "vars": {"id": {"verified": "issue"}}, "strict": true, "body": {"text": {}}},
    {"method": "POST", "path": "/api/0/issues/{id:int}/comments/", "vars": {"id": {"verified": "issue"}}, "strict": true, "body": {"text": {}}},
    {"method": "PUT", "path": "/api/0/organizations/{org}/issues/{id:int}/", "vars": {"id": {"verified": "issue"}}, "strict": true, "body": {"status": {"oneOf": ["resolved", "unresolved"]}}},
    {"method": "PUT", "path": "/api/0/organizations/{org}/issues/", "strict": true, "query": {"id": {"verified": "issue"}}, "body": {"status": {"oneOf": ["resolved", "unresolved"]}}},
    {"method": "GET", "path": "/api/0/organizations/{org}/workflows/{rule:int}/", "vars": {"rule": {"in": "scope.alertRules"}}},
    {"method": "PUT", "path": "/api/0/organizations/{org}/workflows/{rule:int}/", "approval": {"action": "alerts"}, "vars": {"rule": {"eq": "approval.target"}}, "credential": "alertsToken"},
  ],
  cleanScope,
  status: (s) => ({ sentryProject: s.project ? `${s.org}/${s.project}` : null }),
  async test(ctx: Ctx) {
    const r = await sentry(ctx, 'GET', `/api/0/projects/${ctx.scope.org}/${ctx.scope.project}/`);
    return { ok: true, project: r.slug };
  },
};

export default service;
