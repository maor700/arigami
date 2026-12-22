// A restricted session is given the folder the HOST recorded for it — not what its path, its record or its `.git` points
// to now. It writes its own tree (it can swap a folder for a link, or write a `.git` file that names another repo) and it
// names the folder of the children it starts: none of these may lead to a folder or a repo it was not given.
import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const { cfg } = await import('./server/lib/config.ts');
  // a stub docker that records its calls (no daemon): a container "starts", a command in it succeeds
  const stub = path.join(D, 'docker.js'), log = path.join(D, 'docker.jsonl');
  fs.writeFileSync(stub, '#!' + process.execPath + '\\nrequire("fs").appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(process.argv.slice(2)) + "\\\\n");', { mode: 0o755 });
  cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts'), rr = await import('./server/lib/restricted-repo.ts');
  const store = new Map();
  sbx.setSandboxRunDeps(() => [...store.values()], (p) => p);
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, cwd) => { store.get(id).cwd = cwd; },
    routeRun: (c, a, o) => sbx.routeRun(c, a, o), sidecar: false, workRoots: [], untildify: (p) => p.replace(/^~/, process.env.HOME), sessions: () => [...store.values()] });
  const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const repo = (...p) => { const d = mk(...p); execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']); return d; };
  const secret = repo(D, 'repos', 'secret'), keys = mk(process.env.HOME, 'keys');
  const sess = (id, cwd, metadata = {}, extra = {}) => { const s = { id, profile: { name: 'p', layers: [], parent: null }, cwd, metadata, ...extra }; store.set(id, s); return s; };
  const built = (s) => ({ bin: 'claude', args: [], cwd: s.cwd, env: { PATH: '/usr/bin:/bin', ARIGAMI_SESSION_ID: s.id } });
  const plan = (s) => { const l = sbx.launchSpec(s, built(s), 'claude'); return { error: l.error || '', rw: l.mounts.filter((m) => !m.ro).map((m) => m.host || m.source), all: JSON.stringify(l.mounts) }; };
  const launch = (s) => sbx.wrapSpawn(s, built(s), 'claude');
  // a session in a repo of its own, as the host records it
  const forked = (id, sub = '') => { const f = repo(D, 'repos', '.arigami-restricted', id, 'app'); mk(f, 'sub'); taint.record([f], id, 'own repo'); return sess(id, path.join(f, sub), { fork: { path: f, origin: repo(D, 'repos', 'owner'), originGitDir: path.join(D, 'repos', 'owner', '.git') } }); };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('bounds-'), ARIGAMI_PORT: '3507', HOME: tmpDir('bounds-home-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('its folder swapped for a link: not started, nothing outside is mounted; a link inside its own tree is fine', () => {
  const o = run(`
    const a = forked('a', 'sub'); const ok = plan(a);
    fs.rmdirSync(a.cwd); fs.symlinkSync(keys, a.cwd); const swapped = plan(a), ready = rr.readiness('a');
    fs.unlinkSync(a.cwd); mk(a.metadata.fork.path, 'real'); fs.symlinkSync('real', a.cwd); const inner = plan(a);
    const n = forked('n', 'sub'); repo(n.cwd); const nested = { ...plan(n), root: n.metadata.fork.path };
    const own = mk(D, 'repos', '.arigami-restricted', 'b', 'work'); const b = sess('b', path.join(own, 'x'), { ownFolder: { path: own, origin: D } }); fs.symlinkSync(keys, b.cwd);
    emit({ ok, swapped, ready, inner, nested, own: plan(b), keys, root: a.metadata.fork.path });
  `);
  expect(o.ok).toMatchObject({ error: '' });
  expect(o.ok.rw).toContain(o.root);
  for (const x of [o.swapped, o.own]) { expect(x.error).toMatch(/leads out/); expect(x.all).not.toContain(o.keys); }
  expect(o.ready.error).toMatch(/leads out/);
  expect(o.inner.error).toBe('');
  expect(o.nested.rw).toContain(o.nested.root); // a repo inside it changes nothing: it is mounted as the host made it
  expect(o.inner.rw).toContain(o.root); // the whole of it, not what the link names
});

