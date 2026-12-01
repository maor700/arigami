// Nothing fails open when the sandbox is off, not wired yet, or its wiring is missing. Host git in
// a tree a restricted session wrote is refused, never run; whether a restricted session needs a repo or folder of its own
// is decided from the disk and the registry, not from "nobody wired me". A repo no restricted session wrote is unchanged.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, marker = path.join(D, 'marker');
  const taint = await import('./server/lib/taint.ts');
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); fs.appendFileSync(path.join(p, 'f'), 'y'); return p; };
  const repo = mk(path.join(D, 'area', 'repo')), clean = mk(path.join(D, 'area2', 'clean'));
  fs.writeFileSync(path.join(repo, '.git', 'mon'), '#!/bin/sh\\necho ran >> ' + marker + '\\nprintf "/\\\\000"\\n', { mode: 0o755 });
  g(repo, 'config', 'core.fsmonitor', path.join(repo, '.git', 'mon'));
  const { cfg } = await import('./server/lib/config.ts');
  const ran = () => fs.existsSync(marker);
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('unw-'), ARIGAMI_PORT: '3508', HOME: tmpDir('unw-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('git, install and merge helpers with no hook: refused in a written tree, unchanged in any other', () => {
  const o = run(`
    taint.record([repo], 'sess_r', 'test');
    const git = await import('./server/git.ts'), merge = await import('./server/merge.ts');
    const written = await git.changesFor({ id: 'sess_f', cwd: repo, metadata: {} }, 'uncommitted');
    const st = await merge.baseStatus(repo, 'main', 'main');
    const other = await git.changesFor({ id: 'sess_f', cwd: clean, metadata: {} }, 'uncommitted');
    emit({ written: written.files.length, repoSeen: st.repo, other: other.files.map((f) => f.path), ran: ran() });
  `);
  expect(o).toEqual({ written: 0, repoSeen: false, other: ['f'], ran: false });
});

test('routeRun before its session list is wired, and with the sandbox off: refused in a written tree, the host in any other', () => {
  const o = run(`
    taint.record([repo], 'sess_r', 'test');
    const sbx = await import('./server/lib/sandbox.ts');
    const st = async (cwd) => { const r = await sbx.routeRun(cwd, ['git', 'status']); return r ? (/refused/.test(r.err) ? 'refused' : 'ran') : 'host'; };
    cfg.sandbox = { mode: 'off' };
    const unwired = [await st(repo), await st(clean)];
    // a restricted session's record on an owner repo it never ran in does not take host git there away
    sbx.setSandboxRunDeps(() => [{ id: 'sess_never', profile: { name: 'p' }, cwd: clean }], (p) => p);
    emit({ unwired, off: [await st(repo), await st(clean)], ran: ran() });
  `);
  expect(o).toEqual({ unwired: ['refused', 'host'], off: ['refused', 'host'], ran: false });
});

test('an unwired own-repo module still answers from the disk: an owner repo and a work area need a place of their own, and the launch is refused', () => {
  const o = run(`
    cfg.sandbox = { mode: 'docker', image: 'x', docker: '/bin/false' };
    const rr = await import('./server/lib/restricted-repo.ts'), sbx = await import('./server/lib/sandbox.ts');
    const ws = path.join(D, 'workspace'); fs.mkdirSync(path.join(ws, 'mine'), { recursive: true });
    const s = (cwd, extra = {}) => ({ id: 'sess_r', profile: { name: 'p', parent: null, ...extra }, cwd, metadata: {} });
    const spec = sbx.launchSpec(s(clean), { bin: 'claude', args: [], cwd: clean, env: { PATH: '/usr/bin:/bin' } }, 'claude');
    emit({ repo: rr.needsOwnRepo(s(clean)), root: !!rr.ownFolderReason(s(ws)), own: rr.ownFolderReason(s(path.join(ws, 'mine'))),
      child: rr.ownFolderReason(s(path.join(ws, 'mine'), { parent: 'sess_p' })), error: spec.error || '', mounts: spec.mounts.length });
  `);
  expect(o).toMatchObject({ repo: true, root: true, own: null, mounts: 0 });
  expect(o.child).toMatch(/parent/); // whose folder it is cannot be known yet: not started in it
  expect(o.error).toMatch(/not started yet/);
});

