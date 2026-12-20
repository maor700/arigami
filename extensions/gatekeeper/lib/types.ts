// What a service (services/<name>/index.ts) declares to the gatekeeper core. A service translates an action the core
// has already allowed into API calls; it never touches a credential and enforces nothing. The core enforces from
// these declarations: the grant (actions), the target and the scope (tools), every request (endpoints), approvals.

/** A constraint on one value of a request (guard.ts). Refs: scope.X, binding.X, fact.X, var.X, args.X, approval.target, approved.X. */
export interface Constraint {
  eq?: string;
  in?: string;
  oneOf?: unknown[];
  const?: unknown;
  /** a target of this kind the core verified earlier in the call */
  verified?: string;
  /** one of the values the core learned earlier in the call */
  learned?: string;
  /** the object has no keys but these */
  keys?: string[];
  /** a core rule: no-broadcast (no mass mention, in the bound thread), slack-image-blocks (a section + https images only), incident-thread, branch (not default/protected) */
  rule?: 'no-broadcast' | 'slack-image-blocks' | 'incident-thread' | 'branch';
  optional?: boolean;
  requiredIf?: string;
}

/** One request a service may make: everything else is refused before a credential is attached. */
export interface Endpoint {
  method: string;
  /** under the configured base URL; `{scopeKey}` = the configured value, `{name:int}` / `{name:id}` = a variable */
  path: string;
  /** a GraphQL root field (every root field of a document must be declared; arguments only $variables) */
  graphql?: string;
  vars?: Record<string, Constraint>;
  query?: Record<string, Constraint>;
  body?: Record<string, Constraint>;
  /** no undeclared query / body keys */
  strict?: boolean;
  /** only after the call was approved for this action (kind: what the approved target is) */
  approval?: { action: string; kind?: string };
  /** the core checks the response (or its part `at`) is in scope and records it as a verified `kind` */
  verify?: { check: 'github-pr' | 'sentry-issue' | 'linear-issue'; kind: string; at?: string; key?: string };
  /** facts the core keeps from the response: name → path */
  learn?: Record<string, string>;
  /** the second credential (an after-approval identity field) this endpoint gets, after its approval */
  credential?: string;
}

/** A tool: what the core checks before it runs (target, needs, inScope, thread), then the service's API calls. */
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** the audit target: String(args[arg] || ''); int: a positive integer (strip a prefix; `invalid` = the refusal) */
  target?: { arg: string; int?: boolean; strip?: string; invalid?: string };
  /** scope keys that must be set: [key, refusal, pattern?] */
  needs?: [string, string, string?][];
  /** the target must be in this scope list (texts = the refusals; {value} = the target) */
  inScope?: { list: string; pattern: string; invalid: string; empty: string; outside: string };
  /** the session's incident thread: read = bound and only that one; write = also no other channel/thread, no broadcast */
  thread?: 'read' | 'write';
  /** which arg names the approver's message for an action that needs an approval */
  approvalTs?: string;
  run(args: any, ctx: any): Promise<unknown>;
}

export interface ActionDef {
  label: string;
  tools: string[];
  /** operator: the words an approver must say; autoRule: CI green + an approving review may approve instead */
  approval?: { operator: string[]; autoRule?: boolean };
  /** the status sentence's name for it ("merge", "alert-rule changes") */
  noun?: string;
}

export interface Service {
  name: string;
  label: string;
  identity: {
    /** credential fields the tab asks for; pem: must be a PEM key; afterApproval: lent only to an approved endpoint */
    fields: string[];
    pem?: string;
    afterApproval?: Record<string, string>;
    missing: string;
    /** token: one field in a header ("Bearer <v>" or the bare value); github-app: an App key → a token for the one repo */
    auth: { kind: 'token'; field: string; scheme: string; baseUrl: string } | { kind: 'github-app'; baseUrl: string; gitUrl: string; repo: string };
  };
  defaults: Record<string, unknown>;
  actions: Record<string, ActionDef>;
  tools: ToolDef[];
  endpoints: Endpoint[];
  /** parameters of the core rules its endpoints name (rule "branch": defaultBranch / protectedBranches / branchPattern refs) */
  rules?: Record<string, Record<string, string>>;
  /** the auto-rule's facts, read by the CORE through declared endpoints */
  autoRule?: Record<string, { config: string; offReason: string; checkRuns: { path: string; at?: string }; statuses: { path: string; at?: string }; reviews: { path: string; at?: string } }>;
  /** github-app: git transport — the scope key allowing force-push, where the default branch is read */
  git?: { force: string; defaultBranch: { path: string; at: string } };
  /** the tab's "Save": this service's config section, checked field by field (throw to refuse) */
  cleanScope(input: Record<string, any>, current: Record<string, any>): Record<string, any>;
  /** gatekeeper_status: what it shows of the scope, and its part of the approvals sentence */
  status(scope: Record<string, any>): Record<string, unknown>;
  approvalNote?(scope: Record<string, any>): string;
  /** the tab's read-only identity check */
  test(ctx: any): Promise<Record<string, unknown>>;
  /** the service an approver speaks in: where the incident thread is, who may approve, and how to read it */
  approvalSource?: {
    keys: { channel: string; operators: string; threadOpeners: string; bindOnFirstUse: string };
    readRoot(ctx: any, channel: string, ts: string): Promise<any>;
    readThread(ctx: any, channel: string, ts: string, max?: number): Promise<any[]>;
    /** the session origin (host metadata.origin, opaque to the host) of a bound thread — and back */
    toOrigin(b: { channel: string; thread_ts: string }): Record<string, string>;
    fromOrigin(o: Record<string, unknown>): { channel: string; thread_ts: string } | null;
  };
}
