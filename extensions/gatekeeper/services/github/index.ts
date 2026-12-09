// GitHub for the gatekeeper — the declaration (actions → grants, targets, the endpoints it may call) and the API calls.
// It enforces nothing and holds no token: the core checks the caller, the grant, the repo and the target before a tool
// runs; every request goes through the core's client, which matches it against `endpoints` (the one repo; a PR the
// core verified; a merge only with the approval the core granted for that PR and its head commit) and attaches the
// token itself. Git transport (checkout, push) is a core operation.
import type { Service, ToolDef } from '../../lib/types.ts';

type Ctx = any; // the ctx the core builds for each call (lib/runtime.ts)

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });
const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

const JSON_HEADERS = { accept: 'application/vnd.github+json', 'user-agent': 'arigami-gatekeeper', 'x-github-api-version': '2022-11-28' };
const gh = (ctx: Ctx, method: string, p: string, body?: unknown) => ctx.client.request(method, p, body, { headers: JSON_HEADERS });
const ghRaw = (ctx: Ctx, p: string) => ctx.client.request('GET', p, undefined, { raw: true, headers: { accept: 'application/vnd.github+json', 'user-agent': 'arigami-gatekeeper' } });
async function ghGraphql(ctx: Ctx, query: string, variables: Record<string, unknown>): Promise<any> {
  const r = await gh(ctx, 'POST', '/graphql', { query, variables });
  if (r?.errors?.length) throw new ctx.ServiceError('github', 200, r.errors.map((e: any) => e.message).join('; '));
  return r.data;
}