test('a booted host with the sandbox OFF: the Changes tab of a session on a written tree is refused', async () => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const fs = await import('node:fs'); const path = await import('node:path');
  const ROOT = path.resolve(import.meta.dir, '..'), dir = tmpDir('unw-boot-'), home = tmpDir('unw-boot-home-'), marker = path.join(dir, 'marker');
  const r = runInChild(PRE + `taint.record([repo], 'sess_r', 'test'); emit({ repo, clean });`, { ARIGAMI_DIR: dir, HOME: home });
  if (!r.ok) throw new Error(r.error);
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const stub = path.join(dir, 'stub.js');
  fs.writeFileSync(stub, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const base = `http://127.0.0.1:${port}`;
  const host = spawn('bun', ['server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: stub, ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa') } });
  try {
    for (let i = 0; i < 300 && !(await fetch(base + '/__health').catch(() => null))?.ok; i++) await Bun.sleep(100);
    expect((await fetch(base + '/__health').catch(() => null))?.ok).toBe(true);
    const changes = async (cwd: string) => {
      const c = await (await fetch(base + '/__api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', cwd }) })).json() as any;
      const id = c.id || ((await (await fetch(base + '/__api/sessions')).json()) as any[]).find((s) => s.cwd === cwd)?.id;
      return (await (await fetch(`${base}/__api/sessions/${id}/changes?mode=uncommitted`)).json() as any).files;
    };
    expect((await changes(r.out[0].clean)).map((f: any) => f.path)).toEqual(['f']);
    expect(await changes(r.out[0].repo)).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
    // …and the owner is told why, in the list and in the diff: not "not a git repository", not an empty diff
    const list = (await (await fetch(base + '/__api/sessions')).json()) as any[], of = (cwd: string) => list.find((s) => s.cwd === cwd).id;
    const ask = async (cwd: string, q: string) => (await (await fetch(`${base}/__api/sessions/${of(cwd)}/${q}`)).json()) as any;
    for (const mode of ['uncommitted', 'work', 'pr']) {
      const c = await ask(r.out[0].repo, `changes?mode=${mode}`), d = await ask(r.out[0].repo, `changes/diff?path=f&mode=${mode}`);
      for (const x of [c, d]) { expect([mode, x.error]).toEqual([mode, expect.stringMatching(/refused: .*written by a restricted session.*no sandbox/)]); }
      expect([mode, c.emptyReason, d.diff]).toEqual([mode, undefined, undefined]);
    }
    expect((await ask(r.out[0].repo, 'changes/refs')).error).toMatch(/written by a restricted session/);
    // the merge status and a merge: the same reason, not "no-repo" or "branch-missing"; with no branch, and in an untouched repo, as before
    const post = async (id: string, q: string, m: string, body: object) => { const x = await fetch(`${base}/__api/sessions/${id}${q}`, { method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: x.status, ...((await x.json()) as any) }; };
    expect((await ask(r.out[0].repo, 'merge/status')).reason).toBe('no-branch');
    for (const k of ['repo', 'clean']) await post(of(r.out[0][k]), '', 'PATCH', { metadata: { branch: 'work', base: 'main' } });
    const refusal = expect.stringMatching(/^refused: .*written by a restricted session.*no sandbox/);
    expect(await ask(r.out[0].repo, 'merge/status')).toMatchObject({ canMerge: false, reason: refusal, offer: { show: false } });
    expect(await post(of(r.out[0].repo), '/merge', 'POST', {})).toMatchObject({ status: 409, error: refusal });
    expect((await ask(r.out[0].clean, 'merge/status')).reason).toBe('branch-missing');
    // an untouched repo, and a folder that is no repo: as before
    const ok = await ask(r.out[0].clean, 'changes?mode=uncommitted'), okd = await ask(r.out[0].clean, 'changes/diff?path=f&mode=uncommitted');
    expect([ok.error, ok.files.length, okd.error, /^\+xy$/m.test(okd.diff)]).toEqual([undefined, 1, undefined, true]);
    const none = path.join(dir, 'plain'); fs.mkdirSync(none); await changes(none);
    const n = (await ((await fetch(`${base}/__api/sessions/${((await (await fetch(base + '/__api/sessions')).json()) as any[]).find((s) => s.cwd === none).id}/changes?mode=uncommitted`)).json())) as any;
    expect([n.error, n.emptyReason]).toEqual(['not a git repository', 'no-repo']);
  } finally {
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]);
  }
}, 60_000);

