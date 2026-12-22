// The core's authenticated transport — the ONLY code that reads a bot credential. A service never sees one: it gets a
// client (clientFor) whose calls the core authenticates only after the request guard (guard.ts) matched them to an
// endpoint the service declares, under the API base URL configured for that service — so a buggy or hostile
// service can neither hand a token to another host nor call an endpoint (an admin one, another repo) it did not declare.
// Values never leave this process except in the Authorization header of the service they belong to (or, for git, in the
// env of the one git process — git-*.ts).
//
// Two kinds of identity (a service declares one, types.ts):
//   token       one credential in a header (`Bearer <v>`, or the bare value); an extra field marked `after-approval`
//               (e.g. a Sentry alert-rule token) is lent only to the endpoint that declares it, after its approval;
//   github-app  an App key → a short-lived installation token, narrowed by GitHub itself to the ONE configured repo;
//               or, without an App, a person's own token as it is. GitHub then narrows nothing: what keeps it to the one
//               repo is the guard below and the git transport, which only ever name that repo.
import crypto from 'node:crypto';
import { readIdentities, redact } from './store.ts';
import type { Service } from './types.ts';
import { checkRequest, checkResponse, type CallState } from './guard.ts';

type Fetch = typeof fetch;
let doFetch: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setFetch(f: Fetch | null): void {
  doFetch = f || ((...a) => fetch(...a));
}

export class ServiceError extends Error {
  status: number;
  constructor(service: string, status: number, msg: string) {
    super(`${service} ${status}: ${redact(msg).slice(0, 300)}`);
    this.status = status;
  }
}

async function call(service: string, url: string, init: RequestInit & { timeoutMs?: number }): Promise<any> {
  const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs || 30_000), redirect: 'follow' });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* text */ }
  if (!res.ok) throw new ServiceError(service, res.status, typeof body === 'object' && body ? body.message || body.detail || body.error || JSON.stringify(body) : String(text));
  return body;
}

// ---- GitHub App: a short-lived installation token, narrowed to the ONE repo -----------------------------------------

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export function appJwt(appId: string, pem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem);
  return `${head}.${body}.${b64url(sig)}`;
}

let ghToken: { key: string; token: string; exp: number } | null = null;

