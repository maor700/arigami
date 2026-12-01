// Git asks every nested repo a repo tracks for its status, with that nested repo's own config. So in
// a Full session's repo that tracks a folder a restricted session wrote, the host's status, diff and commit leave nested
// repos alone — whatever the repo or its .gitmodules says about them. Any other repo is asked exactly as before.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, marker = path.join(D, 'marker');
  const git = await import('./server/git.ts'), merge = await import('./server/merge.ts'), wt = await import('./server/lib/worktree-reap.ts'), taint = await import('./server/lib/taint.ts');
  const g = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); return p; };
  const sup = mk(path.join(D, 'area', 'sup')), kid = mk(path.join(sup, 'kid')); g(sup, 'add', 'kid'); g(sup, 'commit', '-qm', 'kid');
  fs.writeFileSync(path.join(kid, 'f'), 'changed'); fs.writeFileSync(path.join(sup, 'f'), 'changed');
  const arm = () => { fs.writeFileSync(path.join(kid, '.git', 'mon'), '#!/bin/sh\\necho ran >> ' + marker + '\\nprintf "/\\\\000"\\n', { mode: 0o755 }); g(kid, 'config', 'core.fsmonitor', path.join(kid, '.git', 'mon')); };
  const ran = () => fs.existsSync(marker);
  const changes = async (d = sup) => (await git.changesFor({ id: 's', cwd: d, metadata: {} }, 'uncommitted')).files.map((f) => f.path).sort();
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('wsub-'), ARIGAMI_PORT: '3524', HOME: tmpDir('wsub-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('Changes and the merge check of a repo that tracks a written one: nothing of it starts; its own changes are seen', () => {
  const o = run(`
    taint.record([kid], 'sess_r', 't'); arm(); g(sup, 'config', 'submodule.kid.path', 'kid'); fs.writeFileSync(path.join(sup, '.gitmodules'), '[submodule "kid"]\\n\\tpath = kid\\n\\turl = ./kid\\n\\tignore = none\\n'); g(sup, 'config', 'submodule.kid.ignore', 'none'); g(sup, 'config', 'diff.ignoreSubmodules', 'none');
    const c = await changes(); const st = await merge.baseStatus(sup, 'main', 'main'); const before = ran();
    emit({ c, dirty: st.dirtyFiles, ran: before });
  `);
  expect(o.ran).toBe(false);
  expect(o.c).toContain('f');
  expect(o.dirty).toContain('f');
});

test('a squash merge there commits without asking it; the same when the written folder was MOVED into the repo', () => {
  const o = run(`
    const out = path.join(D, 'area', 'out'); fs.renameSync(kid, out); taint.record([out], 'sess_r', 't'); fs.renameSync(out, kid); arm();
    g(sup, '-c', 'core.fsmonitor=', 'checkout', '-q', 'f'); fs.rmSync(marker, { force: true });
    execFileSync('git', ['-C', sup, 'checkout', '-q', '-b', 'side'], { stdio: 'ignore' }); fs.writeFileSync(path.join(sup, 'n'), '1'); g(sup, 'add', 'n'); g(sup, '-c', 'diff.ignoreSubmodules=all', 'commit', '-qm', 'n'); g(sup, 'checkout', '-q', 'main'); fs.rmSync(marker, { force: true });
    const r = await merge.mergeBranch({ repoRoot: sup, branch: 'side', base: 'main', strategy: 'squash', message: 'm' });
    emit({ ok: r.ok, err: r.error || '', ran: ran(), there: fs.existsSync(path.join(sup, 'n')) });
  `);
  expect(o).toEqual({ ok: true, err: '', ran: false, there: true });
});

test('a repo whose nested repo nobody wrote is asked as before: the nested change shows', () => {
  const o = run(`const other = path.join(D, 'area', 'o'); fs.mkdirSync(other); taint.record([other], 'sess_r', 't'); emit(await changes());`);
  expect(o).toEqual(['f', 'kid']);
});

