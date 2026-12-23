// The GitHub status on real sessions: when the host reads it, what it keeps, and what the wire and the state of the session
// say. `gh` is a script that answers from a file, the slow timers are run by hand, and the wait that makes one query of many changes is short.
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
const branches = args.some((a) => a.includes('headRefName:'));
if (!branches) fs.appendFileSync(path.join(dir, 'asked'), JSON.stringify(asked.map((a) => a[1])) + '\\n');
const { prs, down, remaining = 4000, repos = {}, headers = '' } = JSON.parse(fs.readFileSync(path.join(dir, 'github.json'), 'utf8'));
if (down) { process.stdout.write('HTTP/2.0 502 Bad Gateway\\r\\n' + headers + '\\r\\n'); process.stderr.write('gh: HTTP 502'); process.exit(1); }
const data = { rateLimit: { cost: 1, remaining, resetAt: new Date(Date.now() + 9e6).toISOString() }, viewer: { login: 'octo-dev' } }, errors = [];
if (branches) {
  const b = Object.fromEntries(args.filter((a) => /^b\\d+=/.test(a)).map((a) => [a.slice(1, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  fs.appendFileSync(path.join(dir, 'looked'), JSON.stringify(Object.keys(b).map((i) => v['o' + i] + '/' + v['r' + i] + ':' + b[i])) + '\\n');
  for (const i of Object.keys(b)) {
    const all = (repos[v['o' + i] + '/' + v['r' + i]]?.[b[i]] || []).map((p) => ({ isCrossRepository: false, closedAt: null, ...p }));
    data['p' + i] = { defaultBranchRef: { name: 'main' }, open: { nodes: all.filter((p) => !p.closedAt) }, ended: { nodes: all.filter((p) => p.closedAt) } };
  }
} else for (const [i, key] of asked) { data['p' + i] = prs[key] ? { pullRequest: prs[key] } : null; if (!prs[key]) errors.push({ type: 'NOT_FOUND', path: ['p' + i], message: 'no' }); }
console.log('HTTP/2.0 200 OK\\r\\nX-Ratelimit-Remaining: ' + remaining + '\\r\\n\\r\\n' + JSON.stringify({ data, ...(errors.length ? { errors } : {}) }));
process.exit(errors.length ? 1 : 0);
`;
const pr = (n: number, more: Record<string, unknown> = {}) => ({ ...(recorded.data as any)[`p${n - 1}`].pullRequest, ...more });
const ALL = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`acme/web#${n}`, pr(n)]));

const SETUP = `
  const fs = await import('node:fs');
  const every = [], later = [], second = [];
  const realTimeout = globalThis.setTimeout;
  globalThis.setInterval = (fn, ms) => { every.push({ fn, ms }); return { unref() {} }; };
  const hold = (list, fn) => { list.push(fn); return { unref() {}, fn }; };
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms === 15000 || ms === 300000) return hold(later, fn);
    if (String(fn).includes('refresh(id)')) return ms === 7000 ? hold(second, fn) : realTimeout(fn, ms ? 60 : 0);
    return realTimeout(fn, ms === 500 ? 50 : ms, ...a);
  };
  const realClear = globalThis.clearTimeout;
  globalThis.clearTimeout = (t) => { const i = second.indexOf(t?.fn); if (i >= 0) second.splice(i, 1); else realClear(t); };
  let skew = 0;
  const now = Date.now;
  Date.now = () => now() + skew;
  const st = await import('./server/state.ts');
  const act = await import('./server/session-activity.ts');
  const prs = await import('./server/pr-status.ts');
  const start = () => { act.startActivity(); prs.startPrStatus(); };
  const secondLook = () => second.splice(0).forEach((fn) => fn());
  const dir = process.env.FAKE_GH;
  const github = (x) => fs.writeFileSync(dir + '/github.json', JSON.stringify(x));
  const asked = () => { try { return fs.readFileSync(dir + '/asked', 'utf8').trim().split('\\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const url = (n) => 'https://github.com/acme/web/pull/' + n;
  const make = (title, n) => st.createSession({ title, cwd: process.env.ARIGAMI_DIR, metadata: n ? { pr: url(n) } : {} }).id;
  const wire = (id) => st.toWireSession(st.getSession(id));
  const gh = (id) => wire(id).statuses.find((s) => s.source === 'github')?.pr;
  const until = async (fn) => { for (let i = 0; i < 140; i++) { if (await fn()) return; await Bun.sleep(25); } throw new Error('not in time: ' + fn); };
  const looked = () => { try { return fs.readFileSync(dir + '/looked', 'utf8').trim().split('\\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const quiet = () => Bun.sleep(400);
  const slow = () => every.find((t) => t.ms === 10000).fn();
  const listen = (id, n, more = {}) => st.addListener({ sessionId: id, type: 'github-pr', params: { owner: 'acme', repo: 'web', number: n }, fireOn: ['approved', 'new_review'], watermark: { headSha: 'abc' }, intervalSec: 30, nextPollAt: 0, ttlAt: Date.now() + 9e9, label: 'x', ...more });
  const poll = () => every.find((t) => t.ms === 5000 && String(t.fn).includes('ticking')).fn();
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
    start();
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
    start();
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

test('the timer: 30 s when something moved, 5 min when nothing did or when it is closed, and never when it is merged', () => {
  const o = run(`
    start();
    const a = make('a', 3), m = make('m', 7), c = make('c', 8);
    await until(() => gh(a) && gh(m) && gh(c));
    const at = async (s) => { const n = asked().length; skew = s * 1000; slow(); await quiet(); return asked().slice(n).map((l) => l.sort()); };
    const still = [await at(0), await at(290)];
    github({ prs: { 'acme/web#3': ${JSON.stringify(pr(4, { number: 3 }))}, 'acme/web#8': ${JSON.stringify(pr(2, { number: 8 }))} } });
    const news = await at(305), stages = [a, c, m].map((id) => gh(id).stage);
    emit({ still, news, stages, soon: await at(325), next: await at(345), hours: [await at(345 + 3 * 3600), await at(385 + 3 * 3600), await at(410 + 3 * 3600)] });
  `);
  const both = ['acme/web#3', 'acme/web#8'];
  expect(o).toEqual({ still: [[], []], news: [both], stages: ['changes', 'opened', 'merged'], soon: [], next: [both], hours: [[both], [], [both]] });
});

const APPROVED = pr(6, { number: 3, url: 'https://github.com/acme/web/pull/3', headRefOid: 'abc', baseRepository: { viewerPermission: 'WRITE', name: 'web', owner: { login: 'acme' } }, reviews: { nodes: [{ databaseId: 9, state: 'APPROVED', author: { login: 'dana-l' } }] } });

test('a github-pr listener and the statuses share one query: each pull request is read one time, and those without a listener come along', () => {
  const o = run(`
    const ls = await import('./server/listeners.ts');
    start();
    const a = make('a', 3), b = make('b', 3), c = make('c', 4);
    await until(() => gh(a) && gh(b) && gh(c));
    for (const id of [a, b]) { st.getSession(id).claude.state = 'working'; listen(id, 3); } // the wake is held
    github({ prs: { 'acme/web#3': ${JSON.stringify(APPROVED)}, 'acme/web#4': ${JSON.stringify(pr(4))} } });
    skew = 305000;
    ls.startListenerScheduler();
    await until(() => gh(a).stage === 'approved'); slow(); await quiet();
    const first = asked().slice(1);
    skew = 345000; poll(); await quiet(); slow(); await quiet();
    emit({ first, next: asked().slice(2), stages: [gh(a).stage, gh(b).stage], state: wire(a).sessionState.state });
  `);
  expect(o).toEqual({ first: [['acme/web#3', 'acme/web#4']], next: [['acme/web#3']], stages: ['approved', 'approved'], state: 'merge' });
});

test('GitHub does not answer: the last status stays. The pull request is gone: the status goes', () => {
  const o = run(`
    start();
    const a = make('a', 3);
    await until(() => gh(a));
    const look = async (n) => { act.noteOpened(a); await until(() => asked().length === n); await quiet(); };
    github({ down: true, prs: {} });
    skew = 20000; await look(2);
    const down = gh(a)?.stage;
    github({ prs: {} });
    skew = 40000; await look(3);
    emit({ down, gone: wire(a).statuses });
  `);
  expect(o).toEqual({ down: 'review', gone: [] });
});

test('the quota goes down: the statuses slow down, stop at 1000 points, and wait as long as GitHub says', () => {
  const moved = { ...ALL, 'acme/web#3': pr(3, { isDraft: true }) };
  const o = run(`
    start();
    const a = make('a', 3);
    await until(() => gh(a));
    const at = async (s) => { const n = asked().length; skew = s * 1000; slow(); await quiet(); return asked().length - n; };
    github({ prs: ${JSON.stringify(moved)}, remaining: 2500 });
    const out = { first: await at(305), half: [await at(345), await at(370)] };
    github({ prs: ${JSON.stringify(moved)}, remaining: 999 });
    out.last = await at(440);
    out.stopped = [await at(600), await at(3000)];
    act.noteOpened(a); await quiet();
    out.all = asked().length;
    emit(out);
  `);
  expect(o).toEqual({ first: 1, half: [0, 1], last: 1, stopped: [0, 0], all: 4 });
  const held = run(`
    start();
    const a = make('a', 3);
    await until(() => gh(a));
    github({ down: true, prs: {}, headers: 'Retry-After: 120' + String.fromCharCode(13, 10) });
    const look = async (s) => { const n = asked().length; skew = s * 1000; act.noteOpened(a); await quiet(); return asked().length - n; };
    emit([await look(20), await look(60), await look(130)]);
  `);
  expect(held).toEqual([1, 0, 0]);
});

test('GitHub did not compute the conflict yet: the host asks one more time, not for ever', () => {
  const o = run(`
    start();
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
    start();
    await until(() => gh(merged) && gh(open));
    st.flushState();
    const kept = JSON.parse(fs.readFileSync(process.env.ARIGAMI_STATE_FILE, 'utf8'));
    fs.rmSync(dir + '/asked');
    const again = Bun.spawnSync(['bun', '--no-env-file', '-e', ${JSON.stringify(`
      const st = await import('./server/state.ts');
      const prs = await import('./server/pr-status.ts');
      const at = () => st.listSessions().map((s) => st.toWireSession(s).statuses[0]?.id).sort();
      const before = at(); prs.startPrStatus(); await Bun.sleep(2500);
      console.log(JSON.stringify({ before, after: at() })); process.exit(0);
    `)}], { cwd: process.cwd(), env: process.env });
    emit({ kept: JSON.stringify(kept).includes('sourceStatuses'), again: JSON.parse(again.stdout.toString().trim().split('\\n').pop()), asked: asked() });
  `);
  expect(o).toEqual({ kept: true, again: { before: ['merged', 'review'], after: ['merged', 'review'] }, asked: [['acme/web#3']] });
});

// ---- what an agent, the host and the owner do ---------------------------------------------------------------------------

const ASKED = pr(5, { number: 4, url: 'https://github.com/acme/web/pull/4' });
const WRITE = 'gh api -X POST repos/acme/web/pulls/4/requested_reviewers -f reviewers[]=dana-l';
// Each engine: how its events arrive for one shell command, and for one tool of a GitHub MCP server.
type Line = (call: 'shell' | 'mcp', part: 'start' | 'end') => string;
const claudeLine = (parent: string | null): Line => (call, part) => `pickEngine(st.getSession(a)).handleEvent(a, ${JSON.stringify(part === 'start'
  ? { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', ...(call === 'shell' ? { name: 'Bash', input: { command: WRITE } } : { name: 'mcp__github__request_reviewers', input: {} }) }] }, parent_tool_use_id: parent }
  : { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }, parent_tool_use_id: parent })});`;
const LINES: Record<string, Line> = {
  claude: claudeLine(null),
  'claude helper': claudeLine('h1'),
  'codex exec': (call, part) => `cx.codexHandleEvent(a, ${JSON.stringify({ type: part === 'start' ? 'item.started' : 'item.completed', item: { id: 'i1', status: part === 'start' ? 'in_progress' : 'completed',
    ...(call === 'shell' ? { type: 'command_execution', command: `/bin/bash -lc '${WRITE}'`, aggregated_output: '', exit_code: part === 'start' ? null : 0 } : { type: 'mcp_tool_call', server: 'github', tool: 'request_reviewers', arguments: {}, result: { content: [] } }) } })});`,
  'codex app': (call, part) => `app.appHandleEvent(a, ${JSON.stringify({ method: part === 'start' ? 'item/started' : 'item/completed', params: { threadId: 't', turnId: 'u', item: { id: 'i1', status: part === 'start' ? 'inProgress' : 'completed',
    ...(call === 'shell' ? { type: 'commandExecution', command: `/bin/bash -lc '${WRITE}'`, aggregatedOutput: '', exitCode: part === 'start' ? null : 0 } : { type: 'mcpToolCall', server: 'github', tool: 'request_reviewers', arguments: {}, result: { content: [] } }) } } })});`,
  gemini: (call, part) => `g.acpHandleEvent(a, ${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'g1', update: { sessionUpdate: part === 'start' ? 'tool_call' : 'tool_call_update', toolCallId: 'c1', status: part === 'start' ? 'in_progress' : 'completed',
    ...(call === 'shell' ? { name: 'run_command', kind: 'execute', rawInput: { CommandLine: WRITE } } : { name: 'mcp_github_request_reviewers', kind: 'other', rawInput: {} }) } } })});`,
};
const ENGINES = `
  const cl = await import('./server/claude.js');
  const cx = await import('./server/codex.ts');
  const app = await import('./server/codex-app.ts');
  const g = await import('./server/gemini-acp.ts');
  const { pickEngine } = await import('./server/lib/engine-driver.ts');
  const on = (engine) => st.createSession({ title: engine, engine, cwd: process.env.ARIGAMI_DIR, metadata: { pr: url(4) } }).id;
`;

for (const [name, line] of Object.entries(LINES)) for (const call of ['shell', 'mcp'] as const) {
  test(`${name}, ${call}: a call that can change GitHub reads the status when it ends, and again for the new state`, () => {
    const o = run(`${ENGINES}
      start();
      const a = on('${name.split(' ')[0]}');
      app.stateOf(a).threadId = 't'; g.stateOf(a).sessionId = 'g1';
      await until(() => gh(a)?.stage === 'changes');
      ${line(call, 'start')} await quiet();
      const running = asked().length;
      ${line(call, 'end')} await until(() => asked().length === 2); await quiet();
      const old = gh(a).stage;
      github({ prs: { 'acme/web#4': ${JSON.stringify(ASKED)} } });
      secondLook();
      await until(() => gh(a).stage === 'rereview');
      emit({ running, old, asked: asked().length });
    `);
    expect(o).toEqual({ running: 1, old: 'changes', asked: 3 });
  });
}

test('the end of a turn reads the status, on every engine. A question in the middle of one, or a local command, does not', () => {
  const o = run(`${ENGINES}
    start();
    const ids = ['claude', 'codex', 'gemini'].map(on);
    await until(() => ids.every(gh));
    const seen = await Promise.all(ids.map(async (id) => {
      st.setClaude(id, { state: 'working' });
      cl.appendChat(id, { kind: 'tool-use', toolUseId: 'x', name: 'Bash', input: { command: 'cat gh.txt && git status' } });
      cl.appendChat(id, { kind: 'tool-result', toolUseId: 'x', content: '' });
      st.setClaude(id, { state: 'awaiting-input' }); st.setClaude(id, { state: 'working' });
    }));
    await quiet();
    const during = asked().length, after = [];
    for (const id of ids) { const n = asked().length; st.setClaude(id, { state: 'idle' }); await until(() => asked().length > n); after.push(asked().length - n); }
    emit({ during, after, again: second.length });
  `);
  expect(o).toEqual({ during: 1, after: [1, 1, 1], again: 0 });
});

test('the host merges or changes a pull request, and the owner opens a session', () => {
  const o = run(`
    const bus = await import('./server/bus.js');
    start();
    const a = make('a', 3), b = make('b', 4);
    await until(() => gh(a) && gh(b));
    const news = [];
    const step = async (fn) => { const n = asked().length; fn(); await quiet(); news.push(asked().slice(n)); };
    await step(() => bus.emitLocal('merge.done', { sessionId: a, pr: 3 }));
    await step(() => bus.emitLocal('merge.done', { sessionId: b })); // a local merge
    await step(() => prs.notePrWrite({ owner: 'Acme', repo: 'web', number: 4 }));
    await step(() => act.noteOpened(a));
    skew = 20000;
    await step(() => act.noteOpened(a));
    emit(news);
  `);
  expect(o).toEqual([[['acme/web#3']], [], [['acme/web#4']], [], [['acme/web#3']]]);
});

test('many calls in one turn give six reads and the one at its end, and the next turn starts again', () => {
  const o = run(`${ENGINES}
    start();
    const a = on('claude');
    await until(() => gh(a));
    const push = (i) => { cl.appendChat(a, { kind: 'tool-use', toolUseId: 'x' + i, name: 'Bash', input: { command: 'git push' } }); cl.appendChat(a, { kind: 'tool-result', toolUseId: 'x' + i, content: '' }); };
    const from = asked().length, reads = () => asked().length - from;
    st.setClaude(a, { state: 'working' });
    for (let i = 0; i < 30; i++) push(i);
    await quiet();
    const together = [reads(), second.length];
    for (let i = 30; i < 40; i++) { push(i); await Bun.sleep(300); }
    secondLook(); await quiet();
    const turn = reads();
    st.setClaude(a, { state: 'idle' }); await quiet();
    const end = reads();
    push(40); await quiet();
    emit({ together, turn, end, next: reads() });
  `);
  expect(o).toEqual({ together: [1, 1], turn: 6, end: 7, next: 8 });
});

// ---- the pull request that is found by the branch --------------------------------------------------------------------------

const REPO = `
  const git = (dir, ...a) => Bun.spawnSync(['git', '-C', dir, ...a]);
  const repo = (name, remote) => { const d = process.env.ARIGAMI_DIR + '/' + name; fs.mkdirSync(d); git(d, 'init', '-q'); if (remote) git(d, 'remote', 'add', 'origin', remote); return d; };
  const web = repo('web', 'git@github.com:acme/web.git');
  const on = (branch, metadata = {}, cwd = web) => st.createSession({ title: branch, cwd, metadata: { branch, ...metadata } }).id;
  const link = (id) => st.getSession(id).metadata.pr;
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
`;
const url = (n: number) => `https://github.com/acme/web/pull/${n}`;

test('a session shows the pull request of its branch, and metadata.pr does not change: the newest open one, of its own repository, that did not end before it started', () => {
  const o = run(`${REPO}
    github({ prs: ${JSON.stringify(ALL)}, repos: {
      'acme/web': {
        'feat/new': [{ url: url(3) }], 'feat/two': [{ url: url(4) }, { url: url(1) }, { url: url(8), closedAt: day(1) }], 'feat/fork': [{ url: url(2), isCrossRepository: true }],
        'feat/old': [{ url: url(7), closedAt: day(-1) }], 'feat/after': [{ url: url(8), closedAt: day(1) }], main: [{ url: url(5) }], develop: [{ url: url(5) }], 'feat/set': [{ url: url(6) }],
      },
    } });
    const none = [on('feat/fork'), on('feat/old'), on('main'), on('develop', { base: 'develop' }), on('feat/none'), on('feat/new', {}, repo('plain')), on('feat/new', {}, repo('other', 'https://gitlab.com/acme/web.git'))];
    const kept = [on('feat/set', { pr: url(1) }), on('feat/set', { pr: null }), on('feat/set', { prNumber: 9 })];
    const guarded = [on('feat/new'), on('feat/new')];
    st.getSession(guarded[0]).profile = { id: 'p' };
    st.patchSession(guarded[1], { metadata: { fork: { originGitDir: '/x' } } }, { host: true });
    const got = [on('feat/new'), on('feat/two'), on('feat/after')];
    start();
    await until(() => got.every(gh)); await quiet();
    emit({ got: got.map((id) => [gh(id).url, gh(id).stage, gh(id).branch, 'pr' in st.getSession(id).metadata]), none: [...none, ...guarded].flatMap((id) => wire(id).statuses), kept: kept.map((id) => [link(id) ?? null, gh(id)?.url ?? null, gh(id)?.branch ?? null]), looked: looked().flat().sort() });
  `);
  expect(o.got).toEqual([[url(3), 'review', 'feat/new', false], [url(4), 'changes', 'feat/two', false], [url(8), 'closed', 'feat/after', false]]);
  expect(o.none).toEqual([]);
  expect(o.kept).toEqual([[url(1), url(1), null], [null, null, null], [null, null, null]]);
  expect(o.looked).toEqual(['acme/web:feat/after', 'acme/web:feat/fork', 'acme/web:feat/new', 'acme/web:feat/none', 'acme/web:feat/old', 'acme/web:feat/two', 'acme/web:main']);
});

test('the agent opens a pull request: the status comes with the second look, when GitHub has it', () => {
  const o = run(`${REPO}
    const cl = await import('./server/claude.js');
    github({ prs: ${JSON.stringify(ALL)} });
    start();
    const a = on('feat/new');
    cl.appendChat(a, { kind: 'tool-use', toolUseId: 'x', name: 'Bash', input: { command: 'git push -u origin HEAD' } });
    cl.appendChat(a, { kind: 'tool-result', toolUseId: 'x', content: url(3) });
    // the new branch and the push each start a lookup, and on a slow machine they are two
    await until(() => looked().length); await quiet();
    const first = gh(a) ?? null;
    github({ prs: ${JSON.stringify(ALL)}, repos: { 'acme/web': { 'feat/new': [{ url: url(3) }] } } });
    secondLook();
    await until(() => gh(a));
    emit({ first, url: gh(a).url });
  `);
  expect(o).toEqual({ first: null, url: url(3) });
});

test('metadata.pr wins over the pull request that was found, also while GitHub answers, and null turns the search off', () => {
  const o = run(`${REPO}
    github({ prs: ${JSON.stringify(ALL)}, repos: { 'acme/web': { 'feat/new': [{ url: url(3) }], 'feat/next': [{ url: url(4) }] } } });
    start();
    const a = on('feat/new');
    await until(() => looked().length === 1);
    st.patchSession(a, { metadata: { pr: url(1) } });
    await until(() => gh(a)); await quiet();
    const seen = [[link(a), gh(a).stage]];
    const b = on('feat/new');
    await until(() => gh(b));
    st.patchSession(b, { metadata: { pr: url(6) } }); await until(() => gh(b)?.stage === 'approved');
    seen.push([gh(b).stage, gh(b).branch ?? null]);
    st.patchSession(b, { metadata: { pr: null } }); await quiet();
    seen.push(wire(b).statuses);
    const c = on('feat/new');
    await until(() => gh(c));
    st.patchSession(c, { metadata: { branch: 'feat/next' } }); await until(() => gh(c)?.stage === 'changes');
    seen.push(gh(c).branch);
    emit(seen);
  `);
  expect(o).toEqual([[url(1), 'draft'], ['approved', null], [], 'feat/next']);
});

test('a found pull request leaves Approve as it is for a branch, and it is still known after a start', () => {
  const o = run(`${REPO}
    const ra = await import('./server/lib/review-approval.ts');
    github({ prs: ${JSON.stringify(ALL)}, repos: { 'acme/web': { 'feat/new': [{ url: url(6) }] } } });
    start();
    const a = on('feat/new');
    await until(() => gh(a));
    st.flushState();
    fs.rmSync(dir + '/asked'); fs.rmSync(dir + '/looked');
    Bun.spawnSync(['bun', '--no-env-file', '-e', ${JSON.stringify("const p = await import('./server/pr-status.ts'); p.startPrStatus(); await Bun.sleep(2500); process.exit(0);")}], { cwd: process.cwd(), env: process.env });
    emit({ ref: ra.prRefOf(st.getSession(a).metadata), state: wire(a).sessionState.reason, asked: asked(), looked: looked() });
  `);
  expect(o).toEqual({ ref: null, state: 'merge-ready', asked: [['acme/web#6']], looked: [] });
});

test('without an open pull request nothing is asked, for any time', () => {
  const o = run(`${REPO}
    github({ prs: ${JSON.stringify(ALL)} });
    start();
    on('feat/none'); make('m', 7); make('plain');
    await until(() => looked().length && asked().length); await quiet();
    const n = [asked().length, looked().length];
    for (let h = 1; h < 6; h++) { skew = h * 3600000; slow(); await quiet(); }
    emit([n, [asked().length, looked().length]]);
  `);
  expect(o).toEqual([[1, 1], [1, 1]]);
});

test('GitHub does not answer when the host looks for the pull request of a branch: it looks again by itself', () => {
  const o = run(`${REPO}
    github({ down: true, prs: {} });
    start();
    const a = on('feat/new');
    await until(() => later.length === 1);
    github({ prs: ${JSON.stringify(ALL)}, repos: { 'acme/web': { 'feat/new': [{ url: url(3) }] } } });
    later[0]();
    await until(() => gh(a));
    emit([gh(a).url, later.length]);
  `);
  expect(o).toEqual([url(3), 1]);
});
