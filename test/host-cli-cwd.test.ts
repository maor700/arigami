// The host's own CLIs. `claude mcp list` is not run for a restricted session (it would read the tree's
// project settings as the host): its MCP list is what its engine reported, and says so. `gh pr view` never starts in a tree a restricted session works in or wrote (it runs git
// there, on that session's config). The PR of the current branch is
// still found: branch and origin are asked in the tree's sandbox, and gh is asked by name from elsewhere. A Full session on
// an ordinary folder is unchanged.
import { test, expect } from 'bun:test';
import path from 'node:path';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path');
  const D = process.env.ARIGAMI_DIR, bin = path.join(D, 'bin'), log = path.join(D, 'calls.jsonl');
  fs.mkdirSync(bin, { recursive: true });
  const stub = (n, out) => fs.writeFileSync(path.join(bin, n), '#!' + process.execPath + '\\nrequire("fs").appendFileSync(' + JSON.stringify(log) + ', JSON.stringify({ n: ' + JSON.stringify(n) + ', cwd: process.cwd(), a: process.argv.slice(2) }) + "\\\\n"); console.log(' + JSON.stringify(out) + ');', { mode: 0o755 });
  stub('claude', 'srv: x - connected'); stub('gh', JSON.stringify({ url: 'https://github.com/o/r/pull/7' }));
  process.env.PATH = bin + ':' + process.env.PATH; process.env.ARIGAMI_CLAUDE_BIN = path.join(bin, 'claude');
  const taint = await import('./server/lib/taint.ts'), wtree = await import('./server/lib/written-tree.ts');
  const job = path.join(D, 'area', 'job'), clean = path.join(D, 'area', 'clean'); for (const d of [job, clean]) fs.mkdirSync(d, { recursive: true });
  taint.record([job], 'sess_x', 't');
  const calls = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const inTree = () => calls().filter((c) => c.cwd === fs.realpathSync(job) || c.cwd.startsWith(fs.realpathSync(job) + '/')).length;
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('g8-'), ARIGAMI_PORT: '3514', HOME: tmpDir('g8-home-'), ARIGAMI_TELEMETRY: '0' });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('the MCP check of a restricted session starts no CLI, and says the list is what its engine reported; a Full one is probed in its folder as before', () => {
  const o = run(`
    const state = await import('./server/state.ts'), claude = await import('./server/claude.js');
    const mk = (cwd, profile) => { const s = state.createSession({ title: 't', cwd }); if (profile) s.profile = { name: 'p' }; return s.id; };
    const seed = (id) => state.setClaude(id, { mcp: { servers: { own: { status: 'connected', statusText: 'connected', source: 'init' } } } });
    const r = mk(job, true), r2 = mk(clean, true), f = mk(job, false), c = mk(clean, false); for (const id of [r, r2, f, c]) seed(id);
    const a = await claude.checkMcp(r, true); await claude.checkMcp(r2, true); const again = await claude.checkMcp(r, true);
    const none = calls().length;
    await claude.checkMcp(f, true); await claude.checkMcp(c, true); // Full: unchanged, but refused on a written folder: probed from the home (N4)
    emit({ home: process.env.HOME, none, text: a.servers.own.statusText, again: again.servers.own.statusText, status: a.servers.own.status, checked: !!a.checkedAt, full: calls().map((x) => path.basename(x.cwd)), srv: state.getSession(c).claude.mcp.servers.srv.status, plain: state.getSession(c).claude.mcp.servers.own.statusText });
  `);
  expect(o).toEqual({ home: o.home, none: 0, text: 'connected (as its engine reported)', again: 'connected (as its engine reported)', status: 'connected', checked: true, full: [path.basename(o.home), 'clean'], srv: 'connected', plain: 'connected' });
});

test('the PR of the current branch: found by name, gh never in the tree, and only a plain branch and origin are used', () => {
  const o = run(`
    const l = await import('./server/listeners.ts');
    let branch = 'feat/x', url = 'https://github.com/o/r.git';
    wtree.setRoute(async (cwd, argv) => cwd === job ? { code: 0, out: (argv.includes('symbolic-ref') ? branch : url) + '\\n', err: '' } : null);
    const s = { profile: { name: 'p' }, cwd: job };
    const found = await l.resolvePrTarget(job, {}, s);
    const args = calls().at(-1).a;
    const tries = [];
    for (const [b, u] of [['--web', url], ['feat/x', 'https://example.com/o/r.git'], ['a b', url]]) { branch = b; const n = calls().length; url = u; tries.push(await l.resolvePrTarget(job, {}, s).then(() => 'found', () => 'none') + (calls().length - n)); url = 'https://github.com/o/r.git'; }
    wtree.setRoute(null); // nothing to route to: refused, not run on the host
    tries.push(await l.resolvePrTarget(job, {}, s).then(() => 'found', () => 'none'));
    emit({ found, args, tries, bad: inTree(), explicit: await l.resolvePrTarget(job, { owner: 'a', repo: 'b', number: 3 }, s) });
  `);
  expect(o.found).toEqual({ owner: 'o', repo: 'r', number: 7 });
  expect(o.args).toEqual(['pr', 'view', 'feat/x', '--repo', 'o/r', '--json', 'url']);
  expect(o.tries).toEqual(['none0', 'none0', 'none0', 'none']);
  expect(o.bad).toBe(0);
  expect(o.explicit).toEqual({ owner: 'a', repo: 'b', number: 3 });
});