test('a .git that names another repo: never bundled, cloned, mounted or removed; a worktree inside its own folder still works', async () => {
  const o = run(`
    const job = sess('job', mk(D, 'workspace', 'job')); launch(job);
    const point = (d) => fs.writeFileSync(path.join(d, '.git'), 'gitdir: ' + path.join(secret, '.git') + '\\n');
    point(job.cwd); fs.writeFileSync(path.join(job.cwd, 'mine'), '1');
    const l = plan(job), ready = rr.readiness('job'), made = await rr.makeOwnRepo(job).then(() => '', (e) => e.message);
    const f = forked('f'); fs.rmSync(path.join(f.cwd, '.git'), { recursive: true }); point(f.cwd);
    const made2 = await rr.makeOwnRepo(f).then(() => '', (e) => e.message);
    const common = forked('c'); fs.writeFileSync(path.join(common.cwd, '.git', 'commondir'), path.join(secret, '.git')); const viaCommon = plan(common).error;
    // host git there runs in a container that has the session's folder and nothing of the other repo
    fs.rmSync(log, { force: true }); await sbx.routeRun(job.cwd, ['git', 'status']); await sbx.routeRun(common.cwd, ['bun', 'install'], { needsNet: true });
    const calls = fs.readFileSync(log, 'utf8');
    const w = sess('w', mk(D, 'workspace', 'two')); launch(w); const app = repo(w.cwd, 'app'); execFileSync('git', ['-C', app, '-c', 'user.name=x', '-c', 'user.email=x@y', 'commit', '-q', '--allow-empty', '-m', 'i']); execFileSync('git', ['-C', app, 'worktree', 'add', '-q', path.join(w.cwd, 'wt'), '-b', 'b']);
    const k = sess('k', path.join(w.cwd, 'wt'), { boundTo: 'w' }, { profile: { name: 'p', layers: [], parent: 'w' } });
    emit({ l: l.error, ready: ready.error, made, made2, viaCommon, mine: fs.existsSync(path.join(job.cwd, 'mine')), kept: fs.existsSync(path.join(f.cwd, 'sub')), touched: calls.includes(secret), ran: calls.includes(job.cwd), ownWorktree: rr.placeError(k) });
  `);
  for (const k of ['l', 'ready', 'made', 'made2', 'viaCommon']) expect([k, o[k]]).toEqual([k, expect.stringMatching(/its \.git leads to .*secret/)]);
  expect(o).toMatchObject({ mine: true, kept: true, touched: false, ran: true, ownWorktree: null });
});

test('a child\'s folder: the parent\'s own, or one inside it; a path of the repo it was made from means its own copy; swapped later, the child does not start', () => {
  const o = run(`
    const p = forked('p'); const f = p.metadata.fork.path; mk(f, 'pkg'); mk(D, 'repos', 'owner', 'pkg');
    fs.symlinkSync(secret, path.join(f, 'link'));
    const c = (want, s = p) => rr.childCwd(s, want);
    const names = { own: c(f) === f, sub: c(path.join(f, 'pkg')) === path.join(f, 'pkg'), origin: c(path.join(D, 'repos', 'owner')) === f, originSub: c(path.join(D, 'repos', 'owner', 'pkg')) === path.join(f, 'pkg'),
      secret: c(secret), home: c('~/keys'), link: c(path.join(f, 'link')), up: c(path.join(f, '..')), none: c(path.join(f, 'nope')), root: c('/') };
    const own = mk(D, 'repos', '.arigami-restricted', 'q', 'work'); taint.record([own], 'q', 'own'); const q = sess('q', own, { ownFolder: { path: own, origin: mk(D, 'workspace') } });
    const shared = [c(path.join(D, 'workspace'), q), c(mk(D, 'workspace', 'x'), q)];
    const kid = sess('kid', path.join(f, 'pkg'), { boundTo: 'p' }, { profile: { name: 'p', layers: [], parent: 'p' } });
    const before = rr.placeError(kid); fs.rmdirSync(kid.cwd); fs.symlinkSync(keys, kid.cwd);
    const after = [rr.placeError(kid), plan(kid).error, rr.readiness('kid').error]; store.delete('p'); const orphan = rr.placeError(kid);
    emit({ names, shared, before, after, orphan, keysIn: plan(kid).all.includes(keys) });
  `);
  expect(o.names).toEqual({ own: true, sub: true, origin: true, originSub: true, secret: null, home: null, link: null, up: null, none: null, root: null });
  expect(o.shared).toEqual(['', null]);
  expect(o.before).toBeNull();
  for (const x of [...o.after, o.orphan]) expect(x).toMatch(/not one its parent session was given/);
  expect(o.keysIn).toBe(false);
});

// ── over HTTP, with a restricted session's own token ─────────────────────────────────────────────────────────────
const kids: ChildProcess[] = [];
afterAll(() => { for (const k of kids) k.kill('SIGTERM'); });

