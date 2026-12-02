// `rev-parse <ref>^{commit}` is not exec-free — in a repo whose config marks a promisor remote, an
// absent object makes git start the program that config names. So the host resolves no ref with git in a tree a
// restricted session wrote: what was reviewed, the merge status and ticket provisioning read it as data or are routed.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR, marker = path.join(D, 'marker');
  const taint = await import('./server/lib/taint.ts');
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); g(p, 'branch', 'side'); return p; };
  const repo = mk(path.join(D, 'area', 'repo')), tip = g(repo, 'rev-parse', 'side');
  // a lazy fetch would start this: it only leaves a marker
  const arm = () => {
    fs.writeFileSync(path.join(repo, '.git', 'up'), '#!/bin/sh\\necho ran >> ' + marker + '\\nexit 1\\n', { mode: 0o755 });
    g(repo, 'config', 'core.repositoryformatversion', '1'); g(repo, 'config', 'extensions.partialClone', 'origin');
    g(repo, 'config', 'remote.origin.promisor', 'true'); g(repo, 'config', 'remote.origin.url', repo); g(repo, 'config', 'remote.origin.uploadpack', path.join(repo, '.git', 'up'));
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'absent'), 'a'.repeat(40) + '\\n');
  };
  const ran = () => fs.existsSync(marker);
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('revw-'), ARIGAMI_PORT: '3507', HOME: tmpDir('revw-home-'), ARIGAMI_TELEMETRY: '0' });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('what was reviewed, in a written tree: read from the ref files, no program started; loose, packed and absent', () => {
  const o = run(`
    arm(); taint.record([repo], 'sess_r', 'test');
    const api = await import('./server/api.ts');
    const sha = async (branch) => (await api.approvalContext({ id: 'sess_f', cwd: repo, metadata: { branch } })).sha;
    const out = { side: await sha('side') === tip, absent: await sha('absent'), none: await sha('nope'), odd: await sha('../../HEAD') };
    fs.rmSync(path.join(repo, '.git', 'refs', 'heads', 'side')); fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), '# pack-refs with: peeled fully-peeled sorted \\n' + tip + ' refs/heads/side\\n');
    emit({ ...out, packed: await sha('side') === tip, ran: ran() });
  `);
  expect(o).toEqual({ side: true, absent: 'a'.repeat(40), none: null, odd: null, packed: true, ran: false });
});

test('the merge status of a session on a written tree starts no program on the host', () => {
  const o = run(`
    arm(); taint.record([repo], 'sess_r', 'test');
    // the git/merge helpers as a booted host wires them (unwired is G6, test/git-unwired.test.ts)
    const no = async () => ({ code: 1, out: '', err: 'refused' });
    (await import('./server/git.ts')).setSandboxRun(no); (await import('./server/merge.ts')).setSandboxRun(no);
    const api = await import('./server/api.ts');
    await api.mergeStatus({ id: 'sess_f', cwd: repo, metadata: { branch: 'absent' } }).catch(() => {});
    emit({ ran: ran() });
  `);
  expect(o).toEqual({ ran: false });
});

test('an ordinary repo: the reviewed commit is git\'s own answer, as before (R01)', () => {
  const o = run(`
    const api = await import('./server/api.ts');
    const s = (branch) => api.approvalContext({ id: 'sess_f', cwd: repo, metadata: { branch } });
    emit({ side: (await s('side')).sha === tip, none: (await s('nope')).sha });
  `);
  expect(o).toEqual({ side: true, none: null });
});

test('ticket provisioning in a written repo is refused when nothing routes it', () => {
  const o = run(`
    arm(); taint.record([repo], 'sess_r', 'test');
    const tp = await import('./server/ticket-provision.ts');
    const r = await tp.run(repo, ['rev-parse', '--verify', 'absent^{commit}']);
    emit({ refused: r.code !== 0 && /refused/.test(r.out), ran: ran() });
  `);
  expect(o).toEqual({ refused: true, ran: false });
});
