// A restricted session started in a folder where a Full session runs. Nobody is moved or stopped;
// each of the two chats says it once. Nothing is said to a Full session that does not run, works elsewhere, or was opened
// there anyway, and nothing a session wrote (its title) reaches the other's chat.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

for (const mode of ['docker', 'sidecar']) test(`${mode}: one line in each of the two chats, once`, () => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), D = process.env.ARIGAMI_DIR, mode = ${JSON.stringify(mode)};
    const ws = path.join(process.env.HOME, 'ws'), at = (n) => { const d = path.join(ws, n); fs.mkdirSync(path.join(d, 'sub'), { recursive: true }); return fs.realpathSync(d); };
    const job = at('job'), other = at('other');
    const { cfg } = await import('./server/lib/config.ts');
    cfg.sandbox = mode === 'docker' ? { mode, image: 'x', docker: '/bin/false' } : { mode, agent: '127.0.0.1:1', workRoots: [ws], restrictedSessionsShareFilesAndUser: true };
    const sbx = await import('./server/lib/sandbox.ts'), rr = await import('./server/lib/restricted-repo.ts'), said = [];
    const F = (id, cwd, x = {}) => ({ id, title: 'TITLE-OF-' + id, cwd, metadata: {}, ...x }), R = { id: 'sess_r', title: 'TITLE-OF-r', profile: { name: 'p', layers: [], parent: null }, cwd: job, metadata: {} };
    const all = [F('f_same', job), F('f_sub', path.join(job, 'sub')), F('f_wt', other, { metadata: { worktree: job } }), F('f_idle', job), F('f_other', other), F('f_ok', job, { taintAccepted: { paths: [job] } }), R];
    const wire = (tell) => { sbx.setSandboxRunDeps(() => all, (p) => p, tell); };
    rr.wire({ getSession: (id) => all.find((s) => s.id === id) || null, patchSession() {}, setCwd() {}, routeRun: async () => null, sidecar: mode === 'sidecar', workRoots: [ws], untildify: (p) => p });
    fs.mkdirSync(sbx.egressDir(), { recursive: true }); const start = () => sbx.wrapSpawn(R, { bin: process.execPath, args: [], cwd: job, env: { PATH: '/usr/bin:/bin' } }, 'claude');
    wire({ running: (id) => id !== 'f_idle', say: (id, text) => said.push([id, text]) });
    start(); const first = said.length; start();
    emit({ why: mode === 'docker' ? sbx.launchSpec(R, { bin: process.execPath, args: [], cwd: job, env: {} }, 'claude').error : '', first, said, refused: !!sbx.launchRefusal(all[0], { id: 'claude', sandbox: true }), cwd: all.map((s) => s.cwd === other ? 'other' : 'job') });
  `, { ARIGAMI_DIR: tmpDir('told-'), ARIGAMI_PORT: '3527', HOME: tmpDir('told-h-') });
  if (!r.ok) throw new Error(r.error);
  const o = r.out[0], to = (id: string) => o.said.filter((x: string[]) => x[0] === id).map((x: string[]) => x[1]);
  if (o.why) throw new Error(o.why);
  expect([o.refused, o.first]).toEqual([true, o.said.length]); // the second start says nothing again
  for (const id of ['f_same', 'f_sub', 'f_wt']) expect([id, to(id)]).toEqual([id, [expect.stringMatching(/restricted session \(sess_r\) now writes .*keeps running.*not start here again/)]]);
  for (const id of ['f_idle', 'f_other', 'f_ok']) expect([id, to(id)]).toEqual([id, []]);
  expect(to('sess_r')).toEqual([expect.stringMatching(/Full session is running in .*not start there again/)]);
  expect(JSON.stringify(o.said)).not.toMatch(/TITLE-OF/);
  expect(o.cwd).toEqual(['job', 'job', 'other', 'job', 'other', 'job', 'job']); // nobody moved
});
