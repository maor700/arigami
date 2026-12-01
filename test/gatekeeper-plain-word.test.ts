// What an operator's message must be to count as an approval (extensions/gatekeeper/lib/decide.ts): the verb and nothing that could
// mean anything else; and an operator's later refusal takes it back.
import { test, expect, describe } from 'bun:test';
import * as D from '../extensions/gatekeeper/lib/decide.ts';
import { gatekeeper } from './_gatekeeper-net.ts';

const OP = 'UOPERATOR1', OP2 = 'UOPERATOR2', STRANGER = 'USTRANGER1', NOW = 1_800_000_000_000;
const tsAt = (minAgo: number) => ((NOW - minAgo * 60_000) / 1000).toFixed(6);
const THREAD = tsAt(120), B: D.Binding = { channel: 'CINCIDENT1', thread_ts: THREAD, by: 'admin', at: '' };
const root: D.SlackMessage = { ts: THREAD, bot_id: 'BSENTRY01', text: 'New issue' };
const m = (user: string, text: string, minAgo = 2, extra: Partial<D.SlackMessage> = {}): D.SlackMessage => ({ ts: tsAt(minAgo), user, text, thread_ts: THREAD, ...extra });
const q = (messages: D.SlackMessage[], over: Partial<D.ApprovalQuery> = {}): D.ApprovalVerdict =>
  D.findOperatorApproval({ action: 'github.merge', target: '12', binding: B, messages: [root, ...messages], operators: [OP, OP2], consumed: [], nowMs: NOW, maxAgeMin: 240, ...over });

describe('the plain forms', () => {
  for (const t of ['merge', 'Merge', 'MERGE!', 'merge.', ' merge ', 'merge #12', 'merge #12.', '#12 merge', 'please merge', 'merge please', 'please merge #12', 'ok, merge it', 'yes, merge #12', 'ok merge this now', 'go ahead and merge #12', 'approved, merge', 'lgtm, merge the PR', 'merge the pr #12', 'merge this pr, thanks', '<@UBOT00001> merge #12', '<@UBOT00001|bot> please merge'])
    test(`counts: ${t}`, () => expect(q([m(OP, t)])).toMatchObject({ ok: true, approver: OP }));
  test('the other actions\' verbs, and an installation\'s own', () => {
    for (const t of ['apply', 'apply filters', 'apply the filter', 'approved', 'ok, apply the change']) expect([t, q([m(OP, t)], { action: 'sentry.alerts', target: '55' }).ok]).toEqual([t, true]);
    expect(q([m(OP, 'revert #12 please')], { action: 'github.revert' }).ok).toBe(true);
    expect(q([m(OP, 'ship it')], { verbs: { 'github.merge': ['ship'] } }).ok).toBe(true);
  });
});

describe('not an approval', () => {
  for (const t of ['do not merge #12 yet', 'don\'t merge', 'don’t merge #12', 'dont merge', 'never merge this', 'not ready to merge', 'merge? no', 'no merge', 'cannot merge #12', 'hold the merge', 'wait, merge later', 'merge later', 'merge when green', 'merge if CI passes', 'merge after lunch', 'merge tomorrow', 'merge unless Dana objects', 'merge?', 'should we merge #12?', 'can you merge', 'why merge', 'who said merge', 'I would merge #12', 'we will merge it', 'merge conflict', 'the merge failed', 'merge #12 and #13', 'merge #12 #13', 'merge 12', 'merge pr 12',
    'merge main into it', 'approve, but do not merge', 'merge ❌', 'לא merge', 'merge לא', 'merge :x:', 'merge :no_entry:', ':thinking_face: merge', '~merge~', '*merge*', 'merge (not yet)', 'merge - no', 'merge/revert', 'un-merge', '`do not` merge', '```never``` merge', '> do not\nmerge', '&gt; no\nmerge', 'merge <https://github.com/o/app/pull/13|#12>', 'merge https://github.com/o/app/pull/13', 'merge <#C0123456|no>', 'merge <!here>', 'merge​', 'mеrge', 'merge #12a', 'merge #012', 'merge it into release', 'merge & deploy', 'go merge yourself', ''])
    test(`refused: ${JSON.stringify(t)}`, () => expect(q([m(OP, t)]).ok).toBe(false));
  test('a message pointed at by its ts is held to the same', () => {
    expect(q([m(OP, 'do not merge #12 yet')], { approvalTs: tsAt(2) })).toMatchObject({ ok: false, reason: expect.stringMatching(/only the plain word/) });
    expect(q([m(OP, 'merge #12')], { approvalTs: tsAt(2) }).ok).toBe(true);
  });
  test('a number it names is the target\'s, for every action', () => {
    expect(q([m(OP, 'merge #13')]).ok).toBe(false);
    expect(q([m(OP, 'apply #56')], { action: 'sentry.alerts', target: '55' }).ok).toBe(false);
    expect(q([m(OP, 'apply #55')], { action: 'sentry.alerts', target: '55' }).ok).toBe(true);
  });
});

