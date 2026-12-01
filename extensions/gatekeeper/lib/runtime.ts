// The services at runtime — where the core keeps every decision to itself.
//
// A service (services/<name>/index.ts) only translates an action the core has already allowed into API calls. The core
// wraps each of its tools:
//
//   1. before   the caller and the grant (engine.ts gated), then what the tool declares: its target (the audit names
//               it, an approval is for it), the scope keys it needs, the target in a scope list, the session's own
//               incident thread;
//   2. during   the service runs in-process with a ctx of copies and core operations; every request goes through the
//               core's client (services.ts + guard.ts: only declared endpoints, verified targets, the approval this
//               call holds; the credential attached last). Git, thread binding and approvals are core operations;
//   3. after    the audit line; an approver's word is used up only when the call ends allowed; a refusal at any point
//               refuses the call whatever the service returns.
import fs from 'node:fs';
import path from 'node:path';
import * as D from './decide.ts';
import * as S from './store.ts';
import * as E from './engine.ts';
import * as GP from './git-push.ts';
import * as CO from './git-checkout.ts';
import { clientFor, gitToken, GuardDenied, ServiceError } from './services.ts';
import { at, check, fill, newState, type CallState } from './guard.ts';
import type { Service, ToolDef } from './types.ts';
import { SERVICES } from '../services/index.ts';

export type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; run: (args: any, ctx: E.Ctx) => Promise<unknown> | unknown };

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** A refusal decided by the core inside a call (it also marks the call refused). */
class Refusal extends Error {}
/** ctx.deny from a service: a refusal of a bad argument. */
class ServiceDeny extends Error {}

export const sectionOf = (sv: Service, cfg: S.Config): Record<string, any> => clone(isObj(cfg[sv.name]) ? cfg[sv.name] : sv.defaults);

const trimText = (s: unknown, n = 4000) => {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n) + `… [${t.length - n} more chars]` : t;
};

const refuseIn = (st: CallState) => (reason: string): never => {
  st.violation ||= reason;
  throw new Refusal(reason);
};

/** What a service's code threw, in the core's terms: a refusal anywhere in the call wins. */
function settle(st: CallState, e: unknown): never {
  if (st.violation) throw new Refusal(st.violation);
  if (e instanceof ServiceDeny || e instanceof Refusal || e instanceof GuardDenied) throw new Refusal((e as Error).message);
  throw e;
}

/** The grant(s) a tool needs: the one action listing it, or any of several. */
const actionsOf = (sv: Service, tool: string) => Object.entries(sv.actions).filter(([, a]) => a.tools.includes(tool)).map(([k]) => k);

interface Op {
  sv: Service;
  cfg: S.Config;
  call: E.Call | null;
  st: CallState;
  note: ((a: Record<string, unknown>) => void) | null;
  tool: ToolDef | null;
}
type Client = ReturnType<typeof clientFor>;

/** The ctx a service's code gets: copies, and the core's operations — never a credential, a file or the store. */
function makeCtx(o: Op) {
  const client = clientFor(o.sv, o.st.scope, o.st);
  const refuse = refuseIn(o.st);
  const needCall = (): E.Call => o.call || refuse('only inside a session\'s call');
  const src = E.approvalSource(o.cfg);
  const ops = Object.freeze(src ? E.operatorIds(src) : []);
  return Object.freeze({
    service: o.sv.name,
    scope: clone(o.st.scope),
    caller: clone(o.call?.caller ?? null),
    client: Object.freeze({ request: (method: string, p: string, body?: unknown, opts?: Record<string, any>) => client.request(method, p, body, isObj(opts) ? opts : {}) }),
    deny: (reason: string): never => {
      throw new ServiceDeny(String(reason));
    },
    checks: D,
    ServiceError,
    trimText,
    approvals: Object.freeze({ operatorIds: () => [...ops] }),
    binding: Object.freeze({ current: async () => (o.call ? E.bindingFor(o.call.caller) : null), bind: async (a: unknown) => bindSelf(needCall(), o.st, isObj(a) ? a : {}) }),
    approve: async () => approve(o, needCall(), client),
    git: Object.freeze({ push: async (a: unknown) => gitPush(o, needCall(), client, isObj(a) ? a : {}), checkout: async (a: unknown) => gitCheckout(o, needCall(), client, isObj(a) ? a : {}) }),
  });
}

// ---- the core's operations --------------------------------------------------------------------------------------------

