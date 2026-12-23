// The "merge" mark of a session that the owner approved here, when the session has a pull request: the pull request decides.
import { test, expect } from 'bun:test';
import path from 'node:path';
import recorded from './fixtures/github/pr-stages.json';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const pr = (n: number, more: Record<string, unknown> = {}) => ({ ...(recorded.data as any)[`p${n - 1}`].pullRequest, ...more });
const RED = { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } };
const ANSWERS: Record<string, unknown> = { draft: pr(1), opened: pr(2), review: pr(3), changes: pr(4), rereview: pr(5), 'approved, red CI': pr(6, RED), 'approved, ready': pr(6), merged: pr(7), closed: pr(8), 'not there': null, 'no answer': 'down' };

function run(body: string): any {
  const dir = tmpDir('merge-mark-');
  const r = runInChild(`
    const gql = await import('./server/lib/gh-graphql.ts');
    const st = await import('./server/state.ts');
    const prs = await import('./server/pr-status.ts');
    const sup = await import('./server/supervisor-loop.ts');
    const answers = ${JSON.stringify(ANSWERS)}, names = Object.keys(answers);
    const at = '2026-01-01T08:00:00.000Z', url = (n) => 'https://github.com/acme/web/pull/' + n;
    gql.setGhGraphqlRunner(async (args) => {
      const asked = args.filter((a) => /^n\\d+=/.test(a)).map((a) => Number(a.split('=')[1])), data = { viewer: { login: 'octo-dev' } }, errors = [];
      asked.forEach((n, i) => {
        const a = answers[names[n - 1]];
        if (a && a !== 'down') data['p' + i] = { pullRequest: { ...a, number: n, url: url(n) } };
        else errors.push({ path: ['p' + i], message: 'x', ...(a ? {} : { type: 'NOT_FOUND' }) });
      });
      return JSON.stringify({ data, errors });
    });
    // what the record holds when the host starts: an approval from before the push, and what the chat said after it
    const make = (metadata, kind = 'waiting') => {
      const id = st.createSession({ title: 'x', cwd: process.env.ARIGAMI_DIR, metadata: { branch: 'feat/x', base: 'main', review: { state: 'approved', at }, ...metadata } }).id;
      st.setStanding(id, { finishedAt: at, chatOutcome: { kind, atSeq: 1, at } });
      return id;
    };
    const mark = (id) => { const s = st.toWireSession(st.getSession(id)).sessionState; return s.state + ':' + s.reason; };
    ${body}`, { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_STATE_FILE: path.join(dir, 'state.json'), ARIGAMI_CHAT_DIR: path.join(dir, 'chat'), ARIGAMI_CLAUDE_BIN: '/bin/false' }) as any;
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

test('an approval from before the push: the pull request says if the merge is left, and else the session shows what its chat says', () => {
  const o = run(`
    const ids = names.map((_, i) => make({ pr: url(i + 1) }));
    const before = ids.map(mark);
    prs.startPrStatus();
    await Bun.sleep(1500);
    const waits = (await sup.healthSnapshot()).waiting.map((w) => [st.getSession(w.sessionId).metadata.pr, w.kind]);
    emit({ waits, before, after: Object.fromEntries(names.map((n, i) => [n, mark(ids[i])])), asks: mark(make({ pr: url(4) }, 'needs_answer')) });
  `);
  expect(new Set(o.before)).toEqual(new Set(['wait:declared']));
  expect(o.after).toEqual(Object.fromEntries(Object.keys(ANSWERS).map((n) => [n, n === 'approved, ready' ? 'merge:merge-pending' : 'wait:declared'])));
  expect(o.asks).toBe('ask:needs-answer');
  expect(o.waits).toEqual([['https://github.com/acme/web/pull/7', 'merge']]);
});

test('no pull request: the merge is left. One that was found by the branch decides too, now and after the next start', () => {
  const o = run(`
    const none = make({}), found = make({});
    const stage = (n) => ({ id: 'changes', url: url(n), pr: { number: n, url: url(n), stage: 'changes', branch: 'feat/x' }, mergeReady: false });
    const before = mark(found);
    st.setSessionStatus(found, 'github', stage(4));
    const after = mark(found);
    st.flushState();
    const kept = JSON.parse(await Bun.file(process.env.ARIGAMI_STATE_FILE).text());
    emit({ none: mark(none), before, after, kept: JSON.stringify(kept).includes('"mergeReady":false'), link: 'pr' in st.getSession(found).metadata });
  `);
  expect(o).toEqual({ none: 'merge:merge-pending', before: 'merge:merge-pending', after: 'wait:declared', kept: true, link: false });
});
