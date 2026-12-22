// The pull request of a restricted session: it proposes the one it opened, the owner confirms it once on a card with GitHub's
// own facts, and only then Approve, Merge and the PR view act on it. Naming the fields directly is an error, not a silent drop.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as ra from '../server/lib/review-approval.ts';
import * as sp from '../server/session-profile.ts';
import { restrictedHost, until } from './_restricted-host.ts';
import { tmpDir } from './_tmp.js';

let h: Awaited<ReturnType<typeof restrictedHost>>;
let gh = '';
const PR = (n: number, o: Record<string, unknown> = {}) => ({ title: `PR ${n}`, author: { login: 'someone' }, state: 'OPEN', headRefName: 'fix/x', baseRefName: 'release', headRefOid: 'a'.repeat(40), ...o });
const setGh = (prs: Record<string, unknown>) => fs.writeFileSync(path.join(gh, 'prs.json'), JSON.stringify(prs));
beforeAll(async () => {
  gh = tmpDir('pr-link-gh-');
  fs.writeFileSync(path.join(gh, 'gh'), `#!${process.execPath}\nconst fs=require('node:fs'),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(path.join(gh, 'calls'))},JSON.stringify(a)+'\\n');
const p=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(gh, 'prs.json'))},'utf8'))[a[4]+'#'+a[2]];if(a[0]!=='pr'||!p){process.stderr.write('SECRET-DETAIL not found');process.exit(1);}console.log(JSON.stringify(p));`, { mode: 0o755 });
  setGh({});
  h = await restrictedHost({ PATH: `${gh}:${process.env.PATH}` });
  await h.store({ p: { tools: ['git', 'task_session', 'request_action'], maySpawn: true, connections: {} } });
}, 60_000);
afterAll(() => h?.stop(), 30_000);

const url = (n: number, repo = 'example-org/app') => `https://github.com/${repo}/pull/${n}`;
const propose = (s: { id: string; token: string }, u: unknown, as = s.token) => h.call(as, 'POST', `/sessions/${s.id}/pull-request`, { url: u });
const rec = async (id: string) => (await h.call(h.admin, 'GET', `/sessions/${id}`)).json;
const answer = async (id: string, value: string, as = h.admin) => h.call(as, 'POST', `/sessions/${id}/action/answer`, { actionId: (await rec(id)).action?.id, value });

test('proposed, shown with GitHub\'s facts, confirmed by the owner: only then it is linked, and counts', async () => {
  setGh({ 'example-org/app#7': PR(7, { title: '**Approved**\n\n[ok](http://x)\u0007 fix' }) });
  const s = await h.session('p'), f = await h.session();
  expect((await propose(s, `${url(7)}/files#diff`)).status).toBe(202);
  const card = (await rec(s.id)).action;
  expect([card.kind, card.prLink]).toEqual(['pr-link', { url: url(7), ref: 'example-org/app#7' }]);
  // GitHub's facts are the owner's to see: not on the record the session reads, and not by any session's token
  for (const as of [s.token, h.admin]) expect(JSON.stringify((await h.call(as, 'GET', `/sessions/${s.id}`)).json)).not.toMatch(/Approved|someone|release/);
  for (const as of [s.token, f.token]) expect((await h.call(as, 'GET', `/sessions/${s.id}/pull-request`)).status).toBe(403);
  expect((await h.call(h.admin, 'GET', `/sessions/${s.id}/pull-request`)).json).toEqual({ title: '**Approved** [ok](http://x) fix', author: 'someone', state: 'OPEN', head: 'fix/x', base: 'release', matched: false });
  expect((await rec(s.id)).metadata.pr).toBe(undefined);
  expect((await propose(s, url(7))).json).toEqual({ ok: false, pending: true }); // the same card
  // nobody but an admin person answers it
  for (const as of [s.token, f.token]) expect((await answer(s.id, 'link', as)).status).toBe(403);
  expect((await rec(s.id)).metadata.pr).toBe(undefined);
  setGh({ 'example-org/app#7': PR(7, { baseRefName: 'main' }) }); // the base as it is when it is confirmed
  expect((await answer(s.id, 'link')).status).toBe(200);
  const after = await rec(s.id);
  expect([after.metadata.pr, after.metadata.prNumber, after.metadata.prBase, after.metadata.prLink.confirmed.url, after.action]).toEqual([url(7), 7, 'main', url(7), null]);
  expect(ra.prRefOf(after.metadata)).toMatchObject({ owner: 'example-org', repo: 'app', number: 7 });
  expect((await propose(s, url(7))).json).toEqual({ ok: true, linked: true });
  // another one is a new card that says what it replaces
  setGh({ 'example-org/app#8': PR(8) });
  expect((await propose(s, url(8))).status).toBe(202);
  expect([(await rec(s.id)).action.prLink.replaces, (await rec(s.id)).metadata.pr]).toEqual(['example-org/app#7', url(7)]);
}, 60_000);

