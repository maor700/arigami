// The core's request guard. Every request a service makes passes here BEFORE the core attaches a credential, and every
// response passes here before the service sees it:
//
//   - the request must match one of the service's DECLARED endpoints (`endpoints`: method + path template, static and
//     reviewable). `{repo}` / `{org}` / `{channel}`… in a template are the configured scope values, so a
//     path to another repo or org matches nothing; `{n:int}` / `{x:id}` capture a variable segment.
//   - its variables, query and body meet the endpoint's declared constraints — equal to the configured scope or the
//     session's bound thread, a target this call has VERIFIED (a response the core checked), an approval this call was
//     granted, a core rule (no broadcast, an allowed branch, the incident thread). `strict` = no undeclared keys.
//   - a GraphQL request names only declared root fields, with only $variables as their arguments (no inline values).
//   - a response marked `verify` is checked by the core (the PR is in the one repo, the issue in the project, the
//     ticket in the team) and recorded as verified for the rest of the call; `learn` records facts (default branch…).
//
// A refusal here ends the call as refused whatever the service does with the error (runtime.ts).
import * as D from './decide.ts';
import type { Service, Constraint, Endpoint } from './types.ts';

export interface CallState {
  spec: Service;
  scope: Record<string, any>;
  args: Record<string, any>;
  /** the session's effective incident thread, read when needed */
  binding: () => D.Binding | null;
  /** the call's resolved target (the declared resolver) */
  target: string;
  /** responses the core verified, by kind and key */
  verified: Record<string, Record<string, any>>;
  facts: Record<string, any>;
  /** the approval this call was granted (action without the service prefix) */
  approval: { action: string; target: string; record: Record<string, unknown> } | null;
  /** the approved request was sent, and the service did not plainly refuse it: the word is spent, whatever the call ends with */
  acted?: boolean;
  /** the approval being asked for: asked once in a call */
  approving?: Promise<Record<string, unknown>>;
  /** the call is over: nothing is granted to it any more */
  over?: boolean;
  /** thread ts the core itself asked to read (the approval source) */
  allowTs: Set<string>;
  /** the first refusal; once set, the call is refused */
  violation: string | null;
}

export const newState = (spec: Service, scope: Record<string, any>, args: Record<string, any>, binding: () => D.Binding | null, target = ''): CallState => ({
  spec, scope, args, binding, target, verified: {}, facts: {}, approval: null, allowTs: new Set(), violation: null,
});

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** a.b.c / a.b[].c (a list of values) in an object */
export function at(obj: unknown, p: string): any {
  if (!p) return obj;
  let cur: any = obj;
  const parts = p.split('.');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg.endsWith('[]')) {
      const list = cur?.[seg.slice(0, -2)];
      if (!Array.isArray(list)) return undefined;
      const rest = parts.slice(i + 1).join('.');
      return list.map((x) => at(x, rest));
    }
    cur = cur == null ? undefined : cur[seg];
  }
  return cur;
}

/** A reference in a declaration: scope.X, binding.channel, fact.X, var.X, args.X, target, approved.X (the verified record of the approval's target). */
function ref(st: CallState, r: string, vars: Record<string, string>): any {
  const [head, ...rest] = r.split('.');
  const p = rest.join('.');
  if (head === 'scope') return at(st.scope, p);
  if (head === 'binding') return at(st.binding(), p);
  if (head === 'fact') return at(st.facts, p);
  if (head === 'var') return vars[p];
  if (head === 'args') return at(st.args, p);
  if (head === 'target') return st.target;
  if (head === 'approval') return p === 'target' ? st.approval?.target : undefined;
  if (head === 'approved') {
    const k = approvalKind(st);
    return k && st.approval ? at(st.verified[k]?.[st.approval.target], p) : undefined;
  }
  if (head === 'candidate') {
    for (const m of Object.values(st.verified)) if (m[st.target]) return at(m[st.target], p);
    return undefined;
  }
  return undefined;
}
/** The kind of record an approved action is about (the endpoint that needs the approval says it). */
export const approvalKind = (st: CallState): string | null => {
  for (const ep of st.spec.endpoints) if (ep.approval?.action === st.approval?.action && ep.approval?.kind) return ep.approval.kind;
  return null;
};

