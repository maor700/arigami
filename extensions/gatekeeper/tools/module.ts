// The gatekeeper's MCP tools (mcp/ext-mcp.js turns this module into the `ext-gatekeeper` server).
//
// The CORE: the identity store (credentials never leave it), the grant checks, the approval engine, the audit log, the
// request guard and this MCP surface. Each service (services/<name>) is a declaration — actions → grants, targets, the
// endpoints it may call — and its API calls; its tools are served here behind the core's checks (lib/runtime.ts,
// lib/engine.ts, lib/guard.ts). A service never touches a token and enforces nothing.
//
// Two audiences, two processes:
//   - SESSION tools run in the ONE shared process the host's MCP gateway owns. They serve restricted sessions only
//     (manifest audience "restricted"); the caller — its session id, its effective profile with its grants, its
//     host-recorded ancestors and cwd — comes from the gateway (ctx.caller), never from the arguments.
//   - ADMIN tools (gk_admin_*) exist only in a host-call process (EXT_HOST_CALL=1: the owner's trusted tab through
//     POST /__api/ext/gatekeeper/tool/<tool>, which the host allows for a signed-in admin person only).
//
// No tool name reads as "send/post/reply/comment": those would be turned into owner Send cards by the host, and a
// restricted session's writes are already scoped here (its own thread, its own repo, its team, its project).
import * as D from '../lib/decide.ts';
import * as S from '../lib/store.ts';
import * as E from '../lib/engine.ts';
import * as R from '../lib/runtime.ts';
import { SERVICES, serviceOf } from '../services/index.ts';

type Ctx = E.Ctx;
type Tool = R.Tool;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const refused = E.refused;

/** "a, b and c" */
const listed = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// ---- session tools ----------------------------------------------------------------------------------------------------

const coreTools: Tool[] = [
  {
    name: 'gatekeeper_status',
    description: 'What this restricted session may do through the gatekeeper: its grants, its incident thread, the repo / channel / team / project in scope, and which actions need an operator approval. Call this first.',
    inputSchema: obj({}),
    run: (_a, ctx) =>
      E.gated('gatekeeper_status', null, ctx, '', async (call) => {
        const { caller, cfg } = call;
        const grants = (caller.profile?.grants || []).filter((g) => g.startsWith(D.GRANT_PREFIX)).map((g) => g.slice(D.GRANT_PREFIX.length));
        const b = await E.ensureBinding(call).catch(() => E.bindingFor(caller));
        const scope: Record<string, unknown> = {};
        for (const sv of SERVICES) Object.assign(scope, sv.status(R.sectionOf(sv, cfg)));
        const nouns = SERVICES.flatMap((sv) => Object.values(sv.actions).filter((a) => a.approval).map((a) => a.noun || a.label));
        const notes = SERVICES.map((sv) => sv.approvalNote?.(R.sectionOf(sv, cfg)) || '').join('');
        return {
          ok: true,
          session: caller.session,
          profile: caller.profile?.name,
          may: grants.filter((g) => D.ACTIONS[g]).map((g) => ({ action: g, what: D.ACTIONS[g].label, needsApproval: !!D.ACTIONS[g].approval })),
          incidentThread: b ? { channel: b.channel, thread_ts: b.thread_ts, boundBy: b.by, inheritedFrom: b.from === caller.session ? null : b.from } : 'none yet — pass the alert thread\'s thread_ts to a Slack tool (or slack_bind_thread) and it is bound',
          scope,
          approvals: `${listed(nouns)} run only when an operator (checked by Slack user id) says so in this session's incident thread${notes}`,
        };
      }),
  },
];

const sessionTools: Tool[] = [...coreTools, ...R.serviceTools()];

// ---- admin tools: the owner's tab only (host call; the host also refuses session tokens for them) ------------------