/** The installation token, scoped by GitHub itself to `repo` only (repositories: [name]); else the person's own token. */
async function githubAppToken(service: string, missing: string, apiUrl: string, repo: string): Promise<string> {
  const id = readIdentities()[service] || {};
  const app = id.appId && id.installationId && id.privateKey;
  // An App wins when both are there: its token is the narrower one
  if (!app && id.token) return String(id.token);
  if (!app) throw new ServiceError(service, 0, missing);
  const repoName = repo.split('/')[1];
  const key = `${id.appId}:${id.installationId}:${repo}`;
  if (ghToken && ghToken.key === key && ghToken.exp - Date.now() > 5 * 60_000) return ghToken.token;
  const r = await call(service, `${apiUrl}/app/installations/${encodeURIComponent(id.installationId)}/access_tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${appJwt(id.appId, id.privateKey)}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'arigami-gatekeeper' },
    // Narrowed to the one repo even if the app is installed on more; permissions are the app's own (keep them minimal).
    body: JSON.stringify({ repositories: [repoName] }),
  });
  ghToken = { key, token: String(r.token), exp: Date.parse(r.expires_at) || Date.now() + 30 * 60_000 };
  return ghToken.token;
}

// ---- the client a service gets ----------------------------------------------------------------------------------------

export interface RequestOpts {
  /** query parameters (null / undefined are left out) */
  query?: Record<string, unknown>;
  /** extra headers; a service can never set an authorization / cookie header */
  headers?: Record<string, string>;
  /** the body as text, not JSON (a log download) */
  raw?: boolean;
  timeoutMs?: number;
  /** a second credential of the identity (`use: "after-approval"`); lent only after the call's approval */
  credential?: string;
}

export interface ServiceClient {
  /** One authenticated call: `pathOrUrl` is a path under the configured base URL (or a full URL under it). */
  request(method: string, pathOrUrl: string, body?: unknown, opts?: RequestOpts): Promise<any>;
}

const FORBIDDEN_HEADERS = /^(authorization|proxy-authorization|cookie|x-api-key)$/i;

/**
 * Where a call may go: under the configured base URL, nowhere else. Checked on the URL as fetch will send it (dot
 * segments and their encodings resolved), so `/../`, `%2e%2e` or another host cannot step outside; the caller's own
 * spelling is what is sent.
 */
export function resolveUrl(base: string, pathOrUrl: string): string | null {
  const b = String(base || '').replace(/\/+$/, '');
  let bu: URL;
  try { bu = new URL(b); } catch { return null; }
  if (bu.protocol !== 'https:' && bu.protocol !== 'http:') return null;
  const p = String(pathOrUrl ?? '');
  let candidate: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) candidate = p;
  else if (!p) candidate = String(base);
  else if (p.startsWith('/') && !p.startsWith('//')) candidate = b + p;
  else if (p.startsWith('?')) candidate = b + p;
  else return null;
  let u: URL;
  try { u = new URL(candidate); } catch { return null; }
  const root = bu.pathname.replace(/\/+$/, '');
  if (u.origin !== bu.origin || u.username || u.password) return null;
  if (!(u.pathname === root || u.pathname === root + '/' || u.pathname.startsWith(root + '/'))) return null;
  if (u.pathname !== new URL(candidate.replace(/%2e/gi, '.')).pathname) return null; // an encoded dot segment
  return candidate;
}

/** A request the guard refused: the call is refused (st.violation), whatever the service does with this error. */
export class GuardDenied extends Error {}

/**
 * The client for one service's calls. `scope` is the service's own config section (its base URL and, for a GitHub App,
 * its one repo); `st` is the call's guard state (guard.ts): every request must match a declared endpoint and its
 * constraints before a credential is attached, and every response is verified before the service sees it.
 */
export function clientFor(spec: Service, scope: Record<string, any>, st: CallState): ServiceClient {
  const svc = spec.name;
  const auth = spec.identity.auth;
  const refuse = (reason: string): never => {
    st.violation ||= reason;
    throw new GuardDenied(reason);
  };
  const authHeader = async (credential?: string): Promise<string> => {
    if (auth.kind === 'github-app') {
      if (credential) throw new ServiceError(svc, 0, `no credential "${credential}" for a GitHub App identity`);
      return `Bearer ${await githubAppToken(svc, spec.identity.missing, String(scope[auth.baseUrl] || ''), String(scope[auth.repo] || ''))}`;
    }
    const key = credential || auth.field;
    if (!spec.identity.fields.includes(key) || (credential && !spec.identity.afterApproval?.[key])) throw new ServiceError(svc, 0, `no credential "${key}" in the ${spec.label} identity`);
    const v = readIdentities()[svc]?.[key];
    if (!v) throw new ServiceError(svc, 0, credential ? spec.identity.afterApproval![key] : spec.identity.missing);
    return auth.scheme ? `${auth.scheme} ${v}` : String(v);
  };
  return {
    async request(method, pathOrUrl, body, o = {}) {
      const base = String(scope[auth.baseUrl] || '');
      const url0 = resolveUrl(base, pathOrUrl);
      if (!url0) return refuse(`${spec.label} service: ${String(pathOrUrl).slice(0, 120)} is not under the configured ${spec.label} API`);
      const u = new URL(url0);
      if (o.query) for (const [k, v] of Object.entries(o.query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      const root = new URL(base.replace(/\/+$/, '')).pathname.replace(/\/+$/, '');
      const rel = u.pathname.slice(root.length);
      const query = Object.fromEntries(u.searchParams);
      const parsedBody = typeof body === 'string' ? (() => { try { return JSON.parse(body); } catch { return body; } })() : body;
      const g = checkRequest(st, method, rel, query, parsedBody);
      if (!g.ok) return refuse(g.reason);
      if (o.credential) {
        const lent = g.matched.some((m) => m.ep.credential === o.credential && m.ep.approval && st.approval?.action === m.ep.approval.action);
        if (!lent) return refuse(`${spec.label} service: the ${o.credential} credential is lent only to the endpoint that declares it, after its approval`);
      }
      const url = o.query ? u.toString() : url0;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(o.headers || {})) if (!FORBIDDEN_HEADERS.test(k)) headers[k] = String(v);
      if (body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
      headers.authorization = await authHeader(o.credential);
      const init = { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) };
      let resp: any;
      const approved = g.matched.some((m) => m.ep.approval && st.approval?.action === m.ep.approval.action);
      const acted = st.acted;
      if (approved) st.acted = true;
      try {
        if (o.raw) {
          const res = await doFetch(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(o.timeoutMs || 60_000) });
          if (!res.ok) throw new ServiceError(svc, res.status, await res.text());
          resp = await res.text();
        } else resp = await call(svc, url, { ...init, timeoutMs: o.timeoutMs });
      } catch (e) {
        // a 4xx is the service's own no; a lost answer or a 5xx may have done it
        if (approved && e instanceof ServiceError && e.status >= 400 && e.status < 500) st.acted = acted;
        throw e;
      }
      const r = checkResponse(st, g.matched, resp);
      if (r) return refuse(r);
      return resp;
    },
  };
}

/** github-app only: the installation token for git transport (git-push.ts / git-checkout.ts run git with it). */
export function gitToken(spec: Service, scope: Record<string, any>): Promise<string> {
  const auth = spec.identity.auth;
  if (auth.kind !== 'github-app') return Promise.reject(new ServiceError(spec.name, 0, 'git transport needs a github-app identity'));
  return githubAppToken(spec.name, spec.identity.missing, String(scope[auth.baseUrl] || ''), String(scope[auth.repo] || ''));
}
