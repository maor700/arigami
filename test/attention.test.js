// The beep: once for each new request, never again for one that is still there or comes back as it was.
import { test, expect } from 'bun:test';
import { createBell } from '../web/src/lib/attention.js';

const NEED = new Set(['ask', 'approve', 'fail']);
const at = (state, since, reason = 'x') => ({ id: 's', sessionState: { state, reason, since } });
const bell = () => { const ring = createBell((s) => NEED.has(s.sessionState.state)); return (...s) => ring(s).length; };
const after = (...steps) => { const ring = bell(); ring(at('quiet', '00')); return steps.map((s) => ring(s)); };

test('what waits when the cockpit opens does not ring; a session that shows up later does', () => {
  const ring = bell();
  expect(ring()).toBe(0);
  expect(ring(at('approve', '01'))).toBe(0);
  expect(ring(at('approve', '01'), { ...at('ask', '02'), id: 'new' })).toBe(1);
});

test('every kind of request rings once, and not again while it stays', () => {
  for (const state of NEED) expect(after(at(state, '01'), at(state, '01'), at(state, '05'))).toEqual([1, 0, 0]);
});

test('a state that comes back as it was is not new; a later one is', () => {
  expect(after(at('approve', '01'), at('work', '02'), at('approve', '01'))).toEqual([1, 0, 0]);
  expect(after(at('ask', '01'), at('work', '02'), at('ask', '03'))).toEqual([1, 0, 1]);
});

test('a request behind another one: an older one is not new, a newer one is', () => {
  expect(after(at('ask', '03'), at('approve', '01'))).toEqual([1, 0]);
  expect(after(at('ask', '03'), at('approve', '04'))).toEqual([1, 1]);
});
