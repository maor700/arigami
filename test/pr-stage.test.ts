// The stage of a pull request, from an answer of GitHub that has one pull request in each stage (fixtures/github/pr-stages.json).
import { test, expect, describe } from 'bun:test';
import recorded from './fixtures/github/pr-stages.json';
import { parsePrBatch } from '../server/listeners-pr.ts';
import { prStatusOf, type PrStatus } from '../server/lib/pr-stage.ts';

const day = (n: number) => `2026-01-0${n}T10:00:00Z`;
const { results } = parsePrBatch<any>(recorded.data, undefined, 8, (n) => n);
const node = (n: number, patch: Record<string, unknown> = {}) => ({ ...(results[n - 1] as any).snap, ...patch });
const read = (n: number, patch?: Record<string, unknown>, before?: PrStatus) => prStatusOf(node(n, patch), 'octo-dev', before)!;
const ci = (state: string | null) => ({ commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] } });
const NOBODY = { you: false, logins: [], team: false };
const YOU = { ...NOBODY, you: true };

describe('each stage', () => {
  const rows: [number, Partial<PrStatus>][] = [
    [1, { stage: 'draft', at: day(2), round: 0, reached: ['draft'], waitsFor: YOU }],
    [2, { stage: 'opened', at: day(1), reached: ['opened'], waitsFor: YOU }],
    [3, { stage: 'review', at: day(2), reached: ['opened', 'review'], waitsFor: { ...NOBODY, logins: ['dana-l'] } }],
    [4, { stage: 'changes', at: day(3), round: 0, reached: ['opened', 'review', 'changes'], waitsFor: YOU }],
    [5, { stage: 'rereview', at: day(6), round: 2, reached: ['opened', 'review', 'changes', 'rereview'], waitsFor: { ...NOBODY, logins: ['dana-l', 'noam-k'] } }],
    [6, { stage: 'approved', at: day(7), round: 2, reached: ['opened', 'review', 'changes', 'rereview', 'approved'], waitsFor: YOU, yourMerge: true }],
    [7, { stage: 'merged', at: day(8), reached: ['opened', 'review', 'approved', 'merged'], waitsFor: NOBODY, yourMerge: false, ci: null, conflict: null }],
    [8, { stage: 'closed', at: day(9), reached: ['opened', 'closed'], waitsFor: NOBODY }],
  ];
  for (const [n, want] of rows) test(String(want.stage), () => expect(read(n)).toMatchObject({ number: n, ...want }));
});

describe('the reviews', () => {
  test('one of two reviewers was asked again: the changes of the other one still wait', () => {
    const latest = { nodes: ['dana-l', 'noam-k'].map((login) => ({ state: 'CHANGES_REQUESTED', submittedAt: day(5), author: { login } })) };
    expect(read(5, { latestOpinionatedReviews: latest, reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'dana-l' } }] } })).toMatchObject({ stage: 'changes', round: 2 });
  });
  test('a repository that requires no review has no decision: one approval is enough, unless somebody asked for changes', () => {
    expect(read(6, { reviewDecision: null }).stage).toBe('approved');
    expect(read(4, { reviewDecision: null }).stage).toBe('changes');
    expect(read(5, { reviewDecision: null }).stage).toBe('rereview');
  });
  test('a team is asked: its name is not known', () => {
    expect(read(3, { reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team' } }] } })).toMatchObject({ stage: 'review', waitsFor: { you: false, logins: [], team: true } });
  });
  test('the owner is one of the reviewers: it waits for them', () => {
    const reviewRequests = { nodes: ['octo-dev', 'dana-l'].map((login) => ({ requestedReviewer: { __typename: 'User', login } })) };
    expect(read(3, { viewerDidAuthor: false, author: { login: 'noam-k' }, reviewRequests }).waitsFor).toEqual({ you: true, logins: ['dana-l'], team: false });
  });
  test('the pull request of somebody else waits for them', () => {
    expect(read(4, { viewerDidAuthor: false }).waitsFor).toEqual({ ...NOBODY, logins: ['octo-dev'] });
  });
});

describe('the faults, and whose the merge is', () => {
  test('CI and conflicts are read while it is open', () => {
    expect(read(3, { ...ci('FAILURE'), mergeable: 'CONFLICTING' })).toMatchObject({ stage: 'review', ci: 'failed', conflict: true });
    expect([read(3, ci('PENDING')).ci, read(3, ci('ERROR')).ci, read(3, ci(null)).ci]).toEqual(['pending', 'failed', null]);
  });
  test('GitHub did not compute the conflict yet: the last answer holds', () => {
    expect(read(6, { mergeable: 'UNKNOWN' })).toMatchObject({ conflict: null, yourMerge: false });
    expect(read(6, { mergeable: 'UNKNOWN' }, read(6))).toMatchObject({ conflict: false, yourMerge: true });
  });
  const not: [string, Record<string, unknown>][] = [
    ['CI failed', ci('FAILURE')], ['CI runs', ci('PENDING')], ['a conflict', { mergeable: 'CONFLICTING' }],
    ['no right to merge', { baseRepository: { viewerPermission: 'READ' } }], ['the pull request of somebody else', { viewerDidAuthor: false }],
    ['GitHub merges it by itself', { autoMergeRequest: { enabledAt: day(7) } }], ['it is in the merge queue', { isInMergeQueue: true }],
  ];
  for (const [name, patch] of not) test(`approved, not the owner's merge: ${name}`, () => expect(read(6, patch)).toMatchObject({ stage: 'approved', yourMerge: false }));
  test('approved in a repository without checks', () => expect(read(6, ci(null)).yourMerge).toBe(true));
});
test('no node, no status', () => expect(prStatusOf(null)).toBeNull());