/** slack_bind_thread's core: the thread must be in the incident channel, opened by an allowed source or approver. */
async function bindSelf(call: E.Call, st: CallState, p: Record<string, any>) {
  const refuse = refuseIn(st);
  const src = E.approvalSource(call.cfg);
  if (!src) return refuse('no approval source is configured, so no incident thread can be bound');
  const ac = src.config;
  const channel = String(p.channel || ac.channel || '');
  let root: any = null;
  if (D.validTs(p.thread_ts) && channel === ac.channel) root = await src.readRoot(channel, String(p.thread_ts));
  const v = D.checkBind({ channel, thread_ts: p.thread_ts, configuredChannel: ac.channel, root, openers: [...ac.threadOpeners, ...E.operatorIds(src)], existing: E.bindingFor(call.caller), allowFirstUse: ac.bindOnFirstUse });
  if (!v.ok) return refuse(v.reason);
  const b = { channel, thread_ts: String(p.thread_ts), by: 'first-use', at: new Date().toISOString() };
  E.bindSelf(call.caller, b);
  return { channel, thread_ts: b.thread_ts };
}

const approve = (o: Op, call: E.Call, client: Client) => (o.st.approving ??= askApproval(o, call, client));

/** The approval engine for the tool's own action and the core-resolved target. */
async function askApproval(o: Op, call: E.Call, client: Client): Promise<Record<string, unknown>> {
  const { sv, st } = o;
  const refuse = refuseIn(st);
  const acts = actionsOf(sv, o.tool?.name || '');
  const act = acts.length === 1 ? acts[0] : null;
  if (!act || !sv.actions[act].approval) return refuse(`${o.tool?.name} performs no action that needs an approval`);
  const ar = sv.autoRule?.[act];
  // The auto-rule's facts: read by the core itself, through the service's declared endpoints; the decision is decide.ts's.
  const autoRule = ar
    ? async () => {
        if (!st.scope[ar.config]?.enabled) return { ok: false as const, reason: ar.offReason };
        const cand = Object.values(st.verified).map((m) => m[st.target]).find(Boolean);
        if (!cand) return { ok: false as const, reason: 'the target was not read in this call' };
        // every page: what is left out may be the red one. Not whole = no list (and no auto-rule).
        const get = async (d: { path: string; at?: string }): Promise<any[] | null> => {
          const p = fill(st, d.path);
          if (!p) throw new Error('the auto-rule cannot name its facts');
          const per = Number(/[?&]per_page=(\d+)/.exec(p)?.[1]) || 30;
          const out: any[] = [];
          for (let page = 1; page <= 30; page++) {
            const r = await client.request('GET', page === 1 ? p : `${p}${p.includes('?') ? '&' : '?'}page=${page}`);
            const part = d.at ? at(r, d.at) : r;
            if (!Array.isArray(part)) return null;
            out.push(...part);
            if (part.length < per) return isObj(r) && Number(r.total_count) > out.length ? null : out;
          }
          return null;
        };
        const [checkRuns, statuses, reviews] = await Promise.all([get(ar.checkRuns), get(ar.statuses), get(ar.reviews)]);
        if (!checkRuns || !statuses || !reviews) return { ok: false as const, reason: 'the checks and reviews on the head commit could not be read whole' };
        return { rule: st.scope[ar.config], pr: cand, checkRuns, statuses, reviews };
      }
    : undefined;
  const tsArg = o.tool?.approvalTs;
  const ts = tsArg && st.args[tsArg] ? String(st.args[tsArg]) : null;
  const ap = await E.approve(call, `${sv.name}.${act}`, st.target, ts, refuse, autoRule, st.args);
  if (st.over) {
    E.release(ap);
    return refuse('the call is over');
  }
  o.note?.(ap);
  st.approval = { action: act, target: st.target, record: ap };
  return ap;
}

async function defaultBranch(o: Op, client: Client): Promise<string> {
  const p = o.sv.rules?.branch?.defaultBranch || '';
  const known = p.startsWith('fact.') ? o.st.facts[p.slice(5)] : undefined;
  if (known) return known;
  const d = o.sv.git?.defaultBranch;
  const path0 = d ? fill(o.st, d.path) : null;
  if (!d || !path0) return refuseIn(o.st)('the default branch is not known');
  return at(await client.request('GET', path0), d.at);
}

function gitTarget(o: Op) {
  const auth = o.sv.identity.auth;
  if (auth.kind !== 'github-app') return refuseIn(o.st)(`${o.sv.label} has no git transport`);
  return { repo: String(o.st.scope[auth.repo] || ''), webUrl: String(o.st.scope[auth.gitUrl] || '') };
}

