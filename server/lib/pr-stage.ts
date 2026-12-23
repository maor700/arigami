// Where a pull request stands, from GitHub's own record of it. Pure: a GraphQL node in, a PrStatus out.

export type PrStage = 'draft' | 'opened' | 'review' | 'changes' | 'rereview' | 'approved' | 'merged' | 'closed';

export interface PrStatus {
  number: number;
  url: string;
  stage: PrStage;
  /** When GitHub says that this stage began. */
  at: string;
  /** How many times a review was asked for again after changes were requested. */
  round: number;
  /** The stages that the pull request went through, this one included. */
  reached: PrStage[];
  /** Who must act now. `team`: a team is asked, and its name needs a permission that not every login has. */
  waitsFor: { you: boolean; logins: string[]; team: boolean };
  ci: 'passed' | 'failed' | 'pending' | null;
  /** null: GitHub did not compute it yet. */
  conflict: boolean | null;
  /** Approved, nothing stops it, and the merge is the task of the login that the host uses. */
  yourMerge: boolean;
  /** The host found the pull request by this branch of the session. Absent: the session has a link to it (metadata.pr). */
  branch?: string;
}

export const PR_STAGE_FRAGMENT = `fragment PrStage on PullRequest {
  number url state isDraft createdAt mergedAt closedAt mergeable reviewDecision viewerDidAuthor isInMergeQueue
  author { login }
  autoMergeRequest { enabledAt }
  baseRepository { viewerPermission }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } } }
  latestOpinionatedReviews(first: 50) { nodes { state submittedAt author { login } } }
  timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT, PULL_REQUEST_REVIEW, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]) { nodes {
    __typename
    ... on ReviewRequestedEvent { createdAt }
    ... on PullRequestReview { state submittedAt }
    ... on ReadyForReviewEvent { createdAt }
    ... on ConvertToDraftEvent { createdAt }
  } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

const nodes = (c: any): any[] => (Array.isArray(c?.nodes) ? c.nodes.filter(Boolean) : []);
const CI: Record<string, PrStatus['ci']> = { SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: 'pending', EXPECTED: 'pending' };
const MERGE_RIGHTS = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);
const lastAt = (rows: any[], key: string): string | null => rows.map((r) => r[key]).filter(Boolean).sort().pop() || null;

/** `viewer`: the login that the host uses. `before`: the last answer about the same pull request. It fills in what GitHub did not compute yet. */
export function prStatusOf(pr: any, viewer?: string | null, before?: PrStatus | null): PrStatus | null {
  if (!pr || typeof pr !== 'object' || !pr.number || !pr.state) return null;
  const events = nodes(pr.timelineItems);
  const requests = events.filter((e) => e.__typename === 'ReviewRequestedEvent');
  const reviews = events.filter((e) => e.__typename === 'PullRequestReview');
  let round = 0;
  let unanswered = false;
  for (const e of events) {
    if (e.state === 'CHANGES_REQUESTED') unanswered = true;
    else if (unanswered && e.__typename === 'ReviewRequestedEvent') { round++; unanswered = false; }
  }

  const asked = nodes(pr.reviewRequests).map((r) => r.requestedReviewer).filter(Boolean);
  const logins: string[] = asked.map((r) => r.login).filter(Boolean);
  const latest = nodes(pr.latestOpinionatedReviews);
  const wantsChanges = latest.filter((r) => r.state === 'CHANGES_REQUESTED');
  const open = wantsChanges.filter((r) => !logins.includes(r.author?.login));
  const approvals = latest.filter((r) => r.state === 'APPROVED');
  // GitHub gives no decision for a repository that requires no review. There, one approval is enough.
  const approved = pr.reviewDecision === 'APPROVED' || (!pr.reviewDecision && approvals.length > 0 && !wantsChanges.length);

  const [stage, since]: [PrStage, string | null] =
    pr.state === 'MERGED' ? ['merged', pr.mergedAt]
    : pr.state === 'CLOSED' ? ['closed', pr.closedAt]
    : pr.isDraft ? ['draft', lastAt(events.filter((e) => e.__typename === 'ConvertToDraftEvent'), 'createdAt')]
    : approved ? ['approved', lastAt(approvals, 'submittedAt')]
    : open.length ? ['changes', lastAt(open, 'submittedAt')]
    : asked.length ? [round ? 'rereview' : 'review', lastAt(requests, 'createdAt')]
    : ['opened', lastAt(events.filter((e) => e.__typename === 'ReadyForReviewEvent'), 'createdAt')];

  const went: Record<PrStage, boolean> = {
    draft: false,
    opened: stage !== 'draft',
    review: requests.length > 0 || reviews.length > 0,
    changes: reviews.some((r) => r.state === 'CHANGES_REQUESTED'),
    rereview: round > 0,
    approved: approvals.length > 0,
    merged: false,
    closed: false,
  };
  const reached = (Object.keys(went) as PrStage[]).filter((s) => went[s] || s === stage);

  const live = pr.state === 'OPEN';
  const ci = live ? CI[nodes(pr.commits)[0]?.commit?.statusCheckRollup?.state] ?? null : null;
  const conflict = !live ? null : pr.mergeable === 'CONFLICTING' ? true : pr.mergeable === 'MERGEABLE' ? false : before?.conflict ?? null;
  const you = pr.viewerDidAuthor === true;
  const goesAlone = !!pr.autoMergeRequest || pr.isInMergeQueue === true;
  const yourMerge = stage === 'approved' && you && !goesAlone && conflict === false && (ci === 'passed' || ci === null) && MERGE_RIGHTS.has(String(pr.baseRepository?.viewerPermission || ''));

  const author = { you, logins: !you && pr.author?.login ? [pr.author.login] : [], team: false };
  const nobody = { you: false, logins: [], team: false };
  const waitsFor =
    stage === 'merged' || stage === 'closed' ? nobody
    : stage === 'review' || stage === 'rereview' ? { you: !!viewer && logins.includes(viewer), logins: logins.filter((l) => l !== viewer), team: asked.some((r) => !r.login) }
    : stage !== 'approved' || ci === 'failed' || conflict ? author
    : goesAlone || ci === 'pending' || (you && !yourMerge) ? nobody
    : author;

  return { number: pr.number, url: pr.url, stage, at: since || pr.createdAt || new Date(0).toISOString(), round, reached, waitsFor, ci, conflict, yourMerge };
}
