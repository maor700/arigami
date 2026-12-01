// What the HOST reads, sends or writes for a running restricted session — a publish, a gatekeeper push
// or checkout — goes by the folder as it is now, judged, not by the path the session was given: it can swap that for a link.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const { cfg } = await import('./server/lib/config.ts'); cfg.reposDir = path.join(process.env.HOME, 'repos'); cfg.sandbox = { mode: 'docker', image: 'x', docker: '/bin/false' };
  const state = await import('./server/state.ts'), taint = await import('./server/lib/taint.ts'), rr = await import('./server/lib/restricted-repo.ts'), art = await import('./server/artifacts.ts'), gw = await import('./server/lib/mcp-gateway.ts');
  rr.wire({ getSession: (id) => state.getSession(id), sessions: () => state.listSessions(), patchSession: (id, p) => state.patchSession(id, p, { host: true }), setCwd: () => {}, routeRun: async () => null, sidecar: false, workRoots: [], untildify: (p) => p.replace(/^~(?=\\/|$)/, process.env.HOME) });
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.email=a@b', '-c', 'user.name=x', ...a], { encoding: 'utf8' }).trim();
  const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
  const repo = (d, text) => { mk(d); g(d, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'f.txt'), text); g(d, 'add', '-A'); g(d, 'commit', '-qm', 'i'); return d; };
  const owner = repo(path.join(mk(process.env.HOME, 'private'), 'owner'), 'OWNER-PRIVATE');
  // a session in a subfolder of its own repo, as the host records it
  const forked = (sub = 'sub') => { const s = state.createSession({ title: 't', cwd: process.env.HOME }); s.profile = { name: 'p', layers: [], parent: null }; const f = repo(path.join(cfg.reposDir, '.arigami-restricted', s.id, 'app'), 'mine'); mk(f, sub); taint.record([f], s.id, 'own repo'); s.cwd = path.join(f, sub); state.patchSession(s.id, { metadata: { fork: { path: f, origin: owner, kind: 'reference' } } }, { host: true }); fs.writeFileSync(path.join(s.cwd, 'page.html'), 'PAGE'); return s; };
  const swap = (s, to = owner) => { fs.renameSync(s.cwd, s.cwd + '.was'); fs.symlinkSync(to, s.cwd); };
  const publish = (s, p) => { try { return art.publish(s.id, { path: p, title: 't' }).artifact.version; } catch (e) { return e.status + ' ' + e.message; } };
  const cwdFact = async (s) => (await gw.callerFacts(s))['arigami/cwd'];
