// A controller's plan file is read by the host and returned over the API — to a restricted parent
// too. A restricted session's plan is read only from a folder it was given, never through a link, a hard link or a fifo,
// never past the size cap; a Full session's plan may be a link, as before, but cannot hang the host either.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const orch = await import('./server/orchestration.ts'), taint = await import('./server/lib/taint.ts');
  const dir = path.join(D, 'area', 'job'), out = path.join(D, 'outside'); for (const d of [dir, out]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(out, 'host.json'), JSON.stringify({ MARK: 'host-only' }));
  const id = 'sess_r', own = path.join(dir, 'ORCHESTRATION.' + id + '.json'), shared = path.join(dir, 'ORCHESTRATION.json');
  taint.record([dir], 'sess_before', 'test'); taint.record([dir], id, 'test'); // not the first session given this folder
  const plan = (d = dir, s = { id, profile: { name: 'p' } }) => { const r = orch.resolvePlan(d, s); return r.plan ? JSON.stringify(r.plan) : null; };
  const clear = () => { for (const f of [own, shared]) fs.rmSync(f, { force: true }); };
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('orch-'), ARIGAMI_PORT: '3509', HOME: tmpDir('orch-home-') }, { timeout: 15_000 });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('a restricted session: its own plain file is read; a link, a hard link, an oversized file and another folder are not', () => {
  const o = run(`
    const res = {};
    fs.writeFileSync(own, '{"nodes":[]}'); res.plain = plan(); clear();
    for (const f of [own, shared]) { const k = f === own ? 'own' : 'shared';
      fs.symlinkSync(path.join(out, 'host.json'), f); res[k + 'Link'] = plan(); clear();
      fs.linkSync(path.join(out, 'host.json'), f); res[k + 'Hard'] = plan(); clear();
      fs.writeFileSync(f, JSON.stringify({ x: 'y'.repeat(300 * 1024) })); res[k + 'Big'] = plan(); clear(); }
    // the folder itself is swapped for a link to one it was not given
    fs.rmSync(dir, { recursive: true }); fs.writeFileSync(path.join(out, 'ORCHESTRATION.json'), '{"MARK":"host-only"}'); fs.symlinkSync(out, dir);
    res.dirLink = plan(); emit(res);
  `);
  expect(o).toEqual({ plain: '{"nodes":[]}', ownLink: null, ownHard: null, ownBig: null, sharedLink: null, sharedHard: null, sharedBig: null, dirLink: null });
});

test('a fifo at either name does not hang the host, for a restricted or a Full session', () => {
  const o = run(`
    const t0 = Date.now(), res = [];
    for (const f of [own, shared]) { execFileSync('mkfifo', [f]); res.push(plan(), plan(dir, { id })); clear(); }
    emit({ res, fast: Date.now() - t0 < 2000 });
  `);
  expect(o).toEqual({ res: [null, null, null, null], fast: true });
});

test('a Full session is unchanged: a plain plan, and one that is a link', () => {
  const o = run(`
    fs.writeFileSync(own, '{"a":1}'); const plain = plan(dir, { id }); clear();
    fs.symlinkSync(path.join(out, 'host.json'), own); emit({ plain, link: plan(dir, { id }) });
  `);
  expect(o).toEqual({ plain: '{"a":1}', link: '{"MARK":"host-only"}' });
});