const isHost = (ctx: Ctx) => !!ctx.caller?.hostCall;
// Managed (sidecar) mode: a "host call" reaches this process over the pod's loopback, which a session in the host
// container can reach too — so nothing that changes scope, identities or bindings is served there at all.
const ADMIN_WRITES = new Set(['gk_admin_save_config', 'gk_admin_set_identity', 'gk_admin_clear_identity', 'gk_admin_bind']);
const adminOnly = (tool: string, ctx: Ctx, fn: () => Promise<unknown> | unknown) => {
  if (!isHost(ctx)) {
    S.audit({ session: ctx.caller?.session || null, tool, decision: 'refused', reason: 'admin tool called by a session' });
    return refused('admin tools are for the owner\'s tab only');
  }
  if (S.isManaged() && ADMIN_WRITES.has(tool)) {
    S.audit({ session: null, tool, decision: 'refused', reason: 'managed by the deployment' });
    return { ok: false, error: 'managed by the deployment: change the gatekeeper\'s Secret / ConfigMap, not the tab' };
  }
  return fn();
};

const services = () => SERVICES.map((sv) => sv.name);
const identityFields = (svc: string) => serviceOf(svc)?.identity.fields || [];

function cleanConfig(input: any): S.Config {
  const cur = S.readConfig();
  const c: any = JSON.parse(JSON.stringify(cur));
  // each service checks its own section (unknown keys dropped); the approvals are the core's
  for (const sv of SERVICES) c[sv.name] = sv.cleanScope(input?.[sv.name] || {}, c[sv.name] || JSON.parse(JSON.stringify(sv.defaults)));
  const ap = input?.approvals || {};
  if (ap.maxAgeMin !== undefined) c.approvals.maxAgeMin = Math.max(1, Math.min(7 * 24 * 60, Number(ap.maxAgeMin) || 240));
  if (ap.verbs && typeof ap.verbs === 'object') {
    const verbs: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(ap.verbs)) if (D.SENSITIVE.includes(k) && Array.isArray(v)) verbs[k] = (v as unknown[]).map((x) => String(x).toLowerCase()).filter((x) => /^[a-z0-9]{2,30}$/.test(x));
    c.approvals.verbs = verbs;
  }
  return c;
}