const repoPath = (ctx: Ctx) => `/repos/${ctx.scope.repo}`;
/** The PR number (the core already refused anything else). */
const prNum = (a: any) => Number(String(a.pr ?? '').replace(/^#/, ''));
/** The PR (the core verifies it is in the one repo, head included, before this sees it). */
const getPr = (ctx: Ctx, n: number) => gh(ctx, 'GET', `${repoPath(ctx)}/pulls/${n}`);

const tools: ToolDef[] = [
  {
    name: 'github_get_pr',
    target: {"arg": "pr", "int": true, "strip": "#", "invalid": "pr must be a PR number"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'A PR of the repo: state, head/base, reviews, review comments, conversation, and the checks on its head commit.',
    inputSchema: obj({ pr: num('PR number') }, ['pr']),
    async run(a: any, ctx: Ctx) {
      const n = prNum(a);
      const pr = await getPr(ctx, n);
      const [reviews, rc, ic, checks] = await Promise.all([
        gh(ctx, 'GET', `${repoPath(ctx)}/pulls/${n}/reviews?per_page=100`),
        gh(ctx, 'GET', `${repoPath(ctx)}/pulls/${n}/comments?per_page=100`),
        gh(ctx, 'GET', `${repoPath(ctx)}/issues/${n}/comments?per_page=100`),
        gh(ctx, 'GET', `${repoPath(ctx)}/commits/${pr.head.sha}/check-runs?per_page=100`),
      ]);
      const t = ctx.trimText;
      return {
        ok: true,
        number: n,
        url: pr.html_url,
        title: pr.title,
        state: pr.state,
        merged: !!pr.merged,
        draft: !!pr.draft,
        author: pr.user?.login,
        head: { ref: pr.head.ref, sha: pr.head.sha },
        base: pr.base.ref,
        body: t(pr.body, 3000),
        requestedReviewers: (pr.requested_reviewers || []).map((r: any) => r.login),
        reviews: reviews.map((r: any) => ({ by: r.user?.login, state: r.state, commit: r.commit_id, body: t(r.body, 1500) })),
        reviewComments: rc.map((c: any) => ({ id: c.id, by: c.user?.login, path: c.path, line: c.line, body: t(c.body, 1500) })),
        conversation: ic.map((c: any) => ({ by: c.user?.login, body: t(c.body, 1500) })),
        checks: (checks.check_runs || []).map((c: any) => ({ name: c.name, status: c.status, conclusion: c.conclusion, runUrl: c.details_url })),
      };
    },
  },
  {
    name: 'github_list_prs',
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'Open (or closed) PRs of the repo.',
    inputSchema: obj({ state: str('open (default) | closed | all') }),
    async run(a: any, ctx: Ctx) {
      const state = ['open', 'closed', 'all'].includes(a.state) ? a.state : 'open';
      const prs = await gh(ctx, 'GET', `${repoPath(ctx)}/pulls?state=${state}&per_page=50`);
      return { ok: true, prs: prs.map((p: any) => ({ number: p.number, title: p.title, head: p.head?.ref, author: p.user?.login, url: p.html_url, draft: !!p.draft })) };
    },
  },
  {
    name: 'github_run_logs',
    target: {"arg": "run_id"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'A CI run of the repo: its jobs and, for the failed ones (or all), the tail of their logs.',
    inputSchema: obj({ run_id: num('the Actions run id'), all_jobs: { type: 'boolean', description: 'logs of every job, not only failed ones' } }, ['run_id']),
    async run(a: any, ctx: Ctx) {
      const id = Number(a.run_id);
      if (!Number.isInteger(id) || id <= 0) ctx.deny('run_id must be a number');
      const run = await gh(ctx, 'GET', `${repoPath(ctx)}/actions/runs/${id}`);
      const jobs = await gh(ctx, 'GET', `${repoPath(ctx)}/actions/runs/${id}/jobs?per_page=50`);
      const out: any[] = [];
      for (const j of jobs.jobs || []) {
        const want = a.all_jobs === true || (j.conclusion && !['success', 'skipped', 'neutral'].includes(j.conclusion));
        let log: string | null = null;
        if (want) {
          try {
            const t = String(await ghRaw(ctx, `${repoPath(ctx)}/actions/jobs/${j.id}/logs`));
            log = t.length > 20000 ? '…' + t.slice(-20000) : t;
          } catch (e) {
            log = `(log unavailable: ${(e as Error).message})`;
          }
        }
        out.push({ id: j.id, name: j.name, conclusion: j.conclusion, steps: (j.steps || []).filter((s: any) => s.conclusion && s.conclusion !== 'success').map((s: any) => `${s.name}: ${s.conclusion}`), ...(log !== null ? { log } : {}) });
      }
      return { ok: true, id, status: run.status, conclusion: run.conclusion, branch: run.head_branch, sha: run.head_sha, event: run.event, url: run.html_url, pullRequests: (run.pull_requests || []).map((p: any) => p.number), jobs: out };
    },
  },
  {
    name: 'github_push',
    target: {"arg": "branch"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'Push a branch of the repo from a git checkout inside this session\'s directory. Never the default or a protected branch. The gatekeeper reads the commits from your checkout and pushes them itself — no token reaches the session.',
    inputSchema: obj({ branch: str('target branch name'), path: str('the checkout, relative to (or inside) the session directory; default: the session directory'), ref: str('what to push (default HEAD)'), force: { type: 'boolean', description: 'force-push (only if the gatekeeper config allows it)' } }, ['branch']),
    async run(a: any, ctx: Ctx) {
      await gh(ctx, 'GET', repoPath(ctx)); // the core learns the default branch from it
      const r = await ctx.git.push({ branch: a.branch, path: a.path, ref: a.ref, force: a.force });
      return { ok: true, branch: String(a.branch), sha: r.sha, repo: ctx.scope.repo };
    },
  },
  {
    name: 'github_checkout',
    target: {"arg": "ref"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description:
      'Get the source of the repo into this session\'s own directory — the session has no GitHub token and no github.com access, ' +
      'so this is the way to read the code. A new path: a checkout of the branch / tag / commit you name (default: the default branch), ' +
      'origin set to the repo\'s plain https URL. An existing checkout made here: refreshed — the gatekeeper puts the latest ' +
      'branches and tags in a bundle inside its .git, then run the returned `fetch` command in it yourself and merge/rebase/checkout as usual. ' +
      'Push your work with github_push.',
    inputSchema: obj({ ref: str('branch, tag or commit (default: the default branch)'), path: str('where, relative to the session directory (default: the repo name)'), repo: str('owner/name — only the configured repo; optional') }),
    async run(a: any, ctx: Ctx) {
      const r = await ctx.git.checkout({ ref: a.ref, path: a.path, repo: a.repo });
      return { ok: true, ...r, ...(r.created ? { push: 'github_push { branch, path }' } : {}) };
    },
  },
  {
    name: 'github_open_pr',
    target: {"arg": "branch"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'Open a PR from a branch of the repo into its default branch. The author is the bot.',
    inputSchema: obj({ branch: str('the head branch (already pushed)'), title: str('PR title'), body: str('PR description'), draft: { type: 'boolean' } }, ['branch', 'title']),
    async run(a: any, ctx: Ctx) {
      const info = await gh(ctx, 'GET', repoPath(ctx));
      // the core refuses a default / protected / malformed head branch at this request
      const pr = await gh(ctx, 'POST', `${repoPath(ctx)}/pulls`, { title: String(a.title).slice(0, 256), head: String(a.branch), base: info.default_branch, body: String(a.body || '').slice(0, 60000), draft: a.draft === true });
      return { ok: true, number: pr.number, url: pr.html_url };
    },
  },
  {
    name: 'github_pr_note',
    target: {"arg": "pr", "int": true, "strip": "#", "invalid": "pr must be a PR number"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'Add a note (conversation comment) to a PR of the repo.',
    inputSchema: obj({ pr: num('PR number'), body: str('the note') }, ['pr', 'body']),
    async run(a: any, ctx: Ctx) {
      const n = prNum(a);
      await getPr(ctx, n);
      if (!String(a.body || '').trim()) ctx.deny('empty note');
      const c = await gh(ctx, 'POST', `${repoPath(ctx)}/issues/${n}/comments`, { body: String(a.body).slice(0, 60000) });
      return { ok: true, number: n, url: c.html_url };
    },
  },
  {
    name: 'github_request_review',
    target: {"arg": "pr", "int": true, "strip": "#", "invalid": "pr must be a PR number"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    description: 'Request (or re-request) reviews on a PR of the repo.',
    inputSchema: obj({ pr: num('PR number'), reviewers: { type: 'array', items: { type: 'string' }, description: 'GitHub logins' } }, ['pr', 'reviewers']),
    async run(a: any, ctx: Ctx) {
      const n = prNum(a);
      await getPr(ctx, n);
      const reviewers = (Array.isArray(a.reviewers) ? a.reviewers : []).map(String).filter((x: string) => /^[A-Za-z0-9-]{1,39}$/.test(x)).slice(0, 10);
      if (!reviewers.length) ctx.deny('no valid reviewer logins');
      await gh(ctx, 'POST', `${repoPath(ctx)}/pulls/${n}/requested_reviewers`, { reviewers });
      return { ok: true, number: n, reviewers };
    },
  },
  {
    name: 'github_merge',
    target: {"arg": "pr", "int": true, "strip": "#", "invalid": "pr must be a PR number"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    approvalTs: "approval_ts",
    description: 'Merge a PR of the repo. Runs ONLY when an operator said "merge" in this session\'s incident thread (checked by Slack user id; pass approval_ts to point at that message) or under the auto-rule (CI green + an approving review on the head commit). Where the branch needs a merge queue, the PR goes into the queue instead ({queued:true}) and GitHub merges it when the queue\'s checks pass.',
    inputSchema: obj({ pr: num('PR number'), approval_ts: str('optional: the ts of the operator\'s message in the thread'), method: str('merge | squash | rebase (default from config)'), thread_ts: str('optional: the incident thread, when none is bound yet') }, ['pr']),
    async run(a: any, ctx: Ctx) {
      const n = prNum(a);
      const pr = await getPr(ctx, n);
      if (pr.merged) ctx.deny(`PR #${n} is already merged`);
      if (pr.state !== 'open') ctx.deny(`PR #${n} is ${pr.state}`);
      // The core decides: an operator's word for THIS PR in the session's thread, or its auto-rule (CI + review),
      // which it reads itself through the endpoints declared for it.
      const ap = await ctx.approve();
      const method = ['merge', 'squash', 'rebase'].includes(a.method) ? a.method : ctx.scope.mergeMethod;
      // `sha`: GitHub refuses if the head moved after the approval was checked.
      try {
        const r = await gh(ctx, 'PUT', `${repoPath(ctx)}/pulls/${n}/merge`, { merge_method: method, sha: pr.head.sha });
        return { ok: true, number: n, merged: !!r.merged, sha: r.sha, approvedBy: ap };
      } catch (e) {
        // A branch whose rules need a merge queue refuses a direct merge with 405 "Changes must be made through the merge
        // queue". A refusal leaves the approval unused, so the same approval puts the PR in the queue, at the head commit
        // it was given for. Any other refusal stays a refusal.
        if (!(e instanceof ctx.ServiceError && e.status === 405 && /merge queue/i.test(e.message))) throw e;
      }
      const d = await ghGraphql(ctx, 'mutation($id: ID!, $sha: GitObjectID) { enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { mergeQueueEntry { position state } } }', { id: pr.node_id, sha: pr.head.sha });
      const q = d?.enqueuePullRequest?.mergeQueueEntry || {};
      return { ok: true, number: n, merged: false, queued: true, position: q.position ?? null, state: q.state ?? null, approvedBy: ap };
    },
  },
  {
    name: 'github_revert',
    target: {"arg": "pr", "int": true, "strip": "#", "invalid": "pr must be a PR number"},
    needs: [["repo", "no GitHub repo configured", "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"]],
    approvalTs: "approval_ts",
    description: 'Open a revert PR for a merged PR of the repo. Runs ONLY when an operator said "revert" in this session\'s incident thread (checked by Slack user id). Merging the revert PR is a separate github_merge.',
    inputSchema: obj({ pr: num('the merged PR number'), approval_ts: str('optional: the ts of the operator\'s message in the thread'), thread_ts: str('optional: the incident thread, when none is bound yet') }, ['pr']),
    async run(a: any, ctx: Ctx) {
      const n = prNum(a);
      const pr = await getPr(ctx, n);
      if (!pr.merged) ctx.deny(`PR #${n} is not merged`);
      const ap = await ctx.approve();
      const d = await ghGraphql(ctx, 'mutation($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { number url } } }', { id: pr.node_id });
      const rp = d?.revertPullRequest?.revertPullRequest || {};
      return { ok: true, number: rp.number, url: rp.url, reverts: n, approvedBy: ap };
    },
  },
];

function cleanScope(g: Record<string, any>, cur: Record<string, any>): Record<string, any> {
  const c: Record<string, any> = JSON.parse(JSON.stringify(cur));
  if ('repo' in g) {
    if (g.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(g.repo))) throw new Error('github.repo must be owner/name');
    c.repo = String(g.repo || '');
  }
  for (const k of ['apiUrl', 'webUrl']) if (typeof g[k] === 'string' && /^https:\/\//.test(g[k])) c[k] = g[k].replace(/\/+$/, '');
  if (Array.isArray(g.protectedBranches)) c.protectedBranches = g.protectedBranches.map(String).filter(Boolean).slice(0, 50);
  if ('branchPattern' in g) {
    if (g.branchPattern) new RegExp(String(g.branchPattern));
    c.branchPattern = g.branchPattern ? String(g.branchPattern) : null;
  }
  if (['merge', 'squash', 'rebase'].includes(g.mergeMethod)) c.mergeMethod = g.mergeMethod;
  if (typeof g.allowForcePush === 'boolean') c.allowForcePush = g.allowForcePush;
  if (g.autoMerge && typeof g.autoMerge === 'object') {
    const am = g.autoMerge;
    c.autoMerge = {
      enabled: am.enabled === true,
      requiredChecks: Array.isArray(am.requiredChecks) ? am.requiredChecks.map(String).filter(Boolean) : c.autoMerge.requiredChecks,
      approvers: Array.isArray(am.approvers) ? am.approvers.map(String).filter(Boolean) : c.autoMerge.approvers,
      minApprovals: Math.max(1, Math.min(10, Number(am.minApprovals) || 1)),
    };
  }
  return c;
}

const service: Service = {
  name: 'github',
  label: 'GitHub',
  identity: { fields: ['appId', 'installationId', 'privateKey', 'token'], pem: 'privateKey', missing: 'no GitHub identity configured (a GitHub App, or a personal token)', auth: { kind: 'github-app', baseUrl: 'apiUrl', gitUrl: 'webUrl', repo: 'repo' } },
  defaults: { repo: '', apiUrl: 'https://api.github.com', webUrl: 'https://github.com', protectedBranches: ['main', 'master', 'release/*', 'production', 'gh-pages'], branchPattern: null, mergeMethod: 'squash', allowForcePush: false, autoMerge: { enabled: false, requiredChecks: [], approvers: [], minApprovals: 1 } },
  actions: {
    read: { label: 'Read PRs, reviews, checks and CI logs of the repo', tools: ['github_get_pr', 'github_list_prs', 'github_run_logs', 'github_checkout'] },
    push: { label: 'Push branches (never the default or a protected branch)', tools: ['github_push'] },
    pr: { label: 'Open PRs and add notes to them', tools: ['github_open_pr', 'github_pr_note'] },
    review: { label: 'Request reviews', tools: ['github_request_review'] },
    merge: { label: 'Merge a PR', noun: 'merge', approval: { operator: ['merge'], autoRule: true }, tools: ['github_merge'] },
    revert: { label: 'Revert a merged PR', noun: 'revert', approval: { operator: ['revert'] }, tools: ['github_revert'] },
  },
  tools,
  endpoints: [
    {"method": "GET", "path": "/repos/{repo}", "learn": {"defaultBranch": "default_branch"}},
    {"method": "GET", "path": "/repos/{repo}/pulls"},
    {"method": "POST", "path": "/repos/{repo}/pulls", "strict": true, "body": {"head": {"rule": "branch"}, "base": {"eq": "fact.defaultBranch"}, "title": {}, "body": {"optional": true}, "draft": {"optional": true}}},
    {"method": "GET", "path": "/repos/{repo}/pulls/{pr:int}", "verify": {"check": "github-pr", "kind": "pr", "key": "number"}},
    {"method": "GET", "path": "/repos/{repo}/pulls/{pr:int}/reviews"},
    {"method": "GET", "path": "/repos/{repo}/pulls/{pr:int}/comments"},
    {"method": "GET", "path": "/repos/{repo}/issues/{pr:int}/comments"},
    {"method": "POST", "path": "/repos/{repo}/issues/{pr:int}/comments", "vars": {"pr": {"verified": "pr"}}, "strict": true, "body": {"body": {}}},
    {"method": "POST", "path": "/repos/{repo}/pulls/{pr:int}/requested_reviewers", "vars": {"pr": {"verified": "pr"}}, "strict": true, "body": {"reviewers": {}}},
    {"method": "PUT", "path": "/repos/{repo}/pulls/{pr:int}/merge", "approval": {"action": "merge", "kind": "pr"}, "vars": {"pr": {"eq": "approval.target"}}, "strict": true, "body": {"merge_method": {"oneOf": ["merge", "squash", "rebase"]}, "sha": {"eq": "approved.head.sha"}}},
    {"method": "GET", "path": "/repos/{repo}/commits/{sha:id}/check-runs"},
    {"method": "GET", "path": "/repos/{repo}/commits/{sha:id}/status"},
    {"method": "GET", "path": "/repos/{repo}/actions/runs/{id:int}"},
    {"method": "GET", "path": "/repos/{repo}/actions/runs/{id:int}/jobs"},
    {"method": "GET", "path": "/repos/{repo}/actions/jobs/{id:int}/logs"},
    {"method": "POST", "path": "/graphql", "graphql": "enqueuePullRequest", "approval": {"action": "merge", "kind": "pr"}, "body": {"variables.id": {"eq": "approved.node_id"}, "variables.sha": {"eq": "approved.head.sha"}}},
    {"method": "POST", "path": "/graphql", "graphql": "revertPullRequest", "approval": {"action": "revert", "kind": "pr"}, "body": {"variables.id": {"eq": "approved.node_id"}}},
  ],
  rules: {"branch": {"defaultBranch": "fact.defaultBranch", "protectedBranches": "scope.protectedBranches", "branchPattern": "scope.branchPattern"}},
  autoRule: {"merge": {"config": "autoMerge", "offReason": "the auto-merge rule is off", "checkRuns": {"path": "/repos/{repo}/commits/{candidate.head.sha}/check-runs?per_page=100", "at": "check_runs"}, "statuses": {"path": "/repos/{repo}/commits/{candidate.head.sha}/status", "at": "statuses"}, "reviews": {"path": "/repos/{repo}/pulls/{target}/reviews?per_page=100"}}},
  git: {"force": "allowForcePush", "defaultBranch": {"path": "/repos/{repo}", "at": "default_branch"}},
  cleanScope,
  status: (s) => ({ githubRepo: s.repo || null }),
  approvalNote: (s) => (s.autoMerge?.enabled ? ', or — for a merge — when CI is green and the PR has an approving review on its head commit' : ''),
  async test(ctx: Ctx) {
    const r = await gh(ctx, 'GET', repoPath(ctx));
    return { ok: true, repo: r.full_name, defaultBranch: r.default_branch, permissions: r.permissions || null };
  },
};

export default service;