describe('a later refusal takes it back', () => {
  for (const t of ['no', 'stop', 'wait', 'hold on', 'hold off on that', 'don\'t', 'don’t merge', 'do not merge #12', 'cancel', 'not yet', 'never mind', 'nevermind', 'abort', 'on second thought, leave it', 'merge only when green', 'is it merged? merge can wait', ':no_entry:', ':octagonal_sign: please', '🛑', '✋', 'לא', 'רגע', 'עצור', '> merge\nno', 'merge?', 'revoked', 'I take it back', 'stop <@UBOT00001>'])
    test(`vetoes: ${JSON.stringify(t)}`, () => {
      const v = q([m(OP, 'merge #12', 5), m(OP, t, 3)]);
      expect(v).toMatchObject({ ok: false, reason: expect.stringMatching(/took it back|later/) });
      expect(q([m(OP, 'merge #12', 5), m(OP2, t, 3)]).ok).toBe(false); // any operator's
      expect(q([m(OP, 'merge #12', 5), m(OP, t, 3)], { approvalTs: tsAt(5) }).ok).toBe(false); // pointed at, too
    });
  test('said again after the refusal, it counts; a refusal before it, a stranger\'s, one for another PR and one in another thread do not matter', () => {
    expect(q([m(OP, 'merge', 5), m(OP, 'wait', 4), m(OP, 'ok, merge', 3)])).toMatchObject({ ok: true, ts: tsAt(3) });
    expect(q([m(OP, 'wait', 6), m(OP, 'merge', 5)]).ok).toBe(true);
    expect(q([m(OP, 'merge', 5), m(STRANGER, 'stop, do not merge', 3)]).ok).toBe(true);
    expect(q([m(OP, 'merge', 5), m(OP, 'do not merge #13', 3)]).ok).toBe(true);
    expect(q([m(OP, 'merge', 5), m(OP, 'stop', 3, { thread_ts: tsAt(500) })]).ok).toBe(true);
    expect(q([m(OP, 'merge', 5), m(OP, 'thanks, looks good', 3)]).ok).toBe(true);
    expect(q([m(OP, 'merge', 5), m(OP, 'revert #11', 3)]).ok).toBe(true);
  });
  test('a used word does not stand in for one that was taken back', () => {
    expect(q([m(OP, 'merge', 9), m(OP, 'no', 7), m(OP, 'merge', 5)], { consumed: [`${B.channel}:${tsAt(5)}`] }).ok).toBe(false);
  });
});

test('through the tool: "do not merge #7 yet" merges nothing; nor does a word taken back; a thread too long to read whole approves nothing', () => {
  const o = gatekeeper(`
    const out = {};
    word('do not merge #7 yet', 9); out.not = [(await run('github_merge', { pr: 7 })).ok, merges()];
    word('merge #7', 8); word('wait', 7); out.back = [(await run('github_merge', { pr: 7 })).ok, merges()];
    for (let i = 0; i < 1500; i++) word('note ' + i, 6, 'USESSIONBOT', { bot_id: 'B1' });
    word('merge #7', 5); word('stop', 4); out.far = [(await run('github_merge', { pr: 7 })).ok, merges()]; // past the first thousand
    word('merge #7', 3); W.endless = true; const long = await run('github_merge', { pr: 7 }); out.long = [long.ok, /too long to read whole/.test(long.error), merges()];
    W.endless = false; out.plain = [(await run('github_merge', { pr: 7 })).ok, merges()];
    emit(out);
  `);
  expect(o).toEqual({ not: [false, 0], back: [false, 0], far: [false, 0], long: [false, true, 0], plain: [true, 1] });
});