const adminTools: Tool[] = [
  {
    name: 'gk_admin_state',
    description: 'Gatekeeper configuration, which identities are set (never their values), thread bindings and the action catalog.',
    inputSchema: obj({}),
    run: (_a, ctx) =>
      adminOnly('gk_admin_state', ctx, () => ({
        ok: true,
        dir: S.DIR,
        managed: S.isManaged(),
        config: S.readConfig(),
        identities: S.identityStatus(),
        bindings: S.readState().bindings,
        actions: Object.entries(D.ACTIONS).map(([k, v]) => ({ grant: D.GRANT_PREFIX + k, ...v })),
      })),
  },
  {
    name: 'gk_admin_save_config',
    description: 'Save the gatekeeper scope configuration (partial update).',
    inputSchema: obj({ config: { type: 'object' } }, ['config']),
    run: (a, ctx) =>
      adminOnly('gk_admin_save_config', ctx, () => {
        try {
          const c = S.writeConfig(cleanConfig(a.config));
          S.audit({ session: null, tool: 'gk_admin_save_config', decision: 'config', reason: 'scope configuration saved by an admin' });
          return { ok: true, config: c };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      }),
  },
  {
    name: 'gk_admin_set_identity',
    description: 'Set (part of) one bot identity. Values are stored in the gatekeeper\'s own 0600 store and never returned.',
    inputSchema: obj({ service: str('github | slack | linear | sentry'), values: { type: 'object' } }, ['service', 'values']),
    run: (a, ctx) =>
      adminOnly('gk_admin_set_identity', ctx, () => {
        const svc = String(a.service);
        if (!services().includes(svc)) return { ok: false, error: 'unknown service' };
        const cur: any = S.readIdentities();
        const next = { ...(cur[svc] || {}) };
        const fields = identityFields(svc);
        const pem = serviceOf(svc)?.identity.pem;
        for (const f of fields) {
          const v = a.values?.[f];
          if (typeof v === 'string' && v.trim()) next[f] = f === pem ? v.trim() + '\n' : v.trim();
        }
        if (pem && next[pem] && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(next[pem])) return { ok: false, error: `${pem} must be a PEM private key` };
        S.writeIdentities({ ...cur, [svc]: next });
        S.audit({ session: null, tool: 'gk_admin_set_identity', decision: 'config', reason: `${svc} identity updated (${Object.keys(a.values || {}).filter((k) => fields.includes(k)).join(', ')})` });
        return { ok: true, identities: S.identityStatus() };
      }),
  },
  {
    name: 'gk_admin_clear_identity',
    description: 'Remove one bot identity from the gatekeeper store.',
    inputSchema: obj({ service: str('github | slack | linear | sentry') }, ['service']),
    run: (a, ctx) =>
      adminOnly('gk_admin_clear_identity', ctx, () => {
        const svc = String(a.service);
        if (!services().includes(svc)) return { ok: false, error: 'unknown service' };
        const cur: any = S.readIdentities();
        delete cur[svc];
        S.writeIdentities(cur);
        S.audit({ session: null, tool: 'gk_admin_clear_identity', decision: 'config', reason: `${svc} identity removed` });
        return { ok: true, identities: S.identityStatus() };
      }),
  },
  {
    name: 'gk_admin_test',
    description: 'Check one identity against its service (read-only) and report who it is.',
    inputSchema: obj({ service: str('github | slack | linear | sentry') }, ['service']),
    run: (a, ctx) =>
      adminOnly('gk_admin_test', ctx, async () => {
        const sv = serviceOf(String(a.service));
        if (!sv) return { ok: false, error: 'unknown service' };
        try {
          return await R.testIdentity(sv, S.readConfig());
        } catch (e) {
          return { ok: false, error: S.redact((e as Error).message) };
        }
      }),
  },
  {
    name: 'gk_admin_bind',
    description: 'Bind (or unbind) a session to its incident thread.',
    inputSchema: obj({ session: str('session id'), channel: str('channel id'), thread_ts: str('thread root ts'), clear: { type: 'boolean' } }, ['session']),
    run: (a, ctx) =>
      adminOnly('gk_admin_bind', ctx, () => {
        const sid = String(a.session || '');
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(sid)) return { ok: false, error: 'invalid session id' };
        if (a.clear === true) {
          S.updateState((s) => {
            delete s.bindings[sid];
          });
          S.audit({ session: sid, tool: 'gk_admin_bind', decision: 'config', reason: 'binding removed by an admin' });
          return { ok: true, bindings: S.readState().bindings };
        }
        if (!/^[CG][A-Z0-9]{4,20}$/.test(String(a.channel || '')) || !D.validTs(a.thread_ts)) return { ok: false, error: 'channel id and thread_ts required' };
        S.updateState((s) => {
          s.bindings[sid] = { channel: String(a.channel), thread_ts: String(a.thread_ts), by: 'admin', at: new Date().toISOString() };
        });
        S.audit({ session: sid, tool: 'gk_admin_bind', decision: 'config', target: `${a.channel}/${a.thread_ts}`, reason: 'bound by an admin' });
        return { ok: true, bindings: S.readState().bindings };
      }),
  },
  {
    name: 'gk_admin_audit',
    description: 'The latest gatekeeper decisions (newest first).',
    inputSchema: obj({ limit: num('max lines (default 200)') }),
    run: (a, ctx) => adminOnly('gk_admin_audit', ctx, () => ({ ok: true, entries: S.auditTail(Number(a.limit) || 200) })),
  },
];

/** A host-call process (the owner's tab) sees the admin tools too; the gateway's shared process never does. */
export const tools: Tool[] = process.env.EXT_HOST_CALL === '1' ? [...adminTools, ...sessionTools] : sessionTools;
export const _test = { sessionTools, adminTools, cleanConfig };
