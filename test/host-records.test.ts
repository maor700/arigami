// Where a restricted session's own repo or folder is — what the host mounts, deletes, fetches
// from and runs git in — is the host's to write and nobody else's, whatever the token; and a path in that record counts only
// if the host's registry (lib/taint.ts, host-only) recorded exactly that folder, made for that session.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { runInChild } from './_child.js';
import { sidecar } from './_sidecar.ts';
import { tmpDir } from './_tmp.js';
import { PROTECTED_METADATA, PR_METADATA } from '../server/session-profile.ts';

const KEYS = ['fork', 'ownFolder', 'forkPending', 'boundTo'];
const BAD = { fork: { path: '/', origin: '/', originGitDir: '/', objectsRo: '/etc', keepRefs: ['refs/heads/main'], kind: 'reference', branch: null, createdAt: '' }, ownFolder: { path: '/tmp/x', origin: '/', reason: 'x', createdAt: '' }, forkPending: { branch: 'x', base: 'y' }, boundTo: 'sess_other' };

test('state: no caller writes them through a patch or a create; the host does, by saying so', () => {
  const r = runInChild(`
    const state = await import('./server/state.ts'), BAD = ${JSON.stringify(BAD)};
    const s = state.createSession({ title: 't', cwd: '/', metadata: { ...BAD, kept: 1 } });
    const created = { ...s.metadata }; state.patchSession(s.id, { metadata: { ...BAD, also: 2 } }); const patched = { ...state.getSession(s.id).metadata };
    state.patchSession(s.id, { metadata: { fork: { path: 'host' } } }, { host: true }); state.patchSession(s.id, { metadata: { fork: null, boundTo: null } });
    const c = state.createSession({ title: 'c', cwd: '/', metadata: { x: 1 }, hostMetadata: { boundTo: 'sess_p', forkPending: { branch: 'b' }, role: 'not-one-of-them' } });
    emit({ created, patched, host: state.getSession(s.id).metadata.fork, child: c.metadata });
  `, { ARIGAMI_DIR: tmpDir('hr-'), HOME: tmpDir('hr-h-') });
  if (!r.ok) throw new Error(r.error);
  for (const m of [r.out[0].created, r.out[0].patched]) for (const k of KEYS) expect([k, m[k]]).toEqual([k, undefined]);
  expect(r.out[0].created.kept).toBe(1);
  expect(r.out[0].patched.also).toBe(2);
  expect(r.out[0].host).toEqual({ path: 'host' });
  expect(r.out[0].child).toMatchObject({ x: 1, boundTo: 'sess_p', forkPending: { branch: 'b' } });
  expect(r.out[0].child.role).toBeUndefined();
});

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, log = path.join(D, 'calls'), stub = path.join(D, 'docker');
  fs.writeFileSync(stub, '#!' + process.execPath + '\\nrequire("fs").appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(process.argv.slice(2)) + "\\\\n");', { mode: 0o755 });
  const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
  const sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts'), rr = await import('./server/lib/restricted-repo.ts');
  const store = new Map(), routed = [];
  rr.wire({ getSession: (id) => store.get(id) || null, patchSession: (id, p) => { const s = store.get(id); s.metadata = { ...s.metadata, ...p.metadata }; }, setCwd: (id, c) => { store.get(id).cwd = c; },
    routeRun: async (cwd, argv) => { routed.push(cwd); return { code: 0, out: '', err: '' }; }, sidecar: false, workRoots: [], untildify: (p) => p, sessions: () => [...store.values()] });
  sbx.setSandboxRunDeps(() => [...store.values()], (p) => p);
  const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const repo = (...p) => { const d = mk(...p); execFileSync('git', ['-C', d, 'init', '-q', '-b', 'main']); return d; };
  const owner = repo(D, 'repos', 'owner'), home = mk(process.env.HOME, 'private'); fs.writeFileSync(path.join(home, 'f'), 'OWNER');
  const mine = repo(D, 'repos', '.arigami-restricted', 'sess_r', 'app'), objects = path.join(owner, '.git', 'objects');
  taint.record([mine], 'sess_r', 'own repo', { objectsRo: objects });
  const sess = (metadata, cwd = mine) => { const s = { id: 'sess_r', profile: { name: 'p', parent: null }, cwd, metadata }; store.set(s.id, s); return s; };
  const fork = (o = {}) => ({ fork: { kind: 'reference', path: mine, origin: owner, originGitDir: path.join(owner, '.git'), objectsRo: objects, branch: 'main', createdAt: '', ...o } });
  const plan = (s) => { const l = sbx.launchSpec(s, { bin: 'claude', args: [], cwd: s.cwd, env: { PATH: '/usr/bin:/bin' } }, 'claude'); return { error: l.error || '', rw: l.mounts.filter((m) => !m.ro).map((m) => m.source), ro: l.mounts.filter((m) => m.ro).map((m) => m.source) }; };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('hr-u-'), ARIGAMI_PORT: '3520', HOME: tmpDir('hr-uh-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

describe('a record is checked against what the host recorded', () => {
  test('a good one works: its folder is mounted, the owner objects read-only', () => {
    const o = run(`const p = plan(sess(fork())); emit({ error: p.error, mine: p.rw.includes(mine), objects: p.ro.includes(objects) });`);
    expect(o).toEqual({ error: '', mine: true, objects: true });
  });
  test('a foreign objectsRo is not mounted: only the one the registry holds', () => {
    const o = run(`const p = plan(sess(fork({ objectsRo: home }))); emit({ home: [...p.rw, ...p.ro].includes(home), objects: p.ro.includes(objects) });`);
    expect(o).toEqual({ home: false, objects: true });
  });
  test("a path the host did not make for it ('/', the owner's repo, a private folder, another session's): not started, nothing of it mounted", () => {
    const o = run(`
      const other = repo(D, 'repos', '.arigami-restricted', 'sess_o', 'app'); taint.record([other], 'sess_o', 'own repo');
      const out = []; for (const [p, cwd] of [['/', owner], [owner, owner], [home, home], [other, other], [path.dirname(mine), mine]]) for (const md of [fork({ path: p }), { ownFolder: { path: p, origin: D, reason: 'x', createdAt: '' } }]) { const l = plan(sess(md, cwd)); out.push(!!l.error && ![...l.rw].some((m) => [owner, home, other].includes(m))); }
      emit({ out, need: rr.needsOwnRepo(sess(fork({ path: '/' }), owner)) });
    `);
    expect(o.out).toEqual(o.out.map(() => true));
    expect(o.need).toBe(true);
  });
  test('delete: only the folder the host made; any other is kept, with the reason; refs of others stay', async () => {
    const o = run(`
      const res = {}; for (const [k, md] of Object.entries({ own: { ownFolder: { path: home, origin: D, reason: 'x', createdAt: '' } }, fork: fork({ path: home }), above: { ownFolder: { path: path.dirname(mine), origin: D, reason: 'x', createdAt: '' } } })) res[k] = await rr.removeOwnRepo(sess(md));
      const link = path.join(D, 'repos', '.arigami-restricted', 'sess_r', 'work'); fs.symlinkSync(home, link); res.link = await rr.removeOwnRepo(sess({ ownFolder: { path: link, origin: D, reason: 'x', createdAt: '' } }));
      const kept = fs.existsSync(path.join(home, 'f')) && fs.existsSync(mine);
      execFileSync('git', ['-C', owner, '-c', 'user.name=x', '-c', 'user.email=x@y', 'commit', '-q', '--allow-empty', '-m', 'i']); const sha = execFileSync('git', ['-C', owner, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      for (const r of ['refs/heads/keepme', 'refs/arigami/keep/sess_o/' + sha, 'refs/arigami/keep/sess_r/' + sha]) execFileSync('git', ['-C', owner, 'update-ref', r, sha]);
      const real = await rr.removeOwnRepo(sess(fork({ keepRefs: ['refs/heads/keepme', 'refs/arigami/keep/sess_o/' + sha, 'refs/arigami/keep/sess_r/' + sha] })));
      emit({ removed: Object.values(res).map((r) => r.removed), reasons: Object.values(res).every((r) => /the host/.test(r.reason || '')), kept, real: real.removed, gone: !fs.existsSync(mine), refs: execFileSync('git', ['-C', owner, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim().split('\\n').map((r) => r.replace(sha, 'S')) });
    `);
    expect(o).toMatchObject({ removed: [false, false, false, false], reasons: true, kept: true, real: true, gone: true });
    expect(o.refs).toEqual(['refs/arigami/keep/sess_o/S', 'refs/heads/keepme', 'refs/heads/main'].sort());
  });
  test('bring-back runs in, and reads objects through, only what the host recorded', async () => {
    const o = run(`
      const r = await rr.bringBack(sess(fork({ path: owner }))); const n = routed.length;
      emit({ ok: r.ok, reason: r.reason || '', n });
    `);
    expect(o).toMatchObject({ ok: false, n: 0 });
    expect(o.reason).toMatch(/the host/);
  });
});

test('T3: a plain folder it was given, swapped for a link from above: not started where the link leads — unless the owner says so; a rename is still its folder', () => {
  const o = run(`
    const area = mk(D, 'workspace', 'area'), job = mk(area, 'job'), s = (o = {}) => ({ id: 'sess_p', profile: { name: 'p', parent: null }, cwd: path.join(area, 'job'), metadata: {}, ...o }); store.set('sess_p', s());
    const first = plan(s()).error; taint.record([job], 'sess_p', 't'); const again = plan(s()).error;
    const moved = path.join(area, 'moved'); fs.renameSync(job, moved); fs.symlinkSync(moved, job); const renamed = plan(s()).error;
    fs.unlinkSync(job); fs.symlinkSync(home, job); const l = plan(s()), ready = rr.readiness('sess_p');
    emit({ first, again, renamed, swapped: l.error, mounted: [...l.rw, ...l.ro].includes(home), ready: ready.error || '', accepted: plan(s({ folderAccepted: { path: home } })).error });
  `);
  expect(o).toMatchObject({ first: '', again: '', renamed: '', mounted: false, accepted: '' });
  for (const e of [o.swapped, o.ready]) expect(e).toMatch(/leads out of the one it was given/);
});

test('a repo another restricted session was given too is not "solely its own"; one it was first in, with nobody else, is; the API names every writer', async () => {
  const o = run(`
    const r = repo(D, 'repos', 'shared'), s = { id: 'sess_a', profile: { name: 'p', parent: null }, cwd: r, metadata: {} }; taint.record([r], 'sess_a', 't');
    const alone = rr.needsOwnRepo(s); taint.record([r], 'sess_b', 't');
    const plain = mk(D, 'workspace', 'p'), p = { id: 'sess_a', profile: { name: 'p', parent: null }, cwd: plain, metadata: {} }; taint.record([plain], 'sess_a', 't'); taint.record([plain], 'sess_b', 't');
    emit({ alone, both: rr.needsOwnRepo(s), second: rr.needsOwnRepo({ ...s, id: 'sess_b' }), plainFirst: rr.ownFolderReason(p), plainSecond: !!rr.ownFolderReason({ ...p, id: 'sess_b' }) });
  `);
  expect(o).toEqual({ alone: false, both: true, second: true, plainFirst: null, plainSecond: true });
});

test('over HTTP: a restricted token on itself and on a child it creates, and a Full token on it — the record is unchanged', async () => {
  const dir = tmpDir('hr-http-'), home = path.join(dir, 'home'), ws = path.join(dir, 'workspace', 'w'), job = path.join(ws, 'job'), full = path.join(dir, 'full');
  for (const d of [home, job, full]) fs.mkdirSync(d, { recursive: true });
  const stub = path.join(ws, 'stub.js');
  fs.writeFileSync(stub, `#!${process.execPath}\nconst fs=require('fs');const f=${JSON.stringify(ws)}+'/'+process.env.ARIGAMI_SESSION_ID+'.tok';fs.writeFileSync(f+'.t',process.env.ARIGAMI_TOKEN||'');fs.renameSync(f+'.t',f);setInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const sb = await sidecar([ws]);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'sidecar', engines: { claude: stub } } }));
  const host = spawn('bun', ['server/index.ts'], { cwd: path.resolve(import.meta.dir, '..'), stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ...sb.env, ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'pairing', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_SUPERVISOR: '0', ARIGAMI_BRIEF: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } });
  const base = `http://127.0.0.1:${port}`;
  const until = async (f: () => any, ms = 20000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(60)) { const v = await f(); if (v) return v; } throw new Error('condition not met'); };
  const call = async (tok: string, m: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as any }; };
  try {
    await until(async () => (await fetch(base + '/__health').catch(() => null))?.ok);
    const code = await until(() => { try { return fs.readFileSync(path.join(dir, 'run', 'pairing-code'), 'utf8').trim(); } catch { return ''; } });
    const pr = await fetch(base + '/__api/auth/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 'owner@example.com' }) });
    const admin = ((await (await fetch(base + '/__api/auth/tokens', { method: 'POST', headers: { 'content-type': 'application/json', cookie: String(pr.headers.get('set-cookie')).split(';')[0] }, body: '{"label":"t"}' })).json()) as any).token;
    await call(admin, 'PUT', '/__api/session-profiles', { profiles: { p: { tools: ['git'], maySpawn: true } }, attach: {} });
    const tok = (id: string) => until(() => { try { return fs.readFileSync(path.join(ws, id + '.tok'), 'utf8'); } catch { return ''; } });
    const r = (await call(admin, 'POST', '/__api/sessions', { title: 'r', profile: 'p', cwd: job })).json, rt = await tok(r.id);
    const f = (await call(admin, 'POST', '/__api/sessions', { title: 'f', cwd: full })).json, ft = await tok(f.id);
    const md = async (id: string) => (await call(admin, 'GET', `/__api/sessions/${id}`)).json.metadata || {};
    const before = await md(r.id);
    for (const t of [rt, ft, admin]) for (const k of KEYS) await call(t, 'PATCH', `/__api/sessions/${r.id}`, { metadata: { [k]: (BAD as any)[k] } });
    const after = await md(r.id);
    for (const k of KEYS) expect([k, after[k]]).toEqual([k, before[k]]);
    // every other key a session may not set: nothing of them on itself, nor on a child it creates
    const NO = [...PROTECTED_METADATA].filter((k) => !KEYS.includes(k) && k !== 'port');
    expect(NO.length).toBeGreaterThan(30);
    for (const k of NO) await call(rt, 'PATCH', `/__api/sessions/${r.id}`, { metadata: { [k]: 'SET-BY-SESSION' } });
    const own = await md(r.id);
    for (const k of NO) expect([k, own[k]]).not.toEqual([k, 'SET-BY-SESSION']);
    // the pull request fields are refused, not dropped (the owner's decision): each alone, on itself and on a child, with nothing written
    const PR = ['pr', 'prNumber', 'prBase', 'reviewedSha'], sessions = async () => JSON.stringify(((await call(admin, 'GET', '/__api/sessions')).json as any[]).map((s) => s.id).sort());
    expect([...PR_METADATA].sort()).toEqual([...PR].sort());
    for (const k of PR) expect([k, NO.includes(k)]).toEqual([k, true]);
    for (const k of PR) {
      const was = await md(r.id), all = await sessions();
      expect(all).toContain(r.id);
      expect([k, (await call(rt, 'PATCH', `/__api/sessions/${r.id}`, { title: 'renamed', metadata: { [k]: 'SET-BY-SESSION', beside: k } })).status]).toEqual([k, 403]);
      expect([k, (await call(rt, 'POST', '/__api/sessions', { title: 'kid-pr', metadata: { [k]: 'SET-BY-SESSION' } })).status]).toEqual([k, 403]);
      const now = (await call(admin, 'GET', `/__api/sessions/${r.id}`)).json;
      expect([k, now.title, now.metadata?.[k], now.metadata?.beside]).toEqual([k, 'r', was[k], undefined]);
      expect([k, now.metadata?.[k]]).not.toEqual([k, 'SET-BY-SESSION']);
      expect([k, await sessions()]).toEqual([k, all]);
    }
    const c2 = await call(rt, 'POST', '/__api/sessions', { title: 'kid2', metadata: Object.fromEntries(NO.filter((k) => !PR.includes(k)).map((k) => [k, 'SET-BY-SESSION'])) });
    expect(c2.status).toBe(201);
    const cm = await md(c2.json.id);
    for (const k of NO) expect([k, cm[k]]).not.toEqual([k, 'SET-BY-SESSION']);
    // the dev-server slot is the host's to hand out: not a number a session picks (it would take another's)
    await call(rt, 'PATCH', `/__api/sessions/${r.id}`, { metadata: { port: 22222 } });
    expect((await md(r.id)).port).toBeUndefined();
    const slot = (await call(rt, 'PATCH', `/__api/sessions/${r.id}`, { metadata: { needs_server: true } })).status;
    expect([slot, (await md(r.id)).port !== 22222]).toEqual([200, true]);
    const kid = await call(rt, 'POST', '/__api/sessions', { title: 'kid', metadata: BAD });
    expect(kid.status).toBe(201);
    const km = await md(kid.json.id);
    expect([km.fork, km.forkPending, km.ownFolder?.path === BAD.ownFolder.path, km.boundTo === BAD.boundTo]).toEqual([undefined, undefined, false, false]);
    expect((await call(admin, 'POST', '/__api/sessions', { title: 'byadmin', cwd: full, metadata: BAD })).json.metadata?.fork).toBeUndefined();
  } finally {
    const gone = new Promise((res) => host.once('exit', res)); host.kill('SIGTERM'); await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]); sb.stop();
  }
}, 60_000);