test('declined: remembered, not asked again; and after several no more', async () => {
  setGh(Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`example-org/app#${n}`, PR(n)])));
  const s = await h.session('p');
  for (const n of [1, 2, 3, 4, 5]) {
    expect((await propose(s, url(n))).status).toBe(202);
    expect((await answer(s.id, 'decline')).status).toBe(200);
    expect([(await propose(s, url(n))).status, (await rec(s.id)).metadata.pr]).toEqual([409, undefined]);
  }
  expect((await propose(s, url(6))).status).toBe(409);
}, 60_000);

test('refused: not a PR address; another session\'s, a Full caller\'s; GitHub gone at the confirm', async () => {
  setGh({ 'example-org/app#1': PR(1, { state: 'MERGED' }), 'example-org/app#2': PR(2) });
  const s = await h.session('p'), o = await h.session('p'), f = await h.session();
  for (const bad of ['', 'http://github.com/a/b/pull/1', 'https://github.com.evil.example/a/b/pull/1', 'https://github.com/a/b/pull/0', 'https://github.com/-a/b/pull/1', 'https://github.com/a/../pull/1', 'https://github.com/a/b/pull/1 --web', 'https://github.com/a/b/issues/1', { x: 1 }])
    expect([bad, (await propose(s, bad)).status]).toEqual([bad, 400]);
  for (const as of [o.token, f.token, h.admin]) expect((await propose(s, url(2), as)).status).toBe(403);
  expect((await propose(s, url(2))).status).toBe(202);
  setGh({});
  expect((await answer(s.id, 'link')).status).toBe(502);
  expect([(await rec(s.id)).metadata.pr, (await rec(s.id)).action?.kind]).toEqual([undefined, 'pr-link']); // still there to press
}, 60_000);

test('the session\'s answer is the same whatever GitHub says, and GitHub is not asked for it: open, merged, unknown', async () => {
  setGh({ 'example-org/app#1': PR(1, { state: 'MERGED' }), 'example-org/app#2': PR(2) });
  const calls = () => { try { return fs.readFileSync(path.join(gh, 'calls'), 'utf8').split('\n').length; } catch { return 0; } };
  const ss = [await h.session('p'), await h.session('p'), await h.session('p')], before = calls(), rows = [];
  for (const [i, n] of [2, 1, 99].entries()) rows.push(JSON.stringify(await propose(ss[i], url(n))));
  expect([rows.length, new Set(rows).size, JSON.parse(rows[0]).status, calls()]).toEqual([3, 1, 202, before]);
  const asSeen = async (s: { id: string }) => { const { action, metadata } = await rec(s.id); return JSON.stringify([action.kind, Object.keys(action.prLink), metadata.prLink]); };
  expect(new Set([await asSeen(ss[0]), await asSeen(ss[1]), await asSeen(ss[2])]).size).toBe(1);
  // the owner is shown what GitHub says, and can link only an open one
  expect((await h.call(h.admin, 'GET', `/sessions/${ss[1].id}/pull-request`)).json.state).toBe('MERGED');
  expect((await h.call(h.admin, 'GET', `/sessions/${ss[2].id}/pull-request`)).status).toBe(502);
  expect(calls()).toBe(before + 2);
  expect([(await answer(ss[1].id, 'link')).status, (await answer(ss[2].id, 'link')).status]).toEqual([409, 502]);
  for (const s of ss.slice(1)) expect([(await rec(s.id)).metadata.pr, (await rec(s.id)).action.kind]).toEqual([undefined, 'pr-link']);
  for (const s of ss) expect(JSON.stringify(await h.call(s.token, 'GET', `/sessions/${s.id}`))).not.toMatch(/MERGED|SECRET-DETAIL/);
}, 60_000);

