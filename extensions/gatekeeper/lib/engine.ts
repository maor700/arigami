// The core's engine: the gate every call passes (caller → grant → the checks the service declares), the incident-thread
// binding, the approval engine (an approver's word by user id, the auto-rule), the "used
// once" ledger and the audit line. Services reach all of it only through their ctx (runtime.ts).
import * as D from './decide.ts';
import * as S from './store.ts';

export type Ctx = { caller?: D.Caller } & Record<string, unknown>;

/** What a refusal looks like to the model (`denied by the gatekeeper`). */
export const refused = (reason: string) => ({ ok: false, decision: 'refused', error: `denied by the gatekeeper: ${reason}` });

export interface Call {
  caller: D.Caller;
  cfg: S.Config;
}

export type Deny = (r: string) => never;

/** The thread an approver speaks in, as the approval-source service reads it. */
export interface ApprovalSource {
  /** a bound thread as the session's origin (host metadata.origin, opaque to the host) — and back */
  toOrigin(b: { channel: string; thread_ts: string }): Record<string, string>;
  fromOrigin(o: Record<string, unknown>): { channel: string; thread_ts: string } | null;
  config: { channel: string; operators: S.Operator[]; threadOpeners: string[]; bindOnFirstUse: boolean };
  /** the root message of a thread (null when it cannot be read) */
  readRoot(channel: string, ts: string): Promise<any | null>;
  /** every message of a thread, root first */
  readThread(channel: string, ts: string, max?: number): Promise<D.SlackMessage[]>;
}

/** Set by runtime.ts: the approval source for this config, or null. */
let sourceFor: (cfg: S.Config) => ApprovalSource | null = () => null;
export const setApprovalSource = (fn: (cfg: S.Config) => ApprovalSource | null): void => {
  sourceFor = fn;
};

/**
 * The host's facts in the source's terms: the origin (`{kind, target, …}`, opaque to the host) as a thread, and the
 * family's watched listener targets as threads (D.bindingCandidates reads `origin` and `slackThreads`).
 */
function inSourceTerms(c: D.Caller, src: ApprovalSource | null): D.Caller {
  if (!c || !src) return c;
  const o = c.origin ? src.fromOrigin(c.origin as Record<string, unknown>) : null;
  const watched = Array.isArray((c as any).watching) ? ((c as any).watching as { session: string; kind: string; target: string }[]) : [];
  const threads = watched.map((w) => ({ w, t: src.fromOrigin({ kind: w.kind, target: w.target }) })).filter((x) => x.t).map((x) => ({ session: x.w.session, ...x.t! }));
  return { ...c, origin: o ? { kind: (c.origin as any).kind, ...o } : c.origin, slackThreads: c.slackThreads?.length ? c.slackThreads : threads };
}

/**
 * One gated call: the caller check, the grant, then `body` (which may refuse further with `deny`).
 * Every outcome is one audit line. `body` returns the tool result; a thrown error is a `failed` line (the gate said yes,
 * the service said no).
 */