/** The host names the session's folder by its real path, judged at the call. One that leads elsewhere by now was swapped. */
const realRoot = (cwd: string): string => { try { return fs.realpathSync(cwd); } catch { return ''; } };
const MOVED = 'the session\'s directory is not where the host gave it any more';

/** Push a branch from a checkout inside the session's directory: the core's rules, the core's token, the core's git. */
async function gitPush(o: Op, call: E.Call, client: Client, p: Record<string, any>) {
  const refuse = refuseIn(o.st);
  const { repo, webUrl } = gitTarget(o);
  const branch = String(p.branch ?? '');
  await defaultBranch(o, client);
  const v = check(o.st, { rule: 'branch' }, p.branch, 'branch', {});
  if (v) return refuse(v);
  const force = p.force === true;
  if (force && !(o.sv.git?.force && o.st.scope[o.sv.git.force] === true)) return refuse('force-push is off in the gatekeeper config');
  const cwd = call.caller.cwd || refuse('the host did not say where this session works');
  let root: string;
  let target: string;
  try {
    root = realRoot(cwd);
    target = fs.realpathSync(path.resolve(root, String(p.path || '.')));
  } catch {
    return refuse(`no such directory: ${String(p.path || '.')}`);
  }
  if (root !== cwd) return refuse(MOVED);
  if (!D.pathInside(target, root)) return refuse('the checkout must be inside the session\'s own directory');
  const mirror = S.mirrorDir(call.caller.session!);
  const own = { roots: [root, ...(call.caller.roots || [])], objects: call.caller.objects || [] };
  const sha = await GP.fetchFromSession(mirror, target, String(p.ref || 'HEAD'), branch, own);
  const token = await gitToken(o.sv, o.st.scope);
  const r = await GP.pushToRepo(mirror, { webUrl, repo, branch, token, force });
  if (!r.ok) throw new Error(`push rejected: ${r.detail}`);
  return { sha };
}

/** The one repo's source into the session's directory (fresh, or a bundle to refresh an existing checkout). */
async function gitCheckout(o: Op, call: E.Call, client: Client, p: Record<string, any>) {
  const refuse = refuseIn(o.st);
  const { repo, webUrl } = gitTarget(o);
  if (p.repo !== undefined && p.repo !== null && p.repo !== '' && String(p.repo).toLowerCase() !== repo.toLowerCase()) return refuse(`only the configured repo ${repo}, not ${String(p.repo)}`);
  const cwd = call.caller.cwd || refuse('the host did not say where this session works');
  if (realRoot(cwd) !== cwd) return refuse(MOVED);
  const rel = String(p.path || repo.split('/').pop() || 'repo');
  let where: { target: string; exists: boolean };
  try {
    where = CO.checkoutTarget(cwd, rel, D.pathInside);
  } catch (e) {
    return refuse((e as Error).message.includes('own directory') ? (e as Error).message : `no such parent directory for ${rel}`);
  }
  const token = await gitToken(o.sv, o.st.scope);
  await CO.fetchUpstream({ webUrl, repo, token });
  const ref = String(p.ref || '') || (await defaultBranch(o, client));
  const mirror = CO.upstreamMirror(repo);
  const r = await CO.resolveRef(mirror, ref);
  if (where.exists && fs.existsSync(path.join(where.target, '.git'))) {
    await CO.writeBundle(mirror, where.target, D.pathInside, cwd);
    return { repo, path: rel, refreshed: true, ref, sha: r.sha, next: CO.fetchCommand(rel) };
  }
  await CO.freshCheckout(mirror, { target: where.target, sha: r.sha, branch: r.branch, origin: CO.originUrl(webUrl, repo), root: cwd });
  return { repo, path: rel, created: true, ref, sha: r.sha, branch: r.branch };
}

// ---- the approval source: the core reads the incident thread through the service that provides it ----------------------

E.setApprovalSource((cfg) => {
  const sv = SERVICES.find((x) => x.approvalSource);
  if (!sv) return null;
  const src = sv.approvalSource!;
  const keys = src.keys;
  const scope = sectionOf(sv, cfg);
  const run = async (fn: 'readRoot' | 'readThread', params: unknown[], ts: string) => {
    const st = newState(sv, scope, {}, () => null);
    st.allowTs.add(ts);
    try {
      const out = await (src as any)[fn](makeCtx({ sv, cfg, call: null, st, note: null, tool: null }), ...params);
      if (st.violation) throw new Refusal(st.violation);
      return out;
    } catch (e) {
      return settle(st, e);
    }
  };
  return {
    config: { channel: String(scope[keys.channel] || ''), operators: scope[keys.operators] || [], threadOpeners: scope[keys.threadOpeners] || [], bindOnFirstUse: scope[keys.bindOnFirstUse] },
    readRoot: (channel, ts) => run('readRoot', [channel, ts], ts),
    readThread: (channel, ts, max) => run('readThread', [channel, ts, max], ts) as Promise<D.SlackMessage[]>,
    toOrigin: src.toOrigin,
    fromOrigin: src.fromOrigin,
  };
});