const same = (a: unknown, b: unknown) => (a === null || a === undefined || b === null || b === undefined ? a === b : typeof a === 'object' || typeof b === 'object' ? JSON.stringify(a) === JSON.stringify(b) : String(a) === String(b));

/** One value against one declared constraint; a reason, or null when it holds. */
export function check(st: CallState, c: Constraint, v: unknown, where: string, vars: Record<string, string>): string | null {
  const absent = v === undefined || v === null || v === '';
  if (absent && c.optional && !(c.requiredIf && ref(st, c.requiredIf, vars))) return null;
  if (c.eq !== undefined && !same(v, ref(st, c.eq, vars))) return `${where} must be ${c.eq}`;
  if (c.eqAny && !c.eqAny.some((r) => same(v, ref(st, r, vars)))) return `${where} must be one of ${c.eqAny.join(', ')}`;
  if (c.in !== undefined) {
    const list = ref(st, c.in, vars);
    if (!Array.isArray(list) || !list.map(String).includes(String(v))) return `${where} is not in ${c.in}`;
  }
  if (c.oneOf && !c.oneOf.some((x) => same(v, x))) return `${where} must be one of ${c.oneOf.join(', ')}`;
  if (c.const !== undefined && v !== c.const) return `${where} must be ${JSON.stringify(c.const)}`;
  if (c.verified && !(st.verified[c.verified] && String(v) in st.verified[c.verified])) return `${where} is not a ${c.verified} this call read and verified`;
  if (c.learned) {
    const list = st.facts[c.learned];
    if (!Array.isArray(list) || !list.map(String).includes(String(v))) return `${where} is not one of the learned ${c.learned}`;
  }
  if (c.keys && isObj(v)) {
    const extra = Object.keys(v).filter((k) => !c.keys!.includes(k));
    if (extra.length) return `${where} may not set ${extra.join(', ')}`;
  }
  if (c.rule) {
    const r = rule(st, c.rule, v, vars);
    if (r) return r;
  }
  return null;
}

/** The core's rules an endpoint may name. Their reasons are the ones the gatekeeper always gave. */
function rule(st: CallState, name: string, v: unknown, vars: Record<string, string>): string | null {
  if (name === 'no-broadcast') {
    const b = st.binding();
    const r = D.checkSlackWrite({ text: v }, b);
    return r.ok ? null : r.reason;
  }
  if (name === 'slack-image-blocks') {
    const r = D.checkSlackImageBlocks(v, st.binding());
    return r.ok ? null : r.reason;
  }
  if (name === 'incident-thread') {
    const b = st.binding();
    return (b && String(v) === b.thread_ts) || st.allowTs.has(String(v)) ? null : `thread ${String(v)} is not this session's incident thread`;
  }
  if (name === 'branch') {
    const p = (st.spec.rules || {}).branch || {};
    const r = D.checkBranch(v, { defaultBranch: ref(st, p.defaultBranch || '', vars), protectedBranches: ref(st, p.protectedBranches || '', vars), branchPattern: ref(st, p.branchPattern || '', vars) });
    return r.ok ? null : r.reason;
  }
  return `unknown rule ${name}`;
}

/** A path template → a regex over the request path (relative to the base URL), and its variable names. */
function compile(st: CallState, template: string): { re: RegExp; names: string[] } | null {
  const names: string[] = [];
  let src = '';
  let last = 0;
  for (const m of template.matchAll(/\{([A-Za-z_][\w.]*)(?::(int|id))?\}/g)) {
    src += esc(template.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[2]) {
      names.push(m[1]);
      src += m[2] === 'int' ? '(\\d{1,15})' : '([A-Za-z0-9_-]{1,80})';
    } else {
      const v = at(st.scope, m[1]);
      if (typeof v !== 'string' || !v) return null; // an unset scope value matches nothing
      src += esc(v);
    }
  }
  src += esc(template.slice(last));
  return { re: new RegExp(`^${src}$`), names };
}