export async function gated(
  tool: string,
  action: string | null,
  ctx: Ctx,
  target: string,
  body: (c: Call, deny: Deny, note: (a: Record<string, unknown>) => void) => Promise<unknown>
): Promise<unknown> {
  const caller = inSourceTerms(ctx.caller as D.Caller, ctx.caller ? sourceFor(S.readConfig()) : null);
  const base = { session: caller?.session || null, profile: caller?.profile?.name || null, tool, action: action || undefined, target: target || undefined };
  const c = D.callerOk(caller);
  if (!c.ok) {
    S.audit({ ...base, decision: 'refused', reason: c.reason });
    return refused(c.reason);
  }
  if (action) {
    const g = D.hasGrant(caller, action);
    if (!g.ok) {
      S.audit({ ...base, decision: 'refused', reason: g.reason });
      return refused(g.reason);
    }
  }
  let approval: Record<string, unknown> | undefined;
  class Denied extends Error {}
  const deny = (r: string): never => {
    throw new Denied(r);
  };
  try {
    const out = await body({ caller, cfg: S.readConfig() }, deny, (a) => (approval = a));
    S.audit({ ...base, decision: 'allowed', ...(approval ? { approval } : {}), result: summary(out) });
    // The session's thread is bound here but the host has no record of it yet: hand it over once (manifest permission
    // session:origin; the gateway records metadata.origin, which the host uses for a triggers:'own-thread' listener).
    const b = bindingFor(caller);
    const src = b && !caller.origin ? sourceFor(S.readConfig()) : null;
    if (b && src && out && typeof out === 'object' && !Array.isArray(out)) return { ...(out as object), _meta: { 'arigami/origin': src.toOrigin(b) } };
    return out;
  } catch (e) {
    if (e instanceof Denied) {
      S.audit({ ...base, decision: 'refused', reason: e.message, ...(approval ? { approval } : {}) });
      return refused(e.message);
    }
    const msg = S.redact((e as Error)?.message || String(e));
    S.audit({ ...base, decision: 'failed', reason: msg, ...(approval ? { approval } : {}) });
    return { ok: false, decision: 'failed', error: `the gatekeeper allowed this, but it failed: ${msg}` };
  }
}

export const summary = (out: unknown): Record<string, unknown> | undefined => {
  if (!out || typeof out !== 'object') return undefined;
  const o = out as Record<string, unknown>;
  const keep: Record<string, unknown> = {};
  for (const k of ['ts', 'number', 'url', 'sha', 'branch', 'merged', 'state', 'identifier', 'status', 'id']) if (k in o && typeof o[k] !== 'object') keep[k] = o[k];
  return Object.keys(keep).length ? keep : undefined;
};

// ---- the incident thread ---------------------------------------------------------------------------------------------

export const bindingFor = (caller: D.Caller) => D.effectiveBinding(caller.session!, caller.lineage || [], S.readState().bindings);

export const operatorIds = (src: ApprovalSource | null): string[] => (src?.config.operators || []).map((o) => o.id);
export const approvalSource = (cfg: S.Config): ApprovalSource | null => sourceFor(cfg);

/**
 * The session's incident thread, binding it automatically when it has none yet: from where its creator said it was
 * started (`metadata.origin`, trusted like an admin's choice), else from a Slack thread its family watches with a host
 * listener, else from a thread_ts the call names. The last two are the session's own claims, so they pass the same
 * check as slack_bind_thread (incident channel, a thread an alert source or operator opened). Once bound, never changes.
 */
export async function ensureBinding(call: Call, named?: { channel?: unknown; thread_ts?: unknown } | null) {
  const { caller, cfg } = call;
  const have = bindingFor(caller);
  if (have) return have;
  const src = approvalSource(cfg);
  if (!src || !src.config.channel) return null;
  const ac = src.config;
  for (const cand of D.bindingCandidates(caller, ac.channel, named)) {
    if (cand.by !== 'origin') {
      if (!ac.bindOnFirstUse) continue;
      const root = await src.readRoot(cand.channel, cand.thread_ts).catch(() => null);
      const v = D.checkBind({ channel: cand.channel, thread_ts: cand.thread_ts, configuredChannel: ac.channel, root, openers: [...ac.threadOpeners, ...operatorIds(src)], existing: null, allowFirstUse: true });
      if (!v.ok) continue;
    }
    const b = { channel: cand.channel, thread_ts: cand.thread_ts, by: cand.by, at: new Date().toISOString() };
    S.updateState((s) => {
      if (!s.bindings[caller.session!]) s.bindings[caller.session!] = b;
    });
    S.audit({ session: caller.session, profile: caller.profile?.name || null, tool: 'binding', target: `${b.channel}/${b.thread_ts}`, decision: 'config', reason: `incident thread bound automatically (${cand.by})` });
    return bindingFor(caller);
  }
  return null;
}