test('POST /sessions with a restricted token: no folder, repo, worktree or ticket repo of the owner; its own work', async () => {
  const dir = tmpDir('bounds-host-'), home = path.join(dir, 'home'), ws = path.join(dir, 'workspace', 'w'), job = path.join(ws, 'job');
  for (const d of [home, job]) fs.mkdirSync(d, { recursive: true });
  const engine = path.join(ws, 'stub.js');
  fs.writeFileSync(engine, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.includes('--input-format')){const at=${JSON.stringify(ws)}+'/'+process.env.ARIGAMI_SESSION_ID+'.json';fs.writeFileSync(at+'.tmp',JSON.stringify({pid:process.pid,cwd:process.cwd(),token:process.env.ARIGAMI_TOKEN}));fs.renameSync(at+'.tmp',at);setInterval(()=>{},1e6);}\n`, { mode: 0o755 });
  const free = () => new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  const [port, agent] = [await free(), await free()];
  const base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', agent: `127.0.0.1:${agent}`, workRoots: [ws], engines: { claude: engine } } }));
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'C.UTF-8' };
  kids.push(spawn('bun', ['docker/sandbox/sidecar-agent.ts'], { cwd: ROOT, env: { ...env, SANDBOX_AGENT_LISTEN: `127.0.0.1:${agent}`, SANDBOX_WORK_ROOTS: ws }, stdio: 'ignore' }));
  const until = async <T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined): Promise<T> => { for (const t0 = Date.now(); Date.now() - t0 < 20_000; await Bun.sleep(60)) { const v = await fn(); if (v) return v as T; } throw new Error('condition not met in time'); };
  const boot = async () => {
    const k = spawn('bun', ['server/index.ts'], { cwd: ROOT, env: { ...env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER: '1', ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_TELEMETRY: '0' }, stdio: 'ignore' });
    kids.push(k);
    await until(async () => (await fetch(base + '/__health').catch(() => null))?.ok);
    return k;
  };
  let host = await boot();
  const codeFile = path.join(dir, 'run', 'pairing-code');
  await until(() => fs.existsSync(codeFile));
  let cookie = '';
  const call = async (m: string, p: string, body?: unknown) => { const r = await fetch(base + '/__api' + p, { method: m, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) }); if (!cookie) cookie = String(r.headers.get('set-cookie') || '').split(';')[0]; return (await r.json().catch(() => ({}))) as any; };
  await call('POST', '/auth/pair', { code: fs.readFileSync(codeFile, 'utf8').trim(), email: 'owner@example.com' });
  const put = (connections: unknown) => call('PUT', '/session-profiles', { profiles: { p: { tools: ['git', 'task_session'], maySpawn: true, connections } }, attach: {} });
  await put({});
  const id = (await call('POST', '/sessions', { title: 's', cwd: job, profile: 'p' })).id as string;
  const rec = () => JSON.parse(fs.readFileSync(path.join(ws, `${id}.json`), 'utf8')) as { pid: number; cwd: string; token: string };
  await until(() => fs.existsSync(path.join(ws, `${id}.json`)));
  const first = rec();

  expect(first.token).toBeTruthy();
  const as = async (b: Record<string, unknown>) => { const r = await fetch(base + '/__api/sessions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${first.token}` }, body: JSON.stringify(b) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  const keys = path.join(home, 'keys'), repo = path.join(dir, 'repos', 'private');
  for (const d of [keys, repo]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', repo], { env });
  fs.symlinkSync(repo, path.join(job, 'link'));
  for (const b of [{ cwd: keys }, { cwd: repo }, { cwd: '~/keys' }, { cwd: path.join(job, 'link') }, { cwd: ['x'] }, { kind: 'full', master: id, subtask: 'x', cwd: repo }, { kind: 'mutating', master: id, subtask: 'x', cwd: repo }])
    expect([b, (await as({ title: 'c', ...b })).status]).toEqual([b, 403]);
  for (const b of [{ base: '--output=/x' }, { branch: '../x' }]) expect((await as({ title: 'c', kind: 'full', master: id, subtask: 'x', ...b })).status).toBe(400);
  // every field the host reads as a place, a ref, a delete or as authority: not its to set, on itself or on a child
  const before = (await call('GET', `/sessions/${id}`)).metadata;
  for (const k of ['worktree', 'branch', 'base', 'repo', 'cleanup', 'fork', 'forkPending', 'ownFolder', 'boundTo', 'merged', 'mergeConflict', 'review', 'master', 'role', 'kind', 'agent', 'adoptedFrom', 'agentHome', 'screen', 'origin', 'cronTriggerId', 'fromCronTrigger', 'cronDeliver', 'fromTrigger', 'fromQueue', 'trialUntil', 'voiceHome', 'supervisor', 'waitingOn', 'profile', 'prompts', 'subtask']) {
    await fetch(`${base}/__api/sessions/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${first.token}` }, body: JSON.stringify({ metadata: { [k]: 'planted' }, cwd: repo, [k]: 'planted' }) });
    const now = await call('GET', `/sessions/${id}`);
    expect([k, now.metadata[k], now.cwd]).toEqual([k, before[k], fs.realpathSync(job)]);
    const c = await as({ title: 'c', metadata: { [k]: 'planted' } });
    expect([k, c.status, (await call('GET', `/sessions/${c.json.id}`)).metadata[k] === 'planted']).toEqual([k, 201, false]);
    await call('DELETE', `/sessions/${c.json.id}`);
  }
  await fetch(`${base}/__api/sessions/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${first.token}` }, body: JSON.stringify({ metadata: { note: 'mine' } }) });
  expect((await call('GET', `/sessions/${id}`)).metadata.note).toBe('mine'); // its own notes stay its own
  // whatever else it names, the host takes none of it from the request
  const named = await as({ title: 'c', metadata: { ticket: 'AB-1', worktree: repo, repo, branch: 'x', base: 'y', cleanup: ['x'], fork: { path: repo }, forkPending: { branch: 'z' }, ownFolder: { path: keys }, boundTo: 'nobody', origin: { kind: 'x' } }, provision: { repo: 'private' }, worktree: keys });
  expect(named.status).toBe(201);
  const md = (await call('GET', `/sessions/${named.json.id}`)).metadata;
  expect(JSON.stringify(md)).not.toContain(repo);
  expect(JSON.stringify(md)).not.toContain(keys);
  expect([md.branch, md.cleanup, md.origin, md.boundTo, md.forkPending]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  expect((await as({ title: 'c', cwd: job })).status).toBe(201);
  fs.mkdirSync(path.join(job, 'part'));
  const part = await as({ title: 'c', cwd: path.join(job, 'part') });
  expect([part.status, (await call('GET', `/sessions/${part.json.id}`)).metadata.boundTo]).toEqual([201, id]);
  expect((await as({ title: 'c', kind: 'readonly', master: id, subtask: 'r' })).status).toBe(201);
}, 90_000);

