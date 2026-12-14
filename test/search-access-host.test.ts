// GET /__api/search must tell a caller nothing it could not already read: not a name, not a snippet, not a count, and not
// whether a word was said at all. So a refusal is compared byte for byte between a word that was said and one that was not.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { restrictedHost, until } from './_restricted-host.ts';
import * as cp from '../control-plane/src/handoff.ts';

const SECRET = 'search-access-test-secret-32-chars';
const SAID = 'pomegranate';
const UNSAID = 'persimmon';

let h: Awaited<ReturnType<typeof restrictedHost>>;
let full: { id: string; token: string };
let inner: { id: string; token: string };

const search = (headers: Record<string, string>, q: string, more = '&chats=1') =>
  fetch(`${h.base}/__api/search?q=${encodeURIComponent(q)}${more}`, { headers }).then(async (r) => ({ status: r.status, text: await r.text() }));
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const roster = (members: Record<string, 'admin' | 'user' | 'viewer'>, gen: number) =>
  fetch(`${h.base}/__api/auth/roster`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t: cp.mintRoster(SECRET, { gen, policy: 'explicit', defaultRole: null, members }) }) });
const signIn = async (email: string, role: 'user' | 'viewer') => {
  const r = await fetch(`${h.base}/__api/auth/handoff?t=${encodeURIComponent(cp.mint(SECRET, email, cp.DEFAULT_TTL_MS, role))}`, { redirect: 'manual' });
  return { cookie: String(r.headers.get('set-cookie') || '').split(';')[0] };
};

/** Refused, and the answer is the same whether or not the word exists. */
async function learnsNothing(headers: Record<string, string>, status: number) {
  for (const more of ['&chats=1', '']) {
    const [said, unsaid] = [await search(headers, SAID, more), await search(headers, UNSAID, more)];
    expect(said.status).toBe(status);
    expect(said).toEqual(unsaid);
    for (const secret of [SAID, full.id, 'count', 'Orchard']) expect(said.text).not.toContain(secret);
  }
}

beforeAll(async () => {
  h = await restrictedHost({ ARIGAMI_HANDOFF_SECRET: SECRET, ARIGAMI_SHARED_WORKSPACE: '1' });
  full = await h.session(undefined, { title: `Orchard ${SAID}` });
  inner = await h.session('restricted');
  expect((await h.call(h.admin, 'POST', `/sessions/${full.id}/message`, { text: `the ${SAID} ships on Monday` })).status).toBeLessThan(300);
  expect((await h.call(h.admin, 'POST', `/sessions/${inner.id}/message`, { text: `my own ${SAID}` })).status).toBeLessThan(300);
  await until(async () => (await h.call(h.admin, 'GET', `/search?q=${SAID}&chats=1`)).json?.chats?.groups?.length === 2);
}, 90_000);
afterAll(() => h?.stop(), 30_000);

test('the owner gets the sessions and the messages', async () => {
  const { status, json } = await h.call(h.admin, 'GET', `/search?q=${SAID}&chats=1`);
  expect(status).toBe(200);
  expect(json.sessions).toEqual([full.id]);
  expect(json.chats.groups.map((g: any) => g.sessionId).sort()).toEqual([full.id, inner.id].sort());
});

test('nobody signed in, a made-up cookie and a made-up token learn nothing', async () => {
  await learnsNothing({}, 401);
  await learnsNothing({ cookie: 'arigami_sid=not-a-session' }, 401);
  await learnsNothing(bearer('arigami_pat_not-a-token'), 401);
});

test("a restricted session's token learns nothing, not even about what it wrote itself", async () => {
  await learnsNothing(bearer(inner.token), 403);
});

test('an API token learns nothing, whoever it belongs to', async () => {
  const { json } = await h.call(h.admin, 'POST', '/auth/tokens', { label: 'script' });
  expect((await fetch(`${h.base}/__api/sessions`, { headers: bearer(json.token) })).status).toBe(200); // the token itself is good
  await learnsNothing(bearer(json.token), 403);
});

test('a member of the workspace sees what the list shows them, and nothing from the moment they are removed', async () => {
  for (const [i, role] of (['user', 'viewer'] as const).entries()) {
    const email = `${role}@example.com`;
    expect((await roster({ 'owner@example.com': 'admin', [email]: role }, i * 2 + 1)).status).toBe(200);
    const who = await signIn(email, role);
    expect((await search(who, SAID)).status).toBe(200);
    expect((await roster({ 'owner@example.com': 'admin' }, i * 2 + 2)).status).toBe(200);
    await learnsNothing(who, 401);
  }
}, 30_000);

test('a deleted session is gone from the results and from the counts', async () => {
  const gone = await h.session(undefined, { title: 'Short lived' });
  await h.call(h.admin, 'POST', `/sessions/${gone.id}/message`, { text: 'a tangerine nobody else mentioned' });
  const groups = async () => (await h.call(h.admin, 'GET', '/search?q=tangerine&chats=1')).json.chats.groups;
  await until(async () => (await groups()).length === 1);
  expect((await h.call(h.admin, 'DELETE', `/sessions/${gone.id}`)).status).toBeLessThan(300);
  expect(await groups()).toEqual([]);
}, 30_000);