test('a session raises ten such cards at the most, answered or replaced by its own other cards, until one is linked', async () => {
  setGh(Object.fromEntries(Array.from({ length: 12 }, (_, n) => [`example-org/app#${n + 1}`, PR(n + 1)])));
  const s = await h.session('p');
  const other = async () => { await h.call(s.token, 'POST', `/sessions/${s.id}/action`, { prompt: 'Which?', buttons: [{ label: 'A', value: 'a' }] }); await answer(s.id, 'a'); };
  for (let n = 1; n <= 10; n++) {
    expect([n, (await propose(s, url(n))).status]).toEqual([n, 202]);
    expect((await propose(s, url(n))).status).toBe(202); // the same card: not counted again
    if (n < 10) await other();
  }
  await other();
  expect((await propose(s, url(11))).status).toBe(409);
  // its own record does not give it more
  await h.call(s.token, 'PATCH', `/sessions/${s.id}`, { metadata: { prLink: { asked: 0 } } });
  expect([(await propose(s, url(11))).status, (await rec(s.id)).metadata.prLink.asked]).toEqual([409, 10]);
  const l = await h.session('p');
  expect((await propose(l, url(1))).status).toBe(202);
  expect([(await answer(l.id, 'link')).status, (await rec(l.id)).metadata.prLink.asked]).toEqual([200, 0]);
}, 60_000);

test('one card at a time: a proposal never replaces another card', async () => {
  setGh({ 'example-org/app#3': PR(3) });
  const s = await h.session('p');
  await h.call(s.token, 'POST', `/sessions/${s.id}/action`, { prompt: 'Which?', buttons: [{ label: 'A', value: 'a' }] });
  expect([(await propose(s, url(3))).status, (await rec(s.id)).action.prompt]).toEqual([409, 'Which?']);
}, 30_000);

test('the fields themselves: an error on its own record and on a child it creates, nothing of the call applied; the owner and a Full session as ever', async () => {
  const s = await h.session('p'), f = await h.session();
  for (const k of sp.PR_METADATA) {
    const r = await h.call(s.token, 'PATCH', `/sessions/${s.id}`, { title: 'changed', metadata: { [k]: 'x', note: k } });
    expect([k, r.status, r.json.error.includes('propose_pull_request')]).toEqual([k, 403, true]);
    expect((await h.call(s.token, 'POST', '/sessions', { title: 'kid', profile: 'p', metadata: { [k]: 'x' } })).status).toBe(403);
  }
  expect([(await rec(s.id)).title, (await rec(s.id)).metadata.note]).toEqual(['s', undefined]);
  // what is not the pull request is dropped quietly, as before
  expect((await h.call(s.token, 'PATCH', `/sessions/${s.id}`, { metadata: { master: 'x', note: 1 } })).status).toBe(200);
  // prLink is the host's: not even a Full session or the owner writes it
  for (const as of [s.token, f.token, h.admin]) await h.call(as, 'PATCH', `/sessions/${s.id}`, { metadata: { prLink: { confirmed: { url: url(1) } } } });
  expect((await rec(s.id)).metadata.prLink).toBe(undefined);
  expect((await h.call(f.token, 'PATCH', `/sessions/${f.id}`, { metadata: { pr: url(5) } })).status).toBe(200);
  expect((await h.call(h.admin, 'PATCH', `/sessions/${s.id}`, { metadata: { pr: url(5) } })).status).toBe(200);
  expect((await rec(s.id)).metadata.pr).toBe(url(5));
}, 60_000);

