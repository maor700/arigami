// The GitHub status on real sessions: when the host reads it, what it keeps, and what the wire and the state of the session
// say. `gh` is a script that answers from a file, and the slow timers are run by hand.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import recorded from './fixtures/github/pr-stages.json';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const GH = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), dir = __dirname, args = process.argv.slice(2);
const v = Object.fromEntries(args.filter((a) => /^[orn]\\d+=/.test(a)).map((a) => a.split('=')));
const asked = Object.keys(v).filter((k) => k[0] === 'o').map((k) => [k.slice(1), v[k] + '/' + v['r' + k.slice(1)] + '#' + v['n' + k.slice(1)]]);
const forStatus = args.some((a) => a.includes('viewerDidAuthor'));
if (forStatus) fs.appendFileSync(path.join(dir, 'asked'), JSON.stringify(asked.map((a) => a[1])) + '\\n');
const { prs, down, remaining = 4000 } = JSON.parse(fs.readFileSync(path.join(dir, 'github.json'), 'utf8'));
if (down) { process.stderr.write('gh: HTTP 502'); process.exit(1); }
const data = { rateLimit: { cost: 1, remaining, resetAt: new Date(Date.now() + 9e6).toISOString() }, viewer: { login: 'octo-dev' } }, errors = [];
for (const [i, key] of asked) { data['p' + i] = prs[key] ? { pullRequest: prs[key] } : null; if (!prs[key]) errors.push({ type: 'NOT_FOUND', path: ['p' + i], message: 'no' }); }
console.log(JSON.stringify({ data, ...(errors.length ? { errors } : {}) }));
process.exit(errors.length ? 1 : 0);
`;
const pr = (n: number, more: Record<string, unknown> = {}) => ({ ...(recorded.data as any)[`p${n - 1}`].pullRequest, ...more });
const ALL = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`acme/web#${n}`, pr(n)]));