test('a Full session on an ordinary folder: gh in its folder, as before', () => {
  const o = run(`
    const l = await import('./server/listeners.ts');
    const r = await l.resolvePrTarget(clean, {}, { cwd: clean });
    emit({ r, cwd: calls().at(-1).cwd === fs.realpathSync(clean), a: calls().at(-1).a });
  `);
  expect(o).toEqual({ r: { owner: 'o', repo: 'r', number: 7 }, cwd: true, a: ['pr', 'view', '--json', 'url'] });
});

test('N4: the host\'s own CLI never starts in a folder a restricted session wrote — unless the owner opened a Full session there', () => {
  const o = run(`
    const state = await import('./server/state.ts'), claude = await import('./server/claude.js'), mcp = await import('./server/mcp-auth.js'), sbx = await import('./server/lib/sandbox.ts');
    sbx.setSandboxRunDeps(() => state.listSessions(), (p) => p);
    const real = fs.realpathSync(job), sub = path.join(job, 'sub'); fs.mkdirSync(sub); const wt = state.createSession({ title: 't', cwd: clean, metadata: { worktree: job } }), f = state.createSession({ title: 't', cwd: sub });
    const all = async () => { await claude.checkMcp(f.id, true); await claude.checkMcp(wt.id, true); await mcp.listServers(true, job); await mcp.listServers(true, sub); await mcp.logout('srv', job); const l = mcp.startLogin('srv', job); for (let i = 0; i < 50 && !calls().some((c) => c.a.includes('login')); i++) await Bun.sleep(100); return l.state; };
    await all(); const refused = { n: calls().length, in: inTree(), login: calls().filter((c) => c.a.includes('login')).length };
    fs.rmSync(log); await mcp.listServers(true, clean); const ok = calls().map((c) => path.basename(c.cwd));
    f.taintAccepted = { paths: [real] }; fs.rmSync(log); await claude.checkMcp(f.id, true); await mcp.listServers(true, sub); await claude.checkMcp(wt.id, true); const accepted = calls().map((c) => c.cwd === real || c.cwd.startsWith(real + '/'));
    emit({ refused, ok, accepted });
  `);
  expect(o).toEqual({ refused: { n: 6, in: 0, login: 1 }, ok: ['clean'], accepted: [true, true, false] });
});

test('mcp add, add-json, remove and get: never in a folder a restricted session wrote; user scope from the home, the folder\'s own config refused; an agent\'s folder and a clean one as before, also with the registry lost', () => {
  const o = run(`
    const mcp = await import('./server/mcp-auth.js'), agent = path.join(D, 'agents', 'a'); fs.mkdirSync(agent, { recursive: true });
    const all = async (cwd, scope) => { fs.rmSync(log, { force: true }); const r = [await mcp.addServer('n', 'https://x', { scope, cwd }), await mcp.addServerWithHeader('n', 'https://x', 'H', 't', { scope, cwd }), await mcp.removeServer('n', { scope, cwd }), await mcp.getServer('n', cwd)]; return { err: r.slice(0, 3).map((x) => x.error || ''), at: [...new Set(calls().map((c) => c.cwd === process.env.HOME ? 'HOME' : path.basename(c.cwd)))].sort(), n: calls().length }; };
    const out = { user: await all(job, 'user'), local: await all(job, 'local'), clean: await all(clean, 'local'), agent: await all(agent, 'local') };
    fs.rmSync(taint.TAINT_FILE()); fs.rmSync(taint.TAINT_FILE() + '.bak', { force: true }); taint._reload(); out.lost = taint.snapshot().lost; out.agentLost = await all(agent, 'local');
    emit(out);
  `);
  expect(o.user).toEqual({ err: ['', '', ''], at: ['HOME'], n: 6 });
  expect([o.local.err.every((e: string) => /not run: a restricted session wrote/.test(e)), o.local.at, o.local.n]).toEqual([true, ['HOME'], 1]);
  expect(o.clean).toEqual({ err: ['', '', ''], at: ['clean'], n: 6 });
  expect([o.agent, o.lost, o.agentLost]).toEqual([{ err: ['', '', ''], at: ['a'], n: 6 }, true, { err: ['', '', ''], at: ['a'], n: 6 }]);
});