/** The tab's "Test": the service's own read-only identity check, through the same guard. */
export async function testIdentity(sv: Service, cfg: S.Config): Promise<unknown> {
  const st = newState(sv, sectionOf(sv, cfg), {}, () => null);
  try {
    const out = await sv.test(makeCtx({ sv, cfg, call: null, st, note: null, tool: null }));
    if (st.violation) throw new Refusal(st.violation);
    return out;
  } catch (e) {
    return settle(st, e);
  }
}

// ---- the tools --------------------------------------------------------------------------------------------------------

/** A service's tool behind the core's checks. */
export function wrap(sv: Service, t: ToolDef): Tool {
  const acts = actionsOf(sv, t.name);
  const single = acts.length === 1 ? acts[0] : null;
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    run: (a, ctx) => {
      const args = isObj(a) ? a : {};
      const audited = t.target ? String(args[t.target.arg] || '') : '';
      return E.gated(t.name, single ? `${sv.name}.${single}` : null, ctx, audited, async (call, deny, note) => {
        // ---- before: what the tool declares
        if (!single && !acts.some((x) => D.hasGrant(call.caller, `${sv.name}.${x}`).ok)) deny(`no ${sv.label} grant in the session's profile`);
        const scope = sectionOf(sv, call.cfg);
        for (const [k, missing, pattern] of t.needs || []) if (!scope[k] || (pattern && !new RegExp(pattern).test(String(scope[k])))) deny(missing);
        let target = audited;
        if (t.target?.int) {
          const raw = String(args[t.target.arg] ?? '');
          const n = Number(t.target.strip && raw.startsWith(t.target.strip) ? raw.slice(t.target.strip.length) : raw);
          if (!(Number.isInteger(n) && n > 0)) deny(t.target.invalid || `${t.target.arg} must be a positive number`);
          target = String(n);
        }
        if (t.inScope) {
          const is = t.inScope;
          const list = Array.isArray(scope[is.list]) ? scope[is.list].map(String) : [];
          if (!new RegExp(is.pattern).test(target)) deny(is.invalid);
          if (!list.length) deny(is.empty);
          if (!list.includes(target)) deny(is.outside.replace('{value}', target));
        }
        if (t.thread) {
          const b = await E.ensureBinding(call, args);
          if (t.thread === 'read') {
            if (!b) deny('no incident thread bound to this session — pass the alert thread\'s thread_ts, or an admin binds one');
            if (args.thread_ts && String(args.thread_ts) !== b!.thread_ts) deny(`only its own incident thread — thread ${String(args.thread_ts)} is not ${b!.thread_ts}`);
          } else {
            const v = D.checkSlackWrite(args, b);
            if (!v.ok) deny(v.reason);
          }
        }
        // ---- during: the service's code, every effect through the core
        const st = newState(sv, scope, args, () => E.bindingFor(call.caller), target);
        let out: unknown;
        let spent = false;
        try {
          try {
            out = await t.run(clone(args), makeCtx({ sv, cfg: call.cfg, call, st, note, tool: t }));
          } catch (e) {
            try {
              settle(st, e);
            } catch (x) {
              if (x instanceof Refusal) deny(x.message);
              throw x;
            }
          }
          // ---- after: a refusal anywhere refuses the call; an approver's word is used once, when the call is allowed
          if (st.violation) deny(st.violation);
          spent = true;
          return out;
        } finally {
          st.over = true;
          if (st.approval && (spent || st.acted)) E.consume(st.approval.record, `${sv.name}.${st.approval.action}`, st.approval.target, call.caller.session!);
          else if (st.approval) E.release(st.approval.record);
          st.approval = null; // a request the service's code did not wait for has none
        }
      });
    },
  };
}

/** Every service's tools, in the services' order. */
export const serviceTools = (services: Service[] = SERVICES): Tool[] => services.flatMap((sv) => sv.tools.map((t) => wrap(sv, t)));