/** The root fields of a GraphQL document, with their argument text — or a reason it is not one we accept. */
export function graphqlRoots(q: string): { op: string; roots: { name: string; args: string }[] } | { error: string } {
  const s = String(q || '');
  const m = s.match(/^\s*(query|mutation)\b[^{]*\{/);
  if (!m) return { error: 'not a single GraphQL query or mutation' };
  const roots: { name: string; args: string }[] = [];
  let i = m[0].length;
  let depth = 1;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (ch === '}') { depth--; i++; continue; }
    if (ch === '{') { depth++; i++; continue; }
    if (depth === 1 && /[A-Za-z_]/.test(ch)) {
      const name = s.slice(i).match(/^[A-Za-z_]\w*/)![0];
      i += name.length;
      let args = '';
      const ws = s.slice(i).match(/^\s*/)![0];
      if (s[i + ws.length] === '(') {
        let j = i + ws.length + 1;
        let pd = 1;
        while (j < s.length && pd > 0) { if (s[j] === '(') pd++; else if (s[j] === ')') pd--; j++; }
        args = s.slice(i + ws.length + 1, j - 1);
        i = j;
      }
      roots.push({ name, args });
      continue;
    }
    if (depth > 1 && ch === '(') { // a nested field's arguments: skip
      let pd = 1;
      i++;
      while (i < s.length && pd > 0) { if (s[i] === '(') pd++; else if (s[i] === ')') pd--; i++; }
      continue;
    }
    i++;
  }
  if (depth !== 0) return { error: 'unbalanced GraphQL document' };
  if (s.slice(i).trim()) return { error: 'more than one GraphQL operation' };
  return { op: m[1], roots };
}
const ARG_ONLY_VARS = (args: string) => !args.replace(/\$\w+/g, '').replace(/\w+\s*:/g, '').replace(/[\s{},[\]]/g, '');

export interface Matched { ep: Endpoint; vars: Record<string, string> }

/** Check one outgoing request. Returns the endpoint(s) it matched, or the reason it is refused. */
export function checkRequest(st: CallState, method: string, rel: string, query: Record<string, string>, body: any): { ok: true; matched: Matched[] } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason: `${st.spec.label} service: ${reason}` });
  const cands = st.spec.endpoints.filter((e) => e.method === method.toUpperCase());
  const hits: Matched[] = [];
  for (const ep of cands) {
    const c = compile(st, ep.path);
    if (!c) continue;
    const m = rel.match(c.re);
    if (!m) continue;
    hits.push({ ep, vars: Object.fromEntries(c.names.map((n, i) => [n, m[i + 1]])) });
  }
  if (!hits.length) return no(`${method.toUpperCase()} ${rel || '/'} is not an endpoint it declares`);
  // GraphQL: every root field declared, only $variables as arguments
  let matched: Matched[];
  if (hits.some((h) => h.ep.graphql)) {
    const g = graphqlRoots(body?.query);
    if ('error' in g) return no(g.error);
    matched = [];
    for (const r of g.roots) {
      const h = hits.find((x) => x.ep.graphql === r.name);
      if (!h) return no(`GraphQL field ${r.name} is not one it declares`);
      if (!ARG_ONLY_VARS(r.args)) return no(`GraphQL field ${r.name} takes inline values — only $variables`);
      for (const v of r.args.match(/\$\w+/g) || []) {
        const name = v.slice(1);
        if (!Object.keys(h.ep.body || {}).some((k) => k === `variables.${name}` || k.startsWith(`variables.${name}.`))) return no(`GraphQL variable $${name} of ${r.name} has no declared constraint`);
      }
      matched.push(h);
    }
    if (!matched.length) return no('an empty GraphQL document');
  } else {
    if (hits.length > 1) hits.sort((a, b) => b.ep.path.length - a.ep.path.length);
    matched = [hits[0]];
  }
  for (const { ep, vars } of matched) {
    if (ep.approval) {
      if (!st.approval || st.approval.action !== ep.approval.action) return no(`${st.spec.name}.${ep.approval.action} was not approved in this call`);
    }
    // a constraint's own reason is the gatekeeper's usual text (the default branch, a broadcast…): no prefix
    const bad = (reason: string) => ({ ok: false as const, reason });
    for (const [k, c] of Object.entries(ep.vars || {})) { const r = check(st, c, vars[k], k, vars); if (r) return bad(r); }
    for (const [k, c] of Object.entries(ep.query || {})) { const r = check(st, c, query[k], `query ${k}`, vars); if (r) return bad(r); }
    if (ep.strict && ep.query) for (const k of Object.keys(query)) if (!(k in ep.query)) return no(`query ${k} is not declared`);
    for (const [k, c] of Object.entries(ep.body || {})) { const r = check(st, c, at(body, k), k, vars); if (r) return bad(r); }
    if (ep.strict && ep.body && isObj(body)) for (const k of Object.keys(body)) if (!Object.keys(ep.body).some((d) => d === k || d.startsWith(k + '.'))) return no(`body ${k} is not declared`);
  }
  return { ok: true, matched };
}

