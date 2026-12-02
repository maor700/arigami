// The auto-rule's CI (extensions/gatekeeper): every run and every status of a name on the head commit is green, however many there are
// and on whatever page; a red one is never hidden by a green one of the same name.
import { test, expect, describe } from 'bun:test';
import * as D from '../extensions/gatekeeper/lib/decide.ts';
import { gatekeeper } from './_gatekeeper-net.ts';

const pr: D.PrFacts = { number: 7, state: 'open', user: { login: 'bot' }, head: { sha: 'abc1234', ref: 'fix/x' }, base: { ref: 'main' } };
const run = (name: string, conclusion: string | null = 'success', o: Record<string, unknown> = {}) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion, head_sha: 'abc1234', ...o });
const reviews = [{ user: { login: 'reviewer' }, state: 'APPROVED', commit_id: 'abc1234', submitted_at: '2026-01-01T00:00:00Z' }];
const go = (runs: any[], statuses: any[] = [], requiredChecks: string[] = []) => D.checkAutoRule({ enabled: true, requiredChecks, minApprovals: 1 }, pr, runs, statuses, reviews);

describe('checkAutoRule', () => {
  for (const required of [[], ['ci']] as string[][]) test(`a name with several runs${required.length ? ', required' : ''}: any red or running one refuses, in any order`, () => {
    for (const bad of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'startup_failure', null]) {
      expect([bad, go([run('ci', bad), run('ci')], [], required).ok]).toEqual([bad, false]);
      expect([bad, go([run('ci'), run('ci', bad)], [], required).ok]).toEqual([bad, false]);
      expect([bad, go([run('ci'), run('ci', bad), run('ci')], [], required).ok]).toEqual([bad, false]);
    }
    expect(go([run('ci'), run('ci'), run('ci', 'skipped')], [], required)).toMatchObject({ ok: true, checks: ['ci'] });
  });
  test('a status of a run\'s name counts as well, and several statuses of one context', () => {
    for (const state of ['failure', 'error', 'pending', 'else']) {
      expect([state, go([run('ci')], [{ context: 'ci', state }]).ok]).toEqual([state, false]);
      expect([state, go([run('ci')], [{ context: 'ci', state }], ['ci']).ok]).toEqual([state, false]);
      expect([state, go([run('ci')], [{ context: 'ci', state: 'success' }, { context: 'ci', state }]).ok]).toEqual([state, false]);
    }
    expect(go([run('ci', 'failure')], [{ context: 'ci', state: 'success' }]).ok).toBe(false);
    expect(go([run('ci')], [{ context: 'ci', state: 'success' }]).ok).toBe(true);
  });
  test('a completed run with no conclusion, and an unknown one, are not green; a run of another commit is nobody\'s', () => {
    expect(go([run('ci'), { ...run('ci'), conclusion: null }]).ok).toBe(false);
    expect(go([run('ci'), run('ci', 'brand_new')]).ok).toBe(false);
    expect(go([run('ci'), run('ci', 'failure', { head_sha: 'other00' })]).ok).toBe(true);
    expect(go([run('ci', 'success', { head_sha: 'other00' })]).ok).toBe(false);
  });
  test('only the required ones decide when some are named, all of them', () => {
    expect(go([run('ci'), run('lint', 'failure')], [], ['ci']).ok).toBe(true);
    expect(go([run('ci'), run('lint', 'failure'), run('lint')], [], ['ci', 'lint']).ok).toBe(false);
    expect(go([run('ci')], [], ['ci', 'lint']).ok).toBe(false);
  });
});

test('through the tool: what is on a later page counts — runs, statuses and reviews; what cannot be read whole merges nothing', () => {
  const o = gatekeeper(`
    config({ enabled: true, requiredChecks: [], approvers: [], minApprovals: 1 });
    const green = (n, name = 'ci') => Array.from({ length: n }, () => ({ name, status: 'completed', conclusion: 'success', head_sha: 'sha7' })), red = { ...green(1)[0], conclusion: 'failure' };
    const ok1 = { user: { login: 'alice' }, state: 'APPROVED', commit_id: 'sha7', submitted_at: '2026-01-01T00:00:00Z' }, no = { user: { login: 'bob' }, state: 'CHANGES_REQUESTED', commit_id: 'sha7', submitted_at: '2026-01-02T00:00:00Z' };
    const comment = { user: { login: 'carol' }, state: 'COMMENTED', commit_id: 'sha7', submitted_at: '2026-01-01T00:00:00Z' };
    const st = (n, state = 'success') => Array.from({ length: n }, (_, i) => ({ context: 's' + i, state }));
    const go = async (w) => { Object.assign(W, { checkRuns: green(1), statuses: [], reviews: [ok1], checkTotal: undefined, on: async () => null }, w); const n = merges(); const r = await run('github_merge', { pr: 7 }); return [r.ok, merges() - n, r.ok ? '' : /auto-rule: ([^)]*)/.exec(r.error)?.[1] || r.error]; };
    const out = {};
    out.plain = await go({});
    out.runs = await go({ checkRuns: [...green(100), red] });
    out.third = await go({ checkRuns: [...green(250), red] });
    out.statuses = await go({ statuses: [...st(30), { context: 'late', state: 'failure' }] });
    out.reviews = await go({ reviews: [ok1, ...Array(99).fill(comment), no] });
    out.manyGreen = await go({ checkRuns: green(250), statuses: st(65), reviews: [...Array(100).fill(comment), ok1] });
    out.short = await go({ checkRuns: green(5), checkTotal: 7 });
    out.endless = await go({ on: async (m, p, b, ok) => (p.endsWith('/check-runs') ? ok({ check_runs: green(100) }) : null) });
    out.gone = await go({ on: async (m, p, b, ok) => (p.endsWith('/check-runs') ? ok({ message: 'x' }) : null) });
    const before = calls.length; await go({}); out.calls = calls.slice(before).filter((c) => /check-runs|status|reviews/.test(c)).sort();
    emit(out);
  `);
  expect(o.plain).toEqual([true, 1, '']);
  for (const k of ['runs', 'third', 'statuses', 'reviews', 'short', 'endless', 'gone']) expect([k, o[k].slice(0, 2)]).toEqual([k, [false, 0]]);
  expect(o.runs[2]).toContain('check "ci" is failure');
  expect(o.reviews[2]).toContain('bob requested changes');
  expect(o.manyGreen).toEqual([true, 1, '']);
  expect(o.calls).toEqual(['GET /repos/o/app/commits/sha7/check-runs?per_page=100', 'GET /repos/o/app/commits/sha7/status', 'GET /repos/o/app/pulls/7/reviews?per_page=100']); // one page: the same calls as ever
});