test('N3, two levels: the repo tracks a clean one that tracks a written one (registered, or only there; moved in) — nothing of it starts', () => {
  for (const how of ['recorded', 'untracked', 'moved', 'three']) {
    const o = run(`
      const how = ${JSON.stringify(how)}, mid = how === 'three' ? mk(path.join(kid, 'mid')) : kid, deep = mk(path.join(mid, 'deep'));
      if (how === 'three') { g(kid, 'add', 'mid'); g(kid, 'commit', '-qm', 'mid'); }
      if (how !== 'untracked') { g(mid, 'add', 'deep'); g(mid, 'commit', '-qm', 'deep'); if (how === 'three') { g(kid, 'add', 'mid'); g(kid, 'commit', '-qm', 'mid2'); } }
      g(sup, 'add', 'kid'); if (how !== 'untracked') g(sup, 'commit', '-qm', 'kid2'); fs.writeFileSync(path.join(deep, 'f'), 'changed');
      fs.writeFileSync(path.join(deep, '.git', 'mon'), '#!/bin/sh\\necho ran >> ' + marker + '\\nprintf "/\\\\000"\\n', { mode: 0o755 }); g(deep, 'config', 'core.fsmonitor', path.join(deep, '.git', 'mon'));
      if (how === 'moved') { const out = path.join(D, 'area', 'out'); fs.renameSync(deep, out); taint.record([out], 'sess_r', 't'); fs.renameSync(out, deep); } else taint.record([deep], 'sess_r', 't');
      const control = (() => { execFileSync('git', ['-C', sup, 'status', '--porcelain'], { stdio: 'ignore' }); const r = ran(); fs.rmSync(marker, { force: true }); return r; })();
      const c = await changes(), st = await merge.baseStatus(sup, 'main', 'main'); emit({ control, ran: ran(), own: c.includes('f') && st.dirtyFiles.includes('f') });
    `);
    expect([how, o.ran, o.own]).toEqual([how, false, true]);
    if (how !== 'untracked') expect([how, o.control]).toEqual([how, true]); // plain git does start it
  }
});

test('N3: nested repos nobody wrote, two levels, with a written folder elsewhere and one that is gone: asked as before', () => {
  const o = run(`const deep = mk(path.join(kid, 'deep')); g(kid, 'add', 'deep'); g(kid, 'commit', '-qm', 'd'); g(sup, 'add', 'kid'); g(sup, 'commit', '-qm', 'k');
    const other = path.join(D, 'area', 'o'), gone = path.join(kid, 'gone'); fs.mkdirSync(other); fs.mkdirSync(gone); taint.record([other, gone], 'sess_r', 't'); fs.rmdirSync(gone);
    fs.writeFileSync(path.join(deep, 'f'), 'changed'); emit(await changes());`);
  expect(o).toEqual(['f', 'kid']);
});

test('a nested repo whose directory is missing, a dangling link or a link to itself, and an unrelated recorded folder: the repo is asked as before', () => {
  for (const how of ['missing', 'dangling', 'loop', 'file']) {
    // git itself answers differently by version: with a link there `status` fails ("expected submodule path … not to be a symbolic
    // link", 2.39.5 and 2.54 on, not 2.43.0). What holds on each: the same call, and the answer plain git gives there
    const o = run(`const how = ${JSON.stringify(how)}, other = path.join(D, 'area', 'o'); fs.mkdirSync(other); taint.record([other], 'sess_r', 't'); fs.rmSync(kid, { recursive: true });
      if (how === 'dangling') fs.symlinkSync('nowhere', kid); if (how === 'loop') fs.symlinkSync('kid', kid); if (how === 'file') fs.writeFileSync(kid, 'x');
      const { hostArgs } = await import('./server/lib/written-tree.ts'), p = require('node:child_process').spawnSync('git', ['-C', sup, 'status', '--porcelain'], { encoding: 'utf8' }), says = p.status === 0 && /^ M f$/m.test(p.stdout);
      emit({ says, refused: p.status !== 0 && /not to be a symbolic link/.test(p.stderr), args: await hostArgs(sup, ['status', '--porcelain']), c: (await changes()).includes('f'), dirty: (await merge.baseStatus(sup, 'main', 'main')).dirtyFiles.includes('f') });`);
    expect([how, o.args, o.c, o.dirty]).toEqual([how, ['status', '--porcelain'], o.says, o.says]);
    expect([how, o.says || (['dangling', 'loop'].includes(how) && o.refused)]).toEqual([how, true]); // nothing but that refusal keeps plain git from listing it
  }
});