const SETUP = `
  const fs = await import('node:fs');
  const every = [], later = [];
  const realTimeout = globalThis.setTimeout;
  globalThis.setInterval = (fn, ms) => { every.push({ fn, ms }); return { unref() {} }; };
  globalThis.setTimeout = (fn, ms, ...a) => { if (ms === 15000) { later.push(fn); return { unref() {} }; } return realTimeout(fn, ms, ...a); };
  let skew = 0;
  const now = Date.now;
  Date.now = () => now() + skew;
  const st = await import('./server/state.ts');
  const ps = await import('./server/pr-status.ts');
  const dir = process.env.FAKE_GH;
  const github = (x) => fs.writeFileSync(dir + '/github.json', JSON.stringify(x));
  const asked = () => { try { return fs.readFileSync(dir + '/asked', 'utf8').trim().split('\\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const url = (n) => 'https://github.com/acme/web/pull/' + n;
  const make = (title, n) => st.createSession({ title, cwd: process.env.ARIGAMI_DIR, metadata: n ? { pr: url(n) } : {} }).id;
  const wire = (id) => st.toWireSession(st.getSession(id));
  const gh = (id) => wire(id).statuses.find((s) => s.source === 'github')?.pr;
  const until = async (fn) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await Bun.sleep(25); } throw new Error('not in time: ' + fn); };
  const quiet = () => Bun.sleep(900);
  const slow = () => every.find((t) => t.ms === 300000).fn();
`;
function run(body: string, github: unknown = { prs: ALL }): any {
  const dir = tmpDir('pr-status-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'github.json'), JSON.stringify(github));
  const env = { ARIGAMI_DIR: dir, ARIGAMI_PORT: '', ARIGAMI_STATE_FILE: path.join(dir, 'state.json'), ARIGAMI_CHAT_DIR: path.join(dir, 'chat'), ARIGAMI_CLAUDE_BIN: '/bin/false', FAKE_GH: bin, PATH: `${bin}:${process.env.PATH}` };
  const r = runInChild(SETUP + body, env) as any;
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
}

test('many sessions, one query: each gets the stage of its pull request, and only a merge that is ready waits for the owner', () => {
  const o = run(`
    const old = make('old', 3);
    ps.startPrStatus();
    const ids = [1, 2, 4, 5, 6, 7, 8].map((n) => make('s' + n, n));
    const plain = make('plain');
    const first = gh(ids[0]) ?? null;
    await until(() => [old, ...ids].every(gh));
    emit({ first, asked: asked(), stages: ids.map((id) => [gh(id).stage, gh(id).round, wire(id).sessionState.state]), plain: wire(plain).statuses,
      ready: wire(ids[4]).sessionState, keys: 'sourceStatuses' in wire(old), line: wire(old).statuses[0] });
  `);
  expect(o.first).toBeNull();
  expect(o.asked).toHaveLength(1);
  expect(o.asked[0].sort()).toEqual(Object.keys(ALL).sort());
  expect(o.stages).toEqual([['draft', 0, 'quiet'], ['opened', 0, 'quiet'], ['changes', 0, 'quiet'], ['rereview', 2, 'quiet'], ['approved', 2, 'merge'], ['merged', 0, 'quiet'], ['closed', 0, 'quiet']]);
  expect(o.ready).toMatchObject({ reason: 'merge-ready', since: '2026-01-07T10:00:00Z' });
  expect(o.plain).toEqual([]);
  expect(o.keys).toBe(false);
  expect(o.line).toMatchObject({ source: 'github', title: 'GitHub', id: 'review', color: 'warn', url: 'https://github.com/acme/web/pull/3', at: '2026-01-02T10:00:00Z' });
});

test('another pull request, none, and an archived session', () => {
  const o = run(`
    ps.startPrStatus();
    const a = make('a', 3), b = make('b', 3);
    await until(() => gh(a) && gh(b));
    st.patchSession(a, { metadata: { pr: url(6) } });
    const between = gh(a) ?? null;
    await until(() => gh(a));
    const moved = gh(a).stage;
    st.patchSession(a, { metadata: { pr: null } });
    const none = wire(a).statuses;
    st.patchSession(b, { archived: true });
    skew = 10 * 60000; slow(); await quiet();
    emit({ between, moved, none, archived: gh(b)?.stage, asked: asked() });
  `);
  expect(o).toEqual({ between: null, moved: 'approved', none: [], archived: 'review', asked: [['acme/web#3'], ['acme/web#6']] });
});

test('the slow timer reads again what is open, and leaves what is merged', () => {
  const o = run(`
    ps.startPrStatus();
    const a = make('a', 3), m = make('m', 7);
    await until(() => gh(a) && gh(m));
    slow(); await quiet();
    const fresh = asked().length;
    github({ prs: { 'acme/web#3': ${JSON.stringify(pr(4, { number: 3 }))} } });
    skew = 6 * 60000; slow();
    await until(() => gh(a).stage === 'changes');
    emit({ fresh, asked: asked().slice(1), merged: gh(m).stage });
  `);
  expect(o).toEqual({ fresh: 1, asked: [['acme/web#3']], merged: 'merged' });
});

test('a github-pr listener that fires reads the status at once, and only one time for the same news', () => {
  const after = pr(6, { number: 3, url: 'https://github.com/acme/web/pull/3', headRefOid: 'abc', baseRepository: { viewerPermission: 'WRITE', name: 'web', owner: { login: 'acme' } }, reviews: { nodes: [{ databaseId: 9, state: 'APPROVED', author: { login: 'dana-l' } }] } });
  const o = run(`
    const ls = await import('./server/listeners.ts');
    ps.startPrStatus();
    const a = make('a', 3);
    await until(() => gh(a));
    st.getSession(a).claude.state = 'working'; // the wake is held, and queued again on every poll
    st.addListener({ sessionId: a, type: 'github-pr', params: { owner: 'acme', repo: 'web', number: 3 }, fireOn: ['approved', 'new_review'], watermark: { headSha: 'abc' }, intervalSec: 30, nextPollAt: 0, ttlAt: Date.now() + 9e8, label: 'x' });
    github({ prs: { 'acme/web#3': ${JSON.stringify(after)} } });
    ls.startListenerScheduler();
    await until(() => gh(a).stage === 'approved');
    const once = asked().length;
    skew = 40000; every.find((t) => t.ms === 5000).fn(); await quiet();
    emit({ once, asked: asked().length, state: wire(a).sessionState.state });
  `);
  expect(o).toEqual({ once: 2, asked: 2, state: 'merge' });
});

test('GitHub does not answer: the last status stays. The pull request is gone: the status goes. Little quota is left: nothing is asked', () => {
  const o = run(`
    ps.startPrStatus();
    const a = make('a', 3);
    await until(() => gh(a));
    github({ down: true, prs: {} });
    ps.refreshPrStatus(a); await until(() => asked().length === 2); await quiet();
    const down = gh(a)?.stage;
    github({ prs: {}, remaining: 10 });
    ps.refreshPrStatus(a); await until(() => !gh(a));
    ps.refreshPrStatus(a); await quiet();
    emit({ down, gone: wire(a).statuses, asked: asked().length });
  `);
  expect(o).toEqual({ down: 'review', gone: [], asked: 3 });
});

test('GitHub did not compute the conflict yet: the host asks one more time, not for ever', () => {
  const o = run(`
    ps.startPrStatus();
    const a = make('a', 6);
    await until(() => gh(a));
    const first = [gh(a).conflict, wire(a).sessionState.state, later.length];
    later[0](); await until(() => asked().length === 2); await quiet();
    emit({ first, later: later.length });
  `, { prs: { 'acme/web#6': pr(6, { mergeable: 'UNKNOWN' }) } });
  expect(o).toEqual({ first: [null, 'quiet', 1], later: 1 });
});

test('the status is on the disk, and a merged pull request is not read again after a start', () => {
  const o = run(`
    const merged = make('m', 7), open = make('o', 3);
    ps.startPrStatus();
    await until(() => gh(merged) && gh(open));
    st.flushState();
    const kept = JSON.parse(fs.readFileSync(process.env.ARIGAMI_STATE_FILE, 'utf8'));
    fs.rmSync(dir + '/asked');
    const again = Bun.spawnSync(['bun', '--no-env-file', '-e', ${JSON.stringify(`
      const st = await import('./server/state.ts');
      const ps = await import('./server/pr-status.ts');
      const at = () => st.listSessions().map((s) => st.toWireSession(s).statuses[0]?.id).sort();
      const before = at(); ps.startPrStatus(); await Bun.sleep(2500);
      console.log(JSON.stringify({ before, after: at() })); process.exit(0);
    `)}], { cwd: process.cwd(), env: process.env });
    emit({ kept: JSON.stringify(kept).includes('sourceStatuses'), again: JSON.parse(again.stdout.toString().trim().split('\\n').pop()), asked: asked() });
  `);
  expect(o).toEqual({ kept: true, again: { before: ['merged', 'review'], after: ['merged', 'review'] }, asked: [['acme/web#3']] });
});