/** After the response: verify what must be verified (a reason when it is out of scope), learn what is declared. */
export function checkResponse(st: CallState, matched: Matched[], resp: any): string | null {
  for (const { ep } of matched) {
    if (ep.verify) {
      const obj = at(resp, ep.verify.at || '');
      const r = ep.verify.check === 'match' ? matchCheck(st, ep.verify, obj) : verify(st, ep.verify.check, obj);
      if (r) return r;
      const key = String(at(obj, ep.verify.key || 'id') ?? '');
      (st.verified[ep.verify.kind] ||= {})[key] = obj;
    }
    for (const [name, p] of Object.entries(ep.learn || {})) st.facts[name] = at(resp, p);
  }
  return null;
}

/** A declared check: the response's fields equal the given refs (scope.X …). */
function matchCheck(st: CallState, v: NonNullable<Endpoint['verify']>, obj: any): string | null {
  if (!obj || typeof obj !== 'object') return v.none || 'no such record';
  for (const [field, r] of Object.entries(v.match || {})) if (!same(at(obj, field), ref(st, r, {}))) return v.outside || `${field} is not ${r}`;
  return null;
}

/** The core's scope checks on a response (decide.ts). */
function verify(st: CallState, check: string, obj: any): string | null {
  const s = st.scope;
  const r =
    check === 'github-pr' ? D.prInScope(obj, s.repo)
    : check === 'sentry-issue' ? D.sentryIssueInScope(obj, s)
    : check === 'linear-issue' ? D.linearInScope(obj, s)
    : { ok: false as const, reason: `unknown check ${check}` };
  return r.ok ? null : r.reason;
}

/** `{repo}` / `{candidate.head.sha}` / `{target}` in a declared path the CORE requests (the auto-rule's facts). */
export function fill(st: CallState, template: string): string | null {
  let bad = false;
  const out = template.replace(/\{([A-Za-z_][\w.]*)\}/g, (_m, r: string) => {
    const v = r.includes('.') && !r.startsWith('scope.') ? ref(st, r, {}) : r === 'target' ? st.target : at(st.scope, r.replace(/^scope\./, ''));
    if (v === undefined || v === null || v === '') bad = true;
    return encodeURIComponent(String(v ?? '')).replace(/%2F/gi, '/');
  });
  return bad ? null : out;
}