test('a sandbox that cannot run it (docker missing, the agent unreachable, a timeout half-way) is said too — never "clean", never "not a repository"', () => {
  const o = run(`
    const git = await import('./server/git.ts'), merge = await import('./server/merge.ts'), sbx = await import('./server/lib/sandbox.ts'), wt = await import('./server/lib/written-tree.ts');
    taint.record([repo], 'sess_r', 'test'); sbx.setSandboxRunDeps(() => [], (p) => p);
    const s = { id: 'sess_f', cwd: repo, metadata: {} }, ask = async () => { const c = await git.changesFor(s, 'uncommitted'), d = await git.changeDiff(s, 'f', 'uncommitted'); return [c.error || '', c.emptyReason || '', d.error || '', d.diff ?? null]; };
    const route = (c, a, x) => sbx.routeRun(c, a, x); git.setSandboxRun(route); merge.setSandboxRun(route); cfg.reposDir = path.join(D, 'area');
    cfg.sandbox = { mode: 'docker', image: 'x', docker: '/nonexistent/docker' }; const docker = await ask(), m = await merge.mergeBranch({ repoRoot: repo, branch: 'b', base: 'main', message: 'm' });
    cfg.sandbox = { mode: 'sidecar', agent: '127.0.0.1:1', workRoots: [D] }; const agent = await ask();
    // the repo check passes, a later call cannot run
    git.setSandboxRun(async (c, a) => a.includes('status') || a.includes('diff') ? { code: 124, out: '', err: 'x', unavailable: 'sandbox exec: timed out' } : { code: 0, out: 'true\\n', err: '' }); const half = await ask();
    emit({ docker, agent, half, merge: m.error });
  `);
  for (const k of ['docker', 'agent', 'half']) { expect([k, o[k][1], o[k][3]]).toEqual([k, '', null]); for (const e of [o[k][0], o[k][2]]) { expect([k, e]).not.toEqual([k, '']); expect(e).not.toMatch(/not a git repository/); } }
  expect(o.agent[0]).toMatch(/agent unreachable/);
  expect(o.half[0]).toMatch(/timed out/);
  expect(o.merge).not.toMatch(/not a git repository/);
}, 30_000);

test('the merge status when a call cannot be run half-way: the reason, never "branch missing" or "clean"', () => {
  const o = run(`
    const merge = await import('./server/merge.ts'), g0 = { code: 0, err: '' }, out = {};
    const answers = { 'is-inside': 'true\\n', 'abbrev-ref': 'main\\n', status: '', 'rev-list': '1\\n', 'refs/heads/b': 'sha\\n' };
    for (const down of [...Object.keys(answers), 'none']) {
      merge.setSandboxRun(async (c, a) => { const k = Object.keys(answers).find((x) => a.join(' ').includes(x)); return k === down ? { code: 124, out: '', err: 'x', unavailable: 'sandbox exec: timed out' } : { ...g0, out: answers[k] ?? '' }; });
      const st = await merge.baseStatus(repo, 'main', 'b'), m = down === 'none' ? {} : await merge.mergeBranch({ repoRoot: repo, branch: 'b', base: 'main', message: 'm' });
      out[down] = [st.unavailable ?? null, m.ok ?? null, m.error ?? null];
    }
    emit(out);
  `);
  for (const [k, v] of Object.entries(o)) expect([k, v]).toEqual([k, k === 'none' ? [null, null, null] : ['sandbox exec: timed out', false, 'sandbox exec: timed out']]);
});

