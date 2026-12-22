// A delete stops what still runs for a restricted session — its container, its warm exec container, a
// run in flight — and waits for it, before it removes the folder that session could rearrange meanwhile.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const run = (body: string) => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process'), D = process.env.ARIGAMI_DIR;
    const log = path.join(D, 'calls'), stub = path.join(D, 'docker'), stuck = path.join(D, 'stuck'), up = path.join(D, 'up');
    // a stub docker: one engine container per session until it is removed (not while \`stuck\`); says, at each call, whether the folder is there
    fs.writeFileSync(stub, '#!' + process.execPath + '\\n' + \`const fs=require('fs'),a=process.argv.slice(2),j=a.join(' '),up=\${JSON.stringify(up)},W=fs.existsSync(up+'.watch')?fs.readFileSync(up+'.watch','utf8'):'';
      if(fs.existsSync(up+'.broken'))process.exit(1);
      const c=a.indexOf('--cidfile');if(c>0)fs.writeFileSync(a[c+1],'x');
      if(a[0]==='ps'&&j.includes('arigami.session=')){if(fs.existsSync(up))console.log('engine1');}
      if(a[0]==='rm'){fs.appendFileSync(\${JSON.stringify(log)},JSON.stringify({rm:a.slice(2),there:!!W&&fs.existsSync(W)})+'\\\\n');if(a.includes('engine1')&&!fs.existsSync(\${JSON.stringify(stuck)}))fs.rmSync(up,{force:true});}
      if(a[0]==='run'&&!a.includes('-d')&&j.includes('SLOW'))setTimeout(()=>{},3500);\`, { mode: 0o755 });
    const { cfg } = await import('./server/lib/config.ts'); cfg.sandbox = { mode: 'docker', image: 'x', docker: stub }; cfg.reposDir = path.join(D, 'repos');
    const state = await import('./server/state.ts'), reap = await import('./server/reap.ts'), rr = await import('./server/lib/restricted-repo.ts'), sbx = await import('./server/lib/sandbox.ts'), taint = await import('./server/lib/taint.ts');
    rr.wire({ getSession: (id) => state.getSession(id), patchSession: (id, p) => state.patchSession(id, p, { host: true }), setCwd() {}, routeRun: (c, a, o) => sbx.routeRun(c, a, o), sidecar: false, workRoots: [], untildify: (p) => p });
    sbx.setSandboxRunDeps(() => state.listSessions(), (p) => p);
    const owned = () => { const s = state.createSession({ title: 't', cwd: D }); s.profile = { name: 'p', layers: [], parent: null }; const own = path.join(cfg.reposDir, '.arigami-restricted', s.id, 'work'); fs.mkdirSync(own, { recursive: true }); taint.record([own], s.id, 'own folder'); s.cwd = own; state.patchSession(s.id, { metadata: { ownFolder: { path: own, origin: D, reason: 'x', createdAt: '' } } }, { host: true }); fs.writeFileSync(up, ''); fs.writeFileSync(up + '.watch', own); return s; };
    const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)) : [];
  ` + body, { ARIGAMI_DIR: tmpDir('ord-'), ARIGAMI_PORT: '3531', HOME: tmpDir('ord-h-') }, { timeout: 60_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('its container, its warm one and a run in flight are gone before its folder is', () => {
  const o = run(`
    const s = owned(); await sbx.routeRun(s.cwd, ['git', 'status']); // its warm container
    const p = sbx.routeRun(s.cwd, ['sh', 'SLOW'], { needsNet: true, timeoutMs: 30000 }); await Bun.sleep(1500);
    const r = await reap.reapSession(s, { worktree: true }), c = calls(), all = c.flatMap((x) => x.rm);
    const first = new Map(); for (const x of c) for (const n of x.rm) if (!first.has(n)) first.set(n, x.there);
    emit({ removed: r.ownRepo.removed, gone: !fs.existsSync(s.cwd), order: [...first.values()].every(Boolean), engine: all.includes('engine1'), exec: [...first.keys()].filter((n) => n.startsWith(sbx.prefix() + '-exec-' + s.id + '-')).length }); await p;
  `);
  expect(o).toEqual({ removed: true, gone: true, order: true, engine: true, exec: 2 });
});

test('a container that will not stop: the folder stays, with the reason; an archive that keeps files, and a Full session, remove nothing', () => {
  const o = run(`
    const s = owned(); fs.writeFileSync(stuck, ''); const r = await reap.reapSession(s, { worktree: true }), kept = fs.existsSync(s.cwd);
    fs.rmSync(stuck); const again = await reap.reapSession(s, { worktree: true });
    const t = owned(); fs.rmSync(log, { force: true }); await reap.reapSession(t, { processes: true }); const archived = [fs.existsSync(t.cwd), calls().flatMap((x) => x.rm)];
    const f = state.createSession({ title: 'f', cwd: D }); fs.rmSync(log, { force: true }); await reap.reapSession(f, { processes: true, ephemera: true });
    emit({ r: r.ownRepo, kept, again: again.ownRepo.removed, archived, full: calls().length });
  `);
  expect(o).toEqual({ r: { removed: false, reason: 'kept: its container could not be stopped' }, kept: true, again: true, archived: [true, ['engine1']], full: 0 });
});

test('a docker that does not answer: the folder stays, with the reason; once it does, the delete removes it', () => {
  const o = run(`
    const s = owned(); fs.writeFileSync(up + '.broken', ''); const r = await reap.reapSession(s, { worktree: true }), kept = fs.existsSync(s.cwd);
    fs.rmSync(up + '.broken'); const again = await reap.reapSession(s, { worktree: true });
    const t = owned(); cfg.sandbox = { mode: 'off' }; const off = await reap.reapSession(t, { worktree: true });
    emit({ r: r.ownRepo, kept, again: [again.ownRepo.removed, fs.existsSync(s.cwd)], off: off.ownRepo.removed });
  `);
  expect(o).toEqual({ r: { removed: false, reason: 'kept: its container could not be stopped' }, kept: true, again: [true, false], off: true });
});