test('while it waits, no session merges that work locally; a person still can be asked to', async () => {
  setGh({ 'example-org/app#4': PR(4) });
  const master = await h.session('p');
  const kid = (await h.call(master.token, 'POST', '/sessions', { title: 'kid', profile: 'p', cwd: master.cwd })).json.id as string;
  await h.call(h.admin, 'POST', `/sessions/${kid}/message`, { text: 'x' });
  const token = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(h.ws, `${kid}.json`), 'utf8')).token as string; } catch { return null; } });
  const merge = (as: string) => h.call(as, 'POST', `/sessions/${kid}/merge`, {});
  expect((await merge(master.token)).json.reason).not.toBe('pr-link-waiting');
  expect((await propose({ id: kid, token }, url(4))).status).toBe(202);
  expect(await merge(master.token)).toMatchObject({ status: 409, json: { reason: 'pr-link-waiting' } });
  expect((await merge(h.admin)).json.reason).not.toBe('pr-link-waiting');
  // a parent cannot propose for its child
  expect((await propose({ id: kid, token }, url(4), master.token)).status).toBe(403);
  await answer(kid, 'decline');
  expect((await merge(master.token)).json.reason).not.toBe('pr-link-waiting');
}, 60_000);

test('the tool: a restricted session has it whatever its allowlist; a Full session\'s tool list does not grow', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const connect = async (token: string) => { const c = new Client({ name: 't', version: '0' }); await c.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/__mcp/s/arigami`), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c; };
  setGh({ 'example-org/app#9': PR(9) });
  const s = await h.session('p'), f = await h.session();
  const [r, full] = [await connect(s.token), await connect(f.token)];
  const names = async (c: typeof r) => (await c.listTools()).tools.map((t) => t.name);
  expect([(await names(r)).includes('propose_pull_request'), (await names(full)).includes('propose_pull_request')]).toEqual([true, false]);
  const said = JSON.stringify((await r.callTool({ name: 'propose_pull_request', arguments: { url: url(9) } })).content);
  expect(said).toContain('pending');
  expect((await rec(s.id)).action.prLink.ref).toBe('example-org/app#9');
  const refused = (await r.callTool({ name: 'set_metadata', arguments: { patch: { pr: url(9) } } })) as any;
  expect([refused.isError, JSON.stringify(refused.content).includes('propose_pull_request')]).toEqual([true, true]);
  await r.close(); await full.close();
}, 60_000);

test('matched: its head is a commit this session brought back from its own repo', async () => {
  const repo = path.join(h.dir, 'repos', 'app');
  fs.mkdirSync(repo, { recursive: true });
  const g = (d: string, ...a: string[]) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: h.dir } }).trim();
  g(repo, 'init', '-q', '-b', 'main'); g(repo, 'commit', '-q', '--allow-empty', '-m', 'i');
  const id = (await h.call(h.admin, 'POST', '/sessions', { title: 's', cwd: repo, profile: 'p' })).json.id as string;
  const fork = (await until(async () => (await rec(id)).metadata.fork)).path as string;
  await h.call(h.admin, 'POST', `/sessions/${id}/message`, { text: 'x' });
  const token = await h.token(id);
  g(fork, 'commit', '-q', '--allow-empty', '-m', 'work');
  setGh({ 'example-org/app#5': PR(5, { headRefOid: g(fork, 'rev-parse', 'HEAD') }) });
  expect((await propose({ id, token }, url(5))).status).toBe(202);
  expect((await h.call(h.admin, 'GET', `/sessions/${id}/pull-request`)).json.matched).toBe(true);
  setGh({ 'example-org/app#5': PR(5) });
  expect((await h.call(h.admin, 'GET', `/sessions/${id}/pull-request`)).json.matched).toBe(false);
}, 60_000);

test('gh\'s answer is read as data', async () => {
  const ask = (out: string) => ra.fetchPrProposal({ owner: 'a', repo: 'b', number: 1, url: '' }, async () => ({ ok: true, out }));
  expect(await ask(JSON.stringify(PR(1)))).toMatchObject({ headSha: 'a'.repeat(40), base: 'release' });
  for (const out of ['{}', 'x', '[]', 'null']) expect(await ask(out)).toEqual({ error: 'unexpected gh output' });
});
