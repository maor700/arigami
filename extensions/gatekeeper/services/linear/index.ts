// Linear for the gatekeeper — the declaration and the API calls. Every request goes through the core's client: only the
// GraphQL fields `endpoints` declares, only $variables as arguments; a ticket is in scope only once the core checked the
// response (its team, its project), an update or note only on such a ticket, a state only one of the team's, a new
// ticket only in the configured team and project. The API key stays in the core.
import type { Service, ToolDef } from '../../lib/types.ts';

type Ctx = any; // the ctx the core builds for each call (lib/runtime.ts)

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });

async function linear(ctx: Ctx, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const r = await ctx.client.request('POST', '', { query, variables });
  if (r?.errors?.length) throw new ctx.ServiceError('linear', 200, r.errors.map((e: any) => e.message).join('; '));
  return r.data;
}

/** A ticket (the core verifies it is in the configured team / project before this sees it). */
async function linearIssue(ctx: Ctx, id: unknown) {
  const key = String(id || '').trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) ctx.deny('id must be a ticket identifier or id');
  const d = await linear(ctx, 'query($id: String!) { issue(id: $id) { id identifier title url description state { name } team { id key } project { id } labels { nodes { name } } comments(last: 20) { nodes { body createdAt user { name } } } } }', { id: key });
  return d.issue;
}

const tools: ToolDef[] = [
  {
    name: 'linear_get_issue',
    target: {"arg": "id"},
    description: 'A ticket of the configured Linear team: title, state, description, labels and recent notes.',
    inputSchema: obj({ id: str('the ticket identifier (e.g. TEAM-12) or id') }, ['id']),
    async run(a: any, ctx: Ctx) {
      const i = await linearIssue(ctx, a.id);
      return { ok: true, id: i.id, identifier: i.identifier, title: i.title, url: i.url, state: i.state?.name, description: ctx.trimText(i.description, 8000), labels: (i.labels?.nodes || []).map((l: any) => l.name), notes: (i.comments?.nodes || []).map((c: any) => ({ by: c.user?.name || null, body: ctx.trimText(c.body, 1500), at: c.createdAt })) };
    },
  },
  {
    name: 'linear_update_issue',
    target: {"arg": "id"},
    description: 'Change a ticket of the configured team: its state (by name, e.g. "In Progress", "Canceled"), title or description.',
    inputSchema: obj({ id: str('ticket identifier or id'), state: str('the new state name'), title: str('new title'), description: str('new description (markdown; replaces the old one)') }, ['id']),
    async run(a: any, ctx: Ctx) {
      const i = await linearIssue(ctx, a.id);
      const input: Record<string, unknown> = {};
      if (a.state) {
        const st = await linear(ctx, 'query($t: String!) { team(id: $t) { states { nodes { id name type } } } }', { t: ctx.scope.teamId });
        const v = ctx.checks.linearStateAllowed(String(a.state), st.team?.states?.nodes || []);
        if (!v.ok) ctx.deny(v.reason);
        input.stateId = (st.team.states.nodes as any[]).find((x) => x.name === v.state.name).id;
      }
      if (typeof a.title === 'string' && a.title.trim()) input.title = a.title.slice(0, 250);
      if (typeof a.description === 'string') input.description = a.description.slice(0, 100000);
      if (!Object.keys(input).length) ctx.deny('nothing to change');
      const r = await linear(ctx, 'mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { identifier state { name } } } }', { id: i.id, input });
      return { ok: !!r.issueUpdate?.success, identifier: r.issueUpdate?.issue?.identifier, state: r.issueUpdate?.issue?.state?.name };
    },
  },
  {
    name: 'linear_add_note',
    target: {"arg": "id"},
    description: 'Add a note (comment) to a ticket of the configured team.',
    inputSchema: obj({ id: str('ticket identifier or id'), body: str('markdown') }, ['id', 'body']),
    async run(a: any, ctx: Ctx) {
      const i = await linearIssue(ctx, a.id);
      if (!String(a.body || '').trim()) ctx.deny('empty note');
      const r = await linear(ctx, 'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }', { input: { issueId: i.id, body: String(a.body).slice(0, 50000) } });
      return { ok: !!r.commentCreate?.success, identifier: i.identifier, url: r.commentCreate?.comment?.url };
    },
  },
  {
    name: 'linear_create_issue',
    needs: [["teamId", "no Linear team configured"]],
    description: 'Create a ticket in the configured team (and project, if one is configured).',
    inputSchema: obj({ title: str('title'), description: str('markdown') }, ['title']),
    async run(a: any, ctx: Ctx) {
      const input: Record<string, unknown> = { teamId: ctx.scope.teamId, title: String(a.title).slice(0, 250), description: String(a.description || '').slice(0, 100000) };
      if (ctx.scope.projectId) input.projectId = ctx.scope.projectId;
      const r = await linear(ctx, 'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }', { input });
      return { ok: !!r.issueCreate?.success, identifier: r.issueCreate?.issue?.identifier, url: r.issueCreate?.issue?.url };
    },
  },
];