`;
const run = (body: string, env: Record<string, string> = {}) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('rootnow-'), ARIGAMI_PORT: '3530', HOME: tmpDir('rootnow-h-'), ...env }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('publish and the facts an extension gets: the folder as it is; swapped for a link out: 403, and no folder', () => {
  const o = run(`
    const a = forked(), ok = [publish(a, 'page.html'), publish(a, path.join(a.cwd, 'page.html')), await cwdFact(a) === fs.realpathSync(a.cwd)];
    const scratch = (await import('./server/lib/scratch.ts')).ensure(a.id); fs.writeFileSync(path.join(scratch, 's.html'), 's'); ok.push(publish(a, path.join(scratch, 's.html')));
    const inner = forked(); mk(inner.metadata.fork.path, 'real'); fs.writeFileSync(path.join(inner.metadata.fork.path, 'real', 'page.html'), 'p'); fs.rmSync(inner.cwd, { recursive: true }); fs.symlinkSync('real', inner.cwd); ok.push(publish(inner, 'page.html'));
    const wt = forked(); wt.metadata.worktree = wt.cwd; ok.push(publish(wt, 'page.html'));
    swap(a); swap(wt); const swapped = [publish(a, 'f.txt'), publish(a, path.join(owner, 'f.txt')), publish(a, path.join(a.metadata.fork.path, 'f.txt')), publish(a, path.join(scratch, 's.html')), publish(wt, 'f.txt'), await cwdFact(a), await cwdFact(wt)];
    const dotgit = forked(); fs.renameSync(path.join(dotgit.metadata.fork.path, '.git'), path.join(dotgit.metadata.fork.path, 'g')); fs.writeFileSync(path.join(dotgit.metadata.fork.path, '.git'), 'gitdir: ' + path.join(owner, '.git') + '\\n');
    // a plain folder it was given, and the same swapped; a Full session as before
    const plain = state.createSession({ title: 'p', cwd: mk(process.env.HOME, 'ws', 'plain') }); plain.profile = { name: 'p', layers: [], parent: null }; taint.record([plain.cwd], plain.id, 'x'); fs.writeFileSync(path.join(plain.cwd, 'page.html'), 'P');
    ok.push(publish(plain, 'page.html')); swap(plain); swapped.push(publish(plain, 'f.txt'), await cwdFact(plain));
    const full = state.createSession({ title: 'f', cwd: mk(process.env.HOME, 'ws', 'full') }); fs.writeFileSync(path.join(full.cwd, 'page.html'), 'P'); swap(full); ok.push(publish(full, 'f.txt'));
    emit({ ok, swapped, dotgit: [publish(dotgit, 'page.html'), await cwdFact(dotgit)], stored: JSON.stringify(state.listSessions().filter((s) => s.profile).flatMap((s) => s.artifacts || []).map((x) => x.source)).includes('owner') });
  `);
  expect(o.ok).toEqual([1, 2, true, 1, 1, 1, 1, 1]);
  for (const x of o.swapped) expect(x === '' || /^403 .*leads out/.test(x) ? 'refused' : x).toBe('refused');
  expect(o.dotgit).toEqual([expect.stringMatching(/^403 .*\.git leads to/), '']);
  expect(o.stored).toBe(false);
});

test('the gatekeeper: push and checkout from the session\'s folder work; swapped — before the call, or between the host\'s word and the call — nothing is read or written', () => {
  const gk = tmpDir('rootnow-gk-');
  const o = run(`
    const crypto = require('node:crypto'), gk = process.env.GATEKEEPER_DIR, web = mk(gk, 'web'), up = path.join(web, 'o', 'app.git'); mk(path.dirname(up));
    execFileSync('git', ['clone', '-q', '--bare', repo(path.join(gk, 'seed'), 'upstream'), up]);
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    fs.writeFileSync(path.join(gk, 'identities.json'), JSON.stringify({ github: { appId: '1', installationId: '2', privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }) } }));
    fs.writeFileSync(path.join(gk, 'config.json'), JSON.stringify({ github: { repo: 'o/app', apiUrl: 'https://gh.test', webUrl: 'file://' + web } }));
    const svc = await import('./extensions/gatekeeper/lib/services.ts');
    svc.setFetch(async (url) => { const u = String(url), ok = (j) => new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } }); return u.includes('/access_tokens') ? ok({ token: 'ghs_FAKECANARY', expires_at: new Date(Date.now() + 3600e3).toISOString() }) : u.endsWith('/repos/o/app') ? ok({ full_name: 'o/app', default_branch: 'main' }) : new Response('{}', { status: 404 }); });
    const mod = await import('./extensions/gatekeeper/tools/module.ts'), tool = (n) => mod._test.sessionTools.find((t) => t.name === n);
    const run = async (s, n, a, cwd) => { const r = await tool(n).run(a, { caller: { session: s.id, shared: true, hostCall: false, profile: { name: 'r', grants: ['gatekeeper:github.read', 'gatekeeper:github.push'], parent: null }, lineage: [], cwd } }); return r.ok ? 'ok' : r.error; };
    const heads = () => execFileSync('git', ['--git-dir', up, 'for-each-ref', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\\n').filter(Boolean).sort().join();
    const s = forked(), out = {};
    out.checkout = await run(s, 'github_checkout', {}, await cwdFact(s)); g(path.join(s.cwd, 'app'), 'commit', '-q', '--allow-empty', '-m', 'w');
    out.push = await run(s, 'github_push', { branch: 'fix/ok', path: 'app' }, await cwdFact(s)); out.heads = heads();
    const given = await cwdFact(s); swap(s); const now = await cwdFact(s);
    out.after = []; for (const cwd of [now, given]) out.after.push(await run(s, 'github_push', { branch: 'fix/x', path: '.' }, cwd), await run(s, 'github_checkout', { path: 'made' }, cwd));
    emit({ ...out, headsAfter: heads(), wrote: fs.readdirSync(owner).sort() });
  `, { GATEKEEPER_DIR: gk });
  expect([o.checkout, o.push, o.heads]).toEqual(['ok', 'ok', 'fix/ok,main']);
  for (const x of o.after) expect(x).toMatch(/the host did not say where|not where the host gave it/);
  expect([o.headsAfter, o.wrote]).toEqual(['fix/ok,main', ['.git', 'f.txt']]);
}, 60_000);

test('the gatekeeper push: a checkout whose git data leads to another repo is refused, however it says so; what the host gave it still pushes', () => {
  const gk = tmpDir('rootnow-gk2-');
  const o = run(`
    const GP = await import('./extensions/gatekeeper/lib/git-push.ts'), gw2 = gw, out = {}, NL = String.fromCharCode(10);
    const s = forked(), facts = async () => { const f = await gw.callerFacts(s); return { roots: [f['arigami/cwd'], ...f['arigami/roots']].filter(Boolean), objects: f['arigami/objects'] }; };
    const own = await facts(), sha = g(owner, 'rev-parse', 'HEAD'); let n = 0;
    const push = async (dir, ref = 'main', o = own) => { const m = path.join(gk(), 'm' + n++ + '.git'); try { await GP.fetchFromSession(m, dir, ref, 'out', o); return 'ok'; } catch (e) { return e.message; } finally { if (fs.existsSync(m)) out.refs = (out.refs || '') + execFileSync('git', ['--git-dir', m, 'for-each-ref'], { encoding: 'utf8' }).split(NL).filter((l) => l.includes(sha)).join(); } };
    function gk() { return process.env.GATEKEEPER_DIR; }
    const at = (name) => repo(path.join(s.cwd, name), name), O = path.join(owner, '.git');
    const bad = { gitfile: () => { const d = mk(s.cwd, 'b1'); fs.writeFileSync(path.join(d, '.git'), 'gitdir: ' + O + NL); return d; },
      gitlink: () => { const d = mk(s.cwd, 'b2'); fs.symlinkSync(O, path.join(d, '.git')); return d; },
      commondir: () => { const d = at('b3'); fs.writeFileSync(path.join(d, '.git', 'commondir'), O); return d; },
      alternates: () => { const d = at('b4'); fs.writeFileSync(path.join(d, '.git', 'objects', 'info', 'alternates'), path.join(O, 'objects') + NL); fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), sha + NL); return d; },
      nested: () => { const a = at('b5a'), d = at('b5'); fs.writeFileSync(path.join(a, '.git', 'objects', 'info', 'alternates'), path.join(O, 'objects') + NL); fs.writeFileSync(path.join(d, '.git', 'objects', 'info', 'alternates'), path.join(a, '.git', 'objects') + NL); fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), sha + NL); return d; },
      objects: () => { const d = at('b6'); fs.rmSync(path.join(d, '.git', 'objects'), { recursive: true }); fs.symlinkSync(path.join(O, 'objects'), path.join(d, '.git', 'objects')); fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), sha + NL); return d; },
      loosedir: () => { const d = at('b7'); for (const e of fs.readdirSync(path.join(O, 'objects'))) if (e.length === 2) { fs.rmSync(path.join(d, '.git', 'objects', e), { recursive: true, force: true }); fs.symlinkSync(path.join(O, 'objects', e), path.join(d, '.git', 'objects', e)); } fs.writeFileSync(path.join(d, '.git', 'refs', 'heads', 'main'), sha + NL); return d; },
      inner: () => { const d = at('b8'); fs.renameSync(path.join(d, '.git'), path.join(d, 'x')); fs.mkdirSync(path.join(d, '.git')); fs.writeFileSync(path.join(d, '.git', '.git'), 'gitdir: ' + O + NL); return d; },
      fifo: () => { const d = at('b9'); execFileSync('mkfifo', [path.join(d, '.git', 'commondir')]); return d; } };
    out.bad = {}; for (const [k, f] of Object.entries(bad)) { const t = Date.now(); out.bad[k] = await push(f()); if (Date.now() - t > 4000) out.bad[k] += ' SLOW'; }
    // swapped while it is read: refused after the fetch too, and the mirror keeps nothing under that name
    const race = at('race'), real = path.join(race, '.git'); const p = push(race); fs.renameSync(real, path.join(race, 'was')); fs.symlinkSync(O, real); out.race = await p;
    // fine: an ordinary repo, a linked worktree of it, a bare one, one borrowing what the host recorded, one borrowing its own
    const ok = at('ok'); g(ok, 'worktree', 'add', '-q', path.join(s.cwd, 'ok-wt'), '-b', 'w'); execFileSync('git', ['clone', '-q', '--bare', ok, path.join(s.cwd, 'ok.bare')]);
    const ref = path.join(s.cwd, 'ok-ref'); execFileSync('git', ['clone', '-q', '--reference', owner, owner, ref]); const refs = { roots: own.roots, objects: [path.join(O, 'objects')] };
    const shared = path.join(s.cwd, 'ok-shared'); execFileSync('git', ['clone', '-q', '--shared', ok, shared]);
    const seen = out.refs; out.ok = [await push(ok), await push(path.join(s.cwd, 'ok-wt'), 'w'), await push(path.join(s.cwd, 'ok.bare')), await push(ref, 'main', refs), await push(shared)]; out.refs = seen;
    out.refNotRecorded = await push(ref, 'main'); out.refs = seen;
    out.none = await push(mk(s.cwd, 'none'));
    const f = await gw.callerFacts(s); out.facts = [f['arigami/roots'].join() === fs.realpathSync(s.metadata.fork.path), f['arigami/objects']];
    emit(out);
  `, { GATEKEEPER_DIR: gk });
  for (const [k, v] of Object.entries(o.bad)) expect([k, v]).toEqual([k, expect.stringMatching(/leads out of the session's own directory|not a plain file|could not read main/)]);
  expect(o.race).toMatch(/leads out|changed while|could not read/);
  expect(o.refs).toBe('');
  expect(o.ok).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  expect(o.refNotRecorded).toMatch(/alternates leads out/);
  expect(o.none).toMatch(/could not read main/);
  expect(o.facts).toEqual([true, []]);
}, 60_000);
