// Which pull request belongs to the branch of a session. Pure: the query for GitHub, and the choice from its answer.
import type { RateLimitInfo } from '../listeners-pr.js';

export interface BranchTarget { owner: string; repo: string; branch: string }

export function buildBranchQuery(targets: BranchTarget[]): { query: string; vars: Record<string, string> } {
  const vars: Record<string, string> = {};
  const decl: string[] = [];
  const body: string[] = [];
  targets.forEach((t, i) => {
    Object.assign(vars, { [`o${i}`]: t.owner, [`r${i}`]: t.repo, [`b${i}`]: t.branch });
    decl.push(`$o${i}: String!, $r${i}: String!, $b${i}: String!`);
    body.push(`p${i}: repository(owner: $o${i}, name: $r${i}) { ...OfBranch${i} }`);
  });
  const fragments = targets.map((_, i) => `fragment OfBranch${i} on Repository {
  defaultBranchRef { name }
  open: pullRequests(headRefName: $b${i}, states: OPEN, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...PrOfBranch } }
  ended: pullRequests(headRefName: $b${i}, states: [CLOSED, MERGED], first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...PrOfBranch } }
}`);
  return {
    query: `query(${decl.join(', ')}) {\n  rateLimit { cost remaining resetAt }\n  ${body.join('\n  ')}\n}\n${fragments.join('\n')}\nfragment PrOfBranch on PullRequest { url closedAt isCrossRepository }`,
    vars,
  };
}

export function rateOf(data: any): RateLimitInfo | null {
  const r = data?.rateLimit;
  return typeof r?.remaining === 'number' ? { remaining: r.remaining, resetAt: Date.parse(r.resetAt) || 0 } : null;
}

/** The newest open one, else the newest that ended after `since`. The default branch has no pull request of its own: those are releases. */
export function prOfBranch(repo: any, branch: string, since: string): string | null {
  if (!repo || repo.defaultBranchRef?.name === branch) return null;
  const own = (c: any): any[] => (Array.isArray(c?.nodes) ? c.nodes.filter((p: any) => p?.url && p.isCrossRepository === false) : []);
  const pick = own(repo.open)[0] || own(repo.ended).find((p) => Date.parse(p.closedAt) > Date.parse(since));
  return pick?.url || null;
}