function cleanScope(li: Record<string, any>, cur: Record<string, any>): Record<string, any> {
  const c: Record<string, any> = JSON.parse(JSON.stringify(cur));
  if (typeof li.apiUrl === 'string' && /^https?:\/\//.test(li.apiUrl)) c.apiUrl = li.apiUrl;
  if ('teamId' in li) c.teamId = String(li.teamId || '');
  if ('projectId' in li) c.projectId = li.projectId ? String(li.projectId) : null;
  return c;
}

const service: Service = {
  name: 'linear',
  label: 'Linear',
  identity: { fields: ['apiKey'], missing: 'no Linear identity configured', auth: { kind: 'token', field: 'apiKey', scheme: '', baseUrl: 'apiUrl' } },
  defaults: { apiUrl: 'https://api.linear.app/graphql', teamId: '', projectId: null },
  actions: {
    read: { label: 'Read tickets of the team', tools: ['linear_get_issue'] },
    write: { label: 'Status, description, notes and new tickets in the team', tools: ['linear_update_issue', 'linear_add_note', 'linear_create_issue'] },
  },
  tools,
  endpoints: [
    {"method": "POST", "path": "", "graphql": "issue", "body": {"variables.id": {}}, "verify": {"check": "linear-issue", "kind": "ticket", "at": "data.issue", "key": "id"}},
    {"method": "POST", "path": "", "graphql": "team", "body": {"variables.t": {"eq": "scope.teamId"}}, "learn": {"teamStates": "data.team.states.nodes[].id"}},
    {"method": "POST", "path": "", "graphql": "viewer"},
    {"method": "POST", "path": "", "graphql": "issueUpdate", "body": {"variables.id": {"verified": "ticket"}, "variables.input": {"keys": ["stateId", "title", "description"]}, "variables.input.stateId": {"learned": "teamStates", "optional": true}}},
    {"method": "POST", "path": "", "graphql": "commentCreate", "body": {"variables.input": {"keys": ["issueId", "body"]}, "variables.input.issueId": {"verified": "ticket"}}},
    {"method": "POST", "path": "", "graphql": "issueCreate", "body": {"variables.input": {"keys": ["teamId", "title", "description", "projectId"]}, "variables.input.teamId": {"eq": "scope.teamId"}, "variables.input.projectId": {"eq": "scope.projectId", "optional": true, "requiredIf": "scope.projectId"}}},
  ],
  cleanScope,
  status: (s) => ({ linearTeam: s.teamId || null, linearProject: s.projectId || null }),
  async test(ctx: Ctx) {
    const r = await linear(ctx, 'query($t: String!) { viewer { name } team(id: $t) { key name } }', { t: ctx.scope.teamId });
    return { ok: true, viewer: r.viewer?.name, team: r.team?.key };
  },
};

export default service;
