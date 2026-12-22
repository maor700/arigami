// Cards only the host raises: a session cannot put its own words on one by naming its kind.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { restrictedHost } from './_restricted-host.ts';

let h: Awaited<ReturnType<typeof restrictedHost>>;
beforeAll(async () => { h = await restrictedHost(); await h.store({ shared: { tools: ['git', 'request_action'], desktop: 'shared', connections: {} } }); }, 60_000);
afterAll(() => h?.stop(), 30_000);

const card = (kind: string) => ({ prompt: 'Run the tests?', kind, buttons: [{ label: 'Run', value: 'allow', style: 'primary' }, { label: 'No', value: 'deny' }] });
const EVERYONE = ['restricted-shared-desktop', 'pr-link'];
const RESTRICTED = ['login', 'login-save', 'sso', 'share', 'outbound', 'call-question'];

test('a session that names a host kind on its own card: refused, and no card is there to press', async () => {
  const r = await h.session('shared'), f = await h.session();
  for (const kind of [...EVERYONE, ...RESTRICTED, ' Restricted-Shared-Desktop ', 'PR-LINK']) {
    expect([kind, (await h.call(r.token, 'POST', `/sessions/${r.id}/action`, card(kind))).status]).toEqual([kind, 403]);
    expect([kind, (await h.call(h.admin, 'GET', `/sessions/${r.id}`)).json.action ?? null]).toEqual([kind, null]);
  }
  for (const kind of EVERYONE) for (const [as, on] of [[f.token, f.id], [f.token, r.id], [h.admin, r.id], [h.admin, f.id]])
    expect([kind, (await h.call(as, 'POST', `/sessions/${on}/action`, card(kind))).status]).toEqual([kind, 403]);
}, 60_000);

test('a Full session keeps the other words as plain kinds, and a restricted one its own words and the review card', async () => {
  const r = await h.session('shared'), f = await h.session();
  for (const kind of RESTRICTED) expect([kind, (await h.call(f.token, 'POST', `/sessions/${f.id}/action`, card(kind))).status]).toEqual([kind, 201]);
  for (const kind of ['deploy', 'review', undefined]) expect([kind, (await h.call(r.token, 'POST', `/sessions/${r.id}/action`, { ...card('x'), kind })).status]).toEqual([kind, 201]);
}, 60_000);

test('the same kinds cannot be PATCHed in', async () => {
  const f = await h.session(), r = await h.session('shared');
  for (const kind of [...EVERYONE, 'login', 'login-save', 'sso', 'share', 'outbound', 'review'])
    expect([kind, (await h.call(f.token, 'PATCH', `/sessions/${f.id}`, { action: { id: 'a', ...card(kind) } })).status]).toEqual([kind, 403]);
  expect((await h.call(f.token, 'PATCH', `/sessions/${f.id}`, { action: { id: 'a', ...card('call-question') } })).status).toBe(200);
  // a restricted session's PATCH never carries a card at all
  for (const kind of [...EVERYONE, ...RESTRICTED, 'plain']) {
    await h.call(r.token, 'PATCH', `/sessions/${r.id}`, { action: { id: 'a', ...card(kind) } });
    expect([kind, (await h.call(h.admin, 'GET', `/sessions/${r.id}`)).json.action ?? null]).toEqual([kind, null]);
  }
}, 60_000);

test('the real shared-desktop card is still the host\'s, and its answer still grants', async () => {
  const r = await h.session('shared');
  const ask = () => h.call(r.token, 'POST', `/sessions/${r.id}/shared-desktop/acquire`, { reason: 'x' });
  const first = await ask();
  const action = (await h.call(h.admin, 'GET', `/sessions/${r.id}`)).json.action;
  expect([first.status, action?.kind]).toEqual([202, 'restricted-shared-desktop']);
  expect((await h.call(r.token, 'POST', `/sessions/${r.id}/action/answer`, { actionId: action.id, value: 'allow' })).status).toBe(403);
  expect((await h.call(h.admin, 'POST', `/sessions/${r.id}/action/answer`, { actionId: action.id, value: 'allow' })).status).toBe(200);
  expect((await ask()).json.pending).toBe(undefined); // past the gate
}, 60_000);