for (const [what, env] of [['warm', {}], ['throwaway', { ARIGAMI_SANDBOX_EXEC_WARM: '0' }]] as [string, Record<string, string>][]) test(`I03OFF, ${what}: docker stopped under a RUNNING host — changes, the diff and the merge status say so; a clean repo is unchanged; docker back, they answer`, async () => {
  const { spawn } = await import('node:child_process'); const net = await import('node:net'); const fs = await import('node:fs'); const path = await import('node:path');
  const ROOT = path.resolve(import.meta.dir, '..'), dir = tmpDir('unw-gone-'), home = tmpDir('unw-gone-home-'), stub = path.join(dir, 'docker'), down = path.join(dir, 'down');
  const r = runInChild(PRE + `taint.record([repo], 'sess_r', 'test'); const st = await import('./server/state.ts'); const mk2 = (cwd) => st.createSession({ title: 't', cwd, metadata: { branch: 'work', base: 'main' } }).id; emit({ w: mk2(repo), c: mk2(clean) }); st.flushState();`, { ARIGAMI_DIR: dir, HOME: home });
  if (!r.ok) throw new Error(r.error);
  // a stub docker that runs a call right here (the planted monitor off: nothing of it may run); stopped: every call ends as the CLI's does
  fs.writeFileSync(stub, `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),v=(k)=>a[a.indexOf(k)+1],go=(bin,args)=>{const x=require('child_process').spawnSync(bin,bin==='git'?['-c','core.fsmonitor=',...args]:args,{cwd:v('--workdir'),stdio:'inherit'});process.exit(x.status??1);};
if(fs.existsSync(${JSON.stringify(down)})){process.stderr.write(fs.readFileSync(${JSON.stringify(down)},'utf8')+'\\n');process.exit(1);}
const c=a.indexOf('--cidfile');if(c>0)fs.writeFileSync(a[c+1],'cid');
if(a[0]==='exec'){const i=a.indexOf('--workdir')+3;go(a[i],a.slice(i+1));}
else if(a[0]==='run'&&a.includes('arigami.sandbox.role=exec'))go(v('--entrypoint'),a.slice(a.indexOf('img')+1));
else if(a.join(' ').includes('Gateway'))console.log('127.0.0.1');else if(a[1]==='inspect'&&a[0]!=='image')process.exit(1);else console.log(a[0]==='ps'?'':'true');
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ sandbox: { mode: 'docker', image: 'img', docker: stub, hostListen: '127.0.0.1:0' }, reposDir: path.join(dir, 'area') }));
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
  const base = `http://127.0.0.1:${port}`, engine = path.join(dir, 'e.js'); fs.writeFileSync(engine, `#!${process.execPath}\nsetInterval(()=>{},1e6);\n`, { mode: 0o755 });
  const host = spawn('bun', ['--no-env-file', 'server/index.ts'], { cwd: ROOT, stdio: 'ignore', env: { PATH: process.env.PATH!, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off', ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_CLAUDE_BIN: engine, ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ...env } });
  try {
    for (let i = 0; i < 300 && !(await fetch(base + '/__health').catch(() => null))?.ok; i++) await Bun.sleep(100);
    for (let i = 0; i < 100 && !((await (await fetch(base + '/__api/sandbox')).json()) as any).ready; i++) await Bun.sleep(100);
    const ask = async (id: string, q: string) => (await (await fetch(`${base}/__api/sessions/${id}/${q}`)).json()) as any;
    const up = async () => { const c = await ask(r.out[0].w, 'changes?mode=uncommitted'), d = await ask(r.out[0].w, 'changes/diff?path=f&mode=uncommitted'); return [c.error, c.files?.map((f: any) => f.path), d.error, /^\+xy$/m.test(d.diff || ''), (await ask(r.out[0].w, 'merge/status')).reason]; };
    const fine = [undefined, ['f'], undefined, true, 'branch-missing'];
    expect(await up()).toEqual(fine);
    for (const text of ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'failed to connect to the docker API at unix:///var/run/docker.sock', 'some other words of a docker CLI']) {
      fs.writeFileSync(down, text);
      for (const mode of ['', '?mode=uncommitted', '?mode=work']) {
        const c = await ask(r.out[0].w, `changes${mode}`), d = await ask(r.out[0].w, `changes/diff${mode || '?'}${mode ? '&' : ''}path=f`);
        expect([text, mode, c.error, c.emptyReason, d.error, d.diff]).toEqual([text, mode, text, undefined, text, undefined]);
      }
      expect([text, (await ask(r.out[0].w, 'merge/status')).reason, (await ask(r.out[0].c, 'changes?mode=uncommitted')).files?.map((f: any) => f.path)]).toEqual([text, text, ['f']]);
      fs.rmSync(down);
      expect([text, await up()]).toEqual([text, fine]);
    }
    expect(fs.existsSync(path.join(dir, 'marker'))).toBe(false);
  } finally {
    const gone = new Promise((res) => host.once('exit', res));
    host.kill('SIGTERM');
    await Promise.race([gone, Bun.sleep(8000).then(() => host.kill('SIGKILL'))]);
  }
}, 60_000);
