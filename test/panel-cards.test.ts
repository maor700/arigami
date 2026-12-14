// The agent's cards beside the chat: three at most, replaced in place, and closed for good by the owner only.
import { test, expect } from 'bun:test';
import { putCard, dropCard, MAX_PANEL_CARDS, type PanelCards } from '../server/panel-cards.ts';
import { runInChild } from './_child.js';

const UI = 'root = Stack([])';
const put = (s: PanelCards, id: string, title = id, at = 't') => putCard(s, { id, title, ui: UI }, at);
const after = (s: PanelCards, r: ReturnType<typeof put>): PanelCards => { if ('error' in r) throw new Error(r.error); return { ...s, ...r.patch }; };
const full = ['a', 'b', 'c'].reduce((s, id) => after(s, put(s, id)), {} as PanelCards);

test('the same id replaces the card where it stands', () => {
  const s = after(full, put(full, 'b', 'New name', 'later'));
  expect(s.panelCards!.map((c) => [c.id, c.title, c.at])).toEqual([['a', 'a', 't'], ['b', 'New name', 'later'], ['c', 'c', 't']]);
});

test('a fourth card is refused, and the answer names the ones to update', () => {
  expect(full.panelCards).toHaveLength(MAX_PANEL_CARDS);
  expect(put(full, 'd')).toEqual({ status: 409, error: expect.stringContaining('a, b, c') });
});

test('the owner closes a card for good: its id and its title stay refused', () => {
  const s = { ...full, ...dropCard({ ...full }, 'b', true)! };
  expect(s.panelCards!.map((c) => c.id)).toEqual(['a', 'c']);
  for (const r of [put(s, 'b', 'Another title'), put(s, 'b2', ' B ')]) expect(r).toMatchObject({ status: 409 });
  expect(put(s, 'b2', 'Something else')).toHaveProperty('patch');
});

test('the agent takes its own card down and may show it again', () => {
  const s = { ...full, ...dropCard(full, 'b', false)! };
  expect(s.panelDismissed).toBeUndefined();
  expect(put(s, 'b')).toHaveProperty('patch');
  expect(dropCard(full, 'nope', true)).toBeNull();
});

test('an id that is not a slug is refused', () => {
  for (const id of ['', 'A', '../x', 'a b', 'x'.repeat(41)]) expect(put({}, id)).toMatchObject({ status: 400 });
});

test('panel_card stays under the tightest allowlist, and a restricted session reaches its own cards only', () => {
  const r = runInChild(`
    const p = await import('./server/agent-policy.ts'), sp = await import('./server/session-profile.ts');
    const get = (id) => ({ id, profile: { name: 'p', talkTo: [] } });
    const ask = (id) => sp.scopeRefusal('me', 'PUT', '/__api/sessions/' + id + '/panel-cards/x', { getSession: get, toolAllowed: (_c, t) => p.toolAllowed({ tools: [] }, t) });
    emit([p.toolAllowed({ tools: [] }, 'panel_card'), ask('me'), !!ask('other')]);`);
  expect(r.out[0]).toEqual([true, null, true]);
});
