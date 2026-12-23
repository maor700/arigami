// The state of a session that the owner approved here, and of one whose work is merged. A pull request says itself where it is.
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

test('an approval from before the push: a session with a pull request shows what its chat says, and a merged one is completed', () => {
  const o = run(`
    const ids = names.map((_, i) => make({ pr: url(i + 1) }));
    const before = ids.map(mark);
    prs.startPrStatus();
    const read = (i) => ['not there', 'no answer'].includes(names[i]) || !!st.getSession(ids[i]).sourceStatuses?.github;
    for (let n = 0; n < 200 && !ids.every((_, i) => read(i)); n++) await Bun.sleep(50);
    const waits = (await sup.healthSnapshot()).waiting.map((w) => [st.getSession(w.sessionId).metadata.pr, w.kind]);
    emit({ waits, before, after: Object.fromEntries(names.map((n, i) => [n, mark(ids[i])])), asks: mark(make({ pr: url(4) }, 'needs_answer')) });
  `);
  expect(new Set(o.before)).toEqual(new Set(['wait:declared']));
  expect(o.after).toEqual(Object.fromEntries(Object.keys(ANSWERS).map((n) => [n, n === 'merged' ? 'done:merged' : 'wait:declared'])));
  expect(o.asks).toBe('ask:needs-answer');
  expect(o.waits).toEqual([]);
});

test('no pull request: the merge is left. One that was found by the branch says it itself, now and after the next start', () => {
  const o = run(`
    const none = make({}), found = make({});
    const stage = (n) => ({ id: 'changes', url: url(n), pr: { number: n, url: url(n), stage: 'changes', branch: 'feat/x' }, completed: false });
    const before = mark(found);
    st.setSessionStatus(found, 'github', stage(4));
    const after = mark(found);
    st.flushState();
    const kept = JSON.parse(await Bun.file(process.env.ARIGAMI_STATE_FILE).text());
    emit({ none: mark(none), before, after, kept: JSON.stringify(kept).includes('"completed":false'), link: 'pr' in st.getSession(found).metadata });
  `);
  expect(o).toEqual({ none: 'approve:merge-pending', before: 'approve:merge-pending', after: 'wait:declared', kept: true, link: false });
});

test('merged here: completed also after the owner opened it, until a turn after the merge waits or the next pull request comes', () => {
  const o = run(`
    const t = (h) => '2026-01-01T' + h + ':00:00.000Z';
    const id = make({ merged: { at: t(10) } });
    const out = [mark(id)];
    const now = (patch) => { st.setStanding(id, patch); out.push(mark(id)); };
    now({ seenAt: t(11) });
    now({ finishedAt: t(12), chatOutcome: { kind: 'waiting', atSeq: 2, at: t(12) } });
    now({ finishedAt: t(13), chatOutcome: { kind: 'finished', atSeq: 3, at: t(13) } });
    now({ seenAt: t(14) });
    st.setSessionStatus(id, 'github', { id: 'review', at: t(15), url: url(3), completed: false });
    out.push(mark(id));
    st.setSessionStatus(id, 'github', { id: 'merged', at: t(16), url: url(3), completed: true });
    out.push(mark(id));
    emit(out);
  `);
  expect(o).toEqual(['done:merged', 'done:merged', 'wait:declared', 'done:finished', 'done:merged', 'quiet:idle', 'done:merged']);
});

test('the supervisor sends no stall nudge to a worker that waits, is completed or was approved', () => {
  const o = run(`
    const { classify, DEFAULT_THRESHOLDS } = await import('./server/supervisor.ts');
    const claude = await import('./server/claude.js');
    const worker = (metadata, kind, stored) => {
      const id = make({ master: 'm', review: null, ...metadata }, kind);
      claude.appendChat(id, { kind: 'user', text: 'q' });
      claude.appendChat(id, { kind: 'result', text: '' });
      st.setStanding(id, { finishedAt: at, chatOutcome: { kind, atSeq: 1, at } });
      if (stored) st.setSessionStatus(id, 'github', stored);
      const c = classify(sup.viewOf(st.getSession(id)), { ...DEFAULT_THRESHOLDS, now: Date.now() + 86_400_000 });
      return c.state + ':' + c.reason;
    };
    emit({
      nobodyWaits: worker({}, 'finished').split(':')[0],
      openPr: worker({ pr: url(2) }, 'finished', { id: 'opened', completed: false }).split(':')[0],
      waits: worker({ pr: url(3) }, 'waiting', { id: 'review', completed: false }),
      mergedOnGitHub: worker({ pr: url(7) }, 'finished', { id: 'merged', completed: true }),
      mergedHere: worker({ merged: { at } }, 'finished'),
      approvedPr: worker({ pr: url(2), review: { state: 'approved', at } }, 'finished', { id: 'opened', completed: false }),
      approvedBranch: worker({ review: { state: 'approved', at } }, 'finished').split(':')[0],
    });
  `);
  expect(o).toEqual({ nobodyWaits: 'STALLED', openPr: 'STALLED', waits: 'IDLE_OK:waiting', mergedOnGitHub: 'IDLE_OK:completed', mergedHere: 'IDLE_OK:completed', approvedPr: 'IDLE_OK:approved', approvedBranch: 'WAITING_HUMAN' });
});

test('what the owner changed for the state "merge" of an older host is dropped, and an own state with the icon "merge" stays', () => {
  const o = run(`
    const fs = await import('node:fs');
    const own = await import('./server/own-states.ts');
    const mine = { id: 'own_1', name: 'In the shop', icon: 'merge', color: 'merge', group: 'progress' };
    fs.writeFileSync(process.env.ARIGAMI_DIR + '/states.json', JSON.stringify({ states: [{ id: 'merge', name: 'Ship it', icon: 'send', color: 'work', group: 'need', hidden: true }, mine, { id: 'done', name: 'In', icon: 'done', color: 'done', group: 'done' }] }));
    const list = own.listStates();
    emit({ ids: list.map((s) => s.id), mine: list.find((s) => s.id === 'own_1'), done: list.find((s) => s.id === 'done').name });
  `);
  expect(o).toEqual({ ids: ['screen', 'ask', 'approve', 'fail', 'work', 'wait', 'done', 'own_1'], mine: { id: 'own_1', name: 'In the shop', icon: 'merge', color: 'merge', group: 'progress' }, done: 'In' });
});