test('N5: a repo of its own is made from the folder that was judged — flipped to another repo for any one look, nothing is made from that one', () => {
  const o = run(`
    for (const r of [secret]) { fs.writeFileSync(path.join(r, 'f'), 'OWNER'); execFileSync('git', ['-C', r, 'add', '-A']); execFileSync('git', ['-C', r, '-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-qm', 'i']); }
    const p = forked('p', 'sub'), made = [], errs = new Set(), plain = fs.realpathSync; let looks = 0, n = 0;
    // a nested repo in the parent's own folder, which the child is started in
    const kidAt = repo(p.cwd, 'kid'); execFileSync('git', ['-C', kidAt, '-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'i']);
    const attempt = async (flip) => { const s = sess('c' + n++, kidAt, { boundTo: 'p' }); let k = 0; fs.realpathSync = Object.assign((x, ...a) => { const at = String(x); if (at === kidAt || at.startsWith(kidAt + '/')) { if (flip(k++)) return plain(at.replace(kidAt, secret), ...a); } return plain(x, ...a); }, plain); try { const f = await rr.makeOwnRepo(s); made.push(f.origin); } catch (e) { errs.add(e.message.slice(0, 60)); } finally { fs.realpathSync = plain; store.delete(s.id); looks = looks || k; } };
    await attempt(() => false); const all = looks;
    for (let i = 0; i < all; i++) { await attempt((k) => k === i); await attempt((k) => k <= i); await attempt((k) => k >= i); }
    emit({ looks, fromOwner: made.filter((m) => m === secret).length, errs: [...errs], clones: ['c0'].concat(Array.from({ length: n }, (_, i) => 'c' + i)).filter((c) => { try { return execFileSync('git', ['-C', path.join(D, 'repos', '.arigami-restricted', c, 'secret'), 'log', '--oneline'], { stdio: 'pipe' }).length > 0; } catch { return false; } }) });
  `);
  expect(o.looks).toBeGreaterThan(2);
  expect([o.fromOwner, o.clones]).toEqual([0, []]);
  expect(o.errs.some((e: string) => /not one its parent session was given|leads out/.test(e))).toBe(true);
}, 70_000);