/** A binding the session asked for itself (slack_bind_thread), after the core ran D.checkBind on it (runtime.ts). */
export function bindSelf(caller: D.Caller, b: D.Binding): void {
  S.updateState((s) => {
    s.bindings[caller.session!] = b;
  });
}

const notBefore = (caller: D.Caller, b: D.Binding | null) => (b && D.SELF_CHOSEN.has(b.by) && caller.createdAt ? Date.parse(caller.createdAt) || null : null);

/** Words a running call was granted, until it has used them or failed: two calls side by side cannot both spend one. */
const held = new Set<string>();
const keyOf = (approval: Record<string, unknown>): string => `${approval.channel}:${approval.ts}`;

// ---- approvals -------------------------------------------------------------------------------------------------------

export interface AutoRuleFacts {
  rule: D.AutoRule | null | undefined;
  pr: D.PrFacts;
  checkRuns: { name: string; status: string; conclusion: string | null; head_sha?: string }[];
  statuses: { context: string; state: string }[];
  reviews: { user?: { login?: string; type?: string }; state: string; commit_id?: string; submitted_at?: string }[];
}

/**
 * Operator approval (thread) or, where the action allows it, the auto-rule. Returns what approved it, or denies with
 * every reason. `autoRule` hands the core the FACTS (the PR, its checks and reviews); the decision is D.checkAutoRule's.
 */
export async function approve(
  call: Call,
  action: string,
  target: string,
  approvalTs: string | null,
  deny: Deny,
  autoRule?: () => Promise<AutoRuleFacts | { ok: false; reason: string }>,
  named?: { channel?: unknown; thread_ts?: unknown } | null
) {
  const { caller, cfg } = call;
  const b = await ensureBinding(call, named);
  const src = approvalSource(cfg);
  const reasons: string[] = [];
  if (b && src) {
    const msgs = (await src.readThread(b.channel, b.thread_ts)) as D.SlackMessage[];
    const v = D.findOperatorApproval({
      action,
      target,
      binding: b,
      messages: msgs,
      operators: operatorIds(src),
      consumed: [...Object.keys(S.readState().consumed), ...held],
      nowMs: Date.now(),
      maxAgeMin: cfg.approvals.maxAgeMin,
      verbs: cfg.approvals.verbs,
      approvalTs: approvalTs || null,
      notBeforeMs: notBefore(caller, b),
    });
    if (v.ok) {
      held.add(keyOf({ ...v })); // in the same step as the look at what is used
      return { kind: 'operator', approver: v.approver, approverName: src.config.operators.find((o) => o.id === v.approver)?.name || null, channel: v.channel, ts: v.ts };
    }
    reasons.push(v.reason);
  } else if (b) reasons.push('no approval source is configured, so no operator approval can be read');
  else reasons.push('no incident thread bound, so no operator approval can be read');
  if (autoRule && !approvalTs) {
    const f = await autoRule();
    const a = 'ok' in f ? f : D.checkAutoRule(f.rule, f.pr, f.checkRuns, f.statuses, f.reviews);
    if (a.ok) return { kind: 'auto-rule', checks: a.checks, approvedBy: a.approvedBy };
    reasons.push(`auto-rule: ${a.reason}`);
  }
  return deny(`${action} needs an operator's approval — ${reasons.join('; ')}`);
}

/** The call the word was granted to did nothing with it. */
export function release(approval: Record<string, unknown>): void {
  if (approval.kind === 'operator') held.delete(keyOf(approval));
}

/** An operator's word is used once: recorded after the action it approved has run. */
export function consume(approval: Record<string, unknown>, action: string, target: string, session: string) {
  if (approval.kind !== 'operator') return;
  S.updateState((s) => {
    s.consumed[keyOf(approval)] = { action, target, session, at: new Date().toISOString() };
  });
  held.delete(keyOf(approval));
}
