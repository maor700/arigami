// The project view's groups: every task is in exactly one, and a task is finished only when its work is in.
import { test, expect } from 'bun:test';
import { projectRows, progressOf, outputsOf, resultLine } from '../web/src/lib/project-plan.js';

const node = (id, state, extra = {}) => ({ id, state, deps: [], ...extra });
const child = (id, extra = {}) => ({ id, title: `Session ${id}`, subtask: null, archived: false, claude_state: 'idle', branch: null, result: null, review: null, merged: null, ...extra });
const live = (id, state, extra = {}, reason = 'x') => ({ id, title: `Live ${id}`, sessionState: { state, reason }, ...extra });
const groups = (data, sessions) => Object.fromEntries(projectRows(data, sessions).map((r) => [r.id, r.group]));

test('the groups follow the session, not only what the plan says', () => {
  const nodes = [node('a', 'running', { worker: 's1' }), node('b', 'running', { worker: 's2' }), node('c', 'pending'), node('d', 'done', { worker: 's4' }), node('e', 'running', { worker: 's5' }), node('f', 'in_progress', { worker: 'gone' })];
  const children = ['s1', 's2', 's4', 's5'].map((id) => child(id));
  const sessions = [live('s1', 'work'), live('s2', 'ask'), live('s4', 'quiet'), live('s5', 'fail')];
  expect(groups({ plan: { nodes }, children }, sessions)).toEqual({ a: 'work', b: 'need', c: 'next', d: 'finished', e: 'need', f: 'work' });
});

test('a task whose branch waits for a merge is not finished', () => {
  const nodes = [node('a', 'done', { worker: 's1' })];
  const at = (over, state, reason, extra) => groups({ plan: { nodes }, children: [child('s1', { branch: 'child/a', ...over })] }, [live('s1', state, extra, reason)]).a;
  expect(at({ review: { state: 'approved' } }, 'approve', 'merge-pending')).toBe('need');
  expect(at({ review: { state: 'approved' } }, 'merge', 'merge-pending')).toBe('need'); // a host up to 0.38
  expect(at({ review: { state: 'approved' } }, 'wait')).toBe('work'); // the pull request is not merged yet
  expect(at({}, 'approve')).toBe('need'); // the review card is still open
  expect(at({ review: { state: 'approved' }, merged: { sha: 'x' } }, 'quiet')).toBe('finished');
  expect(at({ review: { state: 'approved' } }, 'quiet', 'idle', { statuses: [{ pr: { stage: 'merged' } }] })).toBe('finished'); // merged on GitHub
  expect(at({ branch: null }, 'ask', 'needs-answer', { statuses: [{ pr: { stage: 'approved' } }] })).toBe('need'); // only a pull request: the chat asks for the merge
  expect(at({}, 'quiet')).toBe('finished'); // merged by an integration worker: nothing waits for the owner
  expect(at({ review: { state: 'approved' }, archived: true }, 'quiet')).toBe('finished');
});

test('the plan says when its task is finished. A session with no task in the plan says it itself, and a new answer does not', () => {
  const data = { plan: { nodes: [node('a', 'running', { worker: 's1' })] }, children: ['s1', 's2', 's3'].map((id) => child(id)) };
  expect(groups(data, [live('s1', 'finished'), live('s2', 'finished'), live('s3', 'done')])).toEqual({ a: 'work', s2: 'finished', s3: 'work' });
});

test('a blocked task is shown once, and goes to "working" when its session works again', () => {
  const data = { plan: { nodes: [node('a', 'blocked', { worker: 's1' })] }, children: [child('s1', { result: { state: 'blocked', note: 'no key' } })] };
  const rows = projectRows(data, [live('s1', 'quiet')]);
  expect(rows.map((r) => [r.id, r.group])).toEqual([['a', 'need']]);
  expect(resultLine(rows[0])).toBe('no key');
  expect(groups(data, [live('s1', 'work')]).a).toBe('work');
  expect(groups({ plan: { nodes: [node('a', 'blocked')] }, children: [] }).a).toBe('need');
});

test('names: the title of the plan, then the session, then the id in words; what comes next names what it waits for', () => {
  const nodes = [node('cart-total', 'done'), node('b', 'running', { worker: 's1' }), node('c', 'running', { title: 'Pay with a card', worker: 's2' }), node('d', 'pending', { deps: ['cart-total', 'b', 'c', 'nope'] })];
  const rows = projectRows({ plan: { nodes }, children: [child('s1'), child('s2')] }, [live('s1', 'work'), live('s2', 'work')]);
  expect(rows.map((r) => r.title)).toEqual(['Cart total', 'Live s1', 'Pay with a card', 'D']);
  expect(rows[3].after).toEqual(['Live s1', 'Pay with a card']);
});

test('a session the plan does not name gets a row; a worker is found by its subtask', () => {
  const data = { plan: { nodes: [node('a', 'running')] }, children: [child('s1', { subtask: 'a' }), child('s2', { result: { state: 'done' } }), child('s3')] };
  const rows = projectRows(data, [live('s1', 'work'), live('s3', 'wait')]);
  expect(rows.map((r) => [r.id, r.child?.id, r.group])).toEqual([['a', 's1', 'work'], ['s2', 's2', 'finished'], ['s3', 's3', 'work']]);
  expect(projectRows({ plan: null })).toEqual([]);
});

test('progress leaves a cancelled task out, and outputs are the newest first', () => {
  const nodes = [node('a', 'done'), node('b', 'cancelled'), node('c', 'pending')];
  expect(progressOf(projectRows({ plan: { nodes } }))).toEqual({ done: 1, total: 2 });
  const o = outputsOf({ outputs: [{ id: 'x', at: '2026-01-02' }], children: [{ id: 's1', outputs: [{ id: 'y', at: '2026-01-03' }, { id: 'z', at: '2026-01-01' }] }, { id: 's2' }] });
  expect(o.map((x) => [x.id, x.from])).toEqual([['y', 's1'], ['x', null], ['z', 's1']]);
});

test('without a plan: merged work is finished, and work that is on its branch only waits for the owner', () => {
  const at = (over, state, reason) => groups({ plan: null, children: [child('s1', { branch: 'child/a', ...over })] }, [live('s1', state, {}, reason)]).s1;
  expect(at({ merged: { sha: 'x' }, review: { state: 'approved' } }, 'quiet')).toBe('finished');
  expect(at({ merged: { sha: 'x' } }, 'work')).toBe('work');
  expect(at({ result: { state: 'done' }, unmerged: 2 }, 'finished')).toBe('need');
  expect(at({ result: { state: 'done' }, unmerged: 2 }, 'work')).not.toBe('need');
  expect(at({ result: { state: 'done' } }, 'finished')).toBe('finished');
});
