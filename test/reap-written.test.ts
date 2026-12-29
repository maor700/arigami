// The delete dialog, delete, archive + remove and the 10-minute sweep never run git on the host
// in a tree a restricted session wrote. The repo carries a core.fsmonitor that only leaves a marker file; the marker must
// stay absent. Nothing in such a tree decides what the host deletes: no repo it points at, no branch name, no path.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const PRE = `
  const fs = require('node:fs'), path = require('node:path'), { execFileSync } = require('node:child_process');
  const D = process.env.ARIGAMI_DIR;
  const wt = await import('./server/lib/worktree-reap.ts'), taint = await import('./server/lib/taint.ts');
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const mk = (p) => { fs.mkdirSync(p, { recursive: true }); g(p, 'init', '-q', '-b', 'main'); g(p, 'config', 'user.email', 'a@b'); g(p, 'config', 'user.name', 'x'); fs.writeFileSync(path.join(p, 'f'), 'x'); g(p, 'add', '-A'); g(p, 'commit', '-qm', 'i'); return p; };
  const root = path.join(D, 'area'), marker = path.join(D, 'marker');
  const main = mk(path.join(root, 'main')), tree = path.join(root, 'tree');
  g(main, 'worktree', 'add', '-q', '-b', 'side', tree);
  fs.writeFileSync(path.join(main, '.git', 'mon'), '#!/bin/sh\\necho ran >> ' + marker + '\\nprintf "/\\\\000"\\n', { mode: 0o755 });
  const arm = () => g(main, 'config', 'core.fsmonitor', path.join(main, '.git', 'mon'));
  const ran = () => fs.existsSync(marker);
`;
const run = (body: string) => {
  const r = runInChild(PRE + body, { ARIGAMI_DIR: tmpDir('reapw-'), ARIGAMI_PORT: '3506', HOME: tmpDir('reapw-home-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('inspect and reap of a written linked worktree, with nothing to route to: kept with the reason, the marker absent', () => {
  const o = run(`
    taint.record([root], 'sess_r', 'test'); arm();
    const v = await wt.inspect(tree, { github: null }), r = await wt.reap(tree, { github: null });
    emit({ action: v.action, reasons: (v.reasons || []).join(' '), outcome: r.outcome, there: fs.existsSync(tree), ran: ran() });
  `);
  expect(o).toMatchObject({ action: 'keep', outcome: 'kept', there: true, ran: false });
  expect(o.reasons).toMatch(/written by a restricted session/);
});

test('the session-delete preview, its reap and the periodic sweep: the marker absent', () => {
  const o = run(`
    taint.record([root], 'sess_r', 'test'); arm();
    const reap = await import('./server/reap.ts');
    const full = { id: 'sess_full', cwd: tree, metadata: { worktree: tree } };
    const p = await reap.preview(full), r = await reap.reapSession(full, { worktree: true });
    fs.writeFileSync(reap.KEPT_FILE, JSON.stringify([{ dir: tree, sessionId: 'sess_gone', title: 't', reasons: [], at: '' }]));
    const s = await reap.sweep();
    emit({ preview: p.worktree && p.worktree.action, reaped: r.worktree && r.worktree.outcome, swept: s.worktrees, there: fs.existsSync(tree), ran: ran() });
  `);
  expect(o).toEqual({ preview: 'keep', reaped: 'kept', swept: 0, there: true, ran: false });
});

test('a restricted session never owns a linked worktree: the host does not remove one for it', () => {
  const o = run(`
    const reap = await import('./server/reap.ts');
    emit({ restricted: await reap.ownedWorktree({ id: 'sess_r', profile: { name: 'p' }, cwd: tree, metadata: {} }),
      worker: await reap.ownedWorktree({ id: 'sess_w', profile: { name: 'p' }, cwd: tree, metadata: { role: 'worker', cleanup: ['x'], worktree: tree } }),
      full: !!(await reap.ownedWorktree({ id: 'sess_f', cwd: tree, metadata: { worktree: tree } })), opened: await reap.ownedWorktree({ id: 'sess_o', cwd: tree, metadata: {} }) });
  `);
  expect(o).toEqual({ restricted: null, worker: null, full: true, opened: null });
});

test('routed: every git runs through the route; the host itself deletes nothing the tree named', () => {
  const o = run(`
    taint.record([root], 'sess_r', 'test'); arm();
    const calls = [];
    (await import('./server/lib/written-tree.ts')).setRoute(async (cwd, argv) => {
      calls.push(argv.slice(1).join(' '));
      if (argv.includes('symbolic-ref')) return { code: 0, out: 'side\\n', err: '' };
      if (argv.includes('rev-list')) return { code: 0, out: '0\\n', err: '' };
      if (argv.includes('remove')) return { code: 1, out: '', err: 'no' };   // the sandbox could not remove it
      return { code: 0, out: '', err: '' };
    });
    const r = await wt.reap(tree, { github: null });
    emit({ outcome: r.outcome, there: fs.existsSync(tree), status: calls.some((c) => c.startsWith('status')), removed: calls.some((c) => c.startsWith('worktree remove')), ran: ran() });
  `);
  expect(o).toEqual({ outcome: 'failed', there: true, status: true, removed: true, ran: false });
});

test("a written worktree whose pointer names a repo no restricted session wrote: kept, and that repo's branches untouched", () => {
  const o = run(`
    const owner = mk(path.join(D, 'owner')), ot = path.join(D, 'owner-tree'); g(owner, 'worktree', 'add', '-q', '-b', 'keepme', ot);
    taint.record([ot], 'sess_r', 'test');
    (await import('./server/lib/written-tree.ts')).setRoute(async (cwd, argv) => ({ code: 0, out: argv.includes('symbolic-ref') ? 'keepme\\n' : argv.includes('rev-list') ? '0\\n' : '', err: '' }));
    const r = await wt.reap(ot, { github: null });
    emit({ outcome: r.outcome, there: fs.existsSync(ot), branch: g(owner, 'branch', '--list', 'keepme') !== '' });
  `);
  expect(o).toEqual({ outcome: 'kept', there: true, branch: true });
});

test('an ordinary linked worktree no restricted session wrote is removed as before (R01)', () => {
  const o = run(`const r = await wt.reap(tree, { github: null }); emit({ outcome: r.outcome, there: fs.existsSync(tree) });`);
  expect(o).toEqual({ outcome: 'removed', there: false });
});

test('what the host does not remove for a restricted session on a linked worktree is said: in the dialog before, and in the result', () => {
  const o = run(`
    const reap = await import('./server/reap.ts');
    const s = { id: 'sess_r', profile: { name: 'p' }, cwd: tree, metadata: {} };
    const p = await reap.preview(s), r = await reap.reapSession(s, { worktree: true }), sub = await reap.preview({ ...s, cwd: path.join(tree, 'nope') });
    emit({ before: [p.worktree && p.worktree.action, (p.worktree?.reasons || []).join()], after: [r.worktree && r.worktree.outcome, (r.worktree?.reasons || []).join()], there: fs.existsSync(tree),
      swept: fs.existsSync(reap.KEPT_FILE), main: (await reap.preview({ ...s, cwd: main })).worktree, plain: (await reap.preview({ ...s, cwd: D })).worktree });
  `);
  expect(o.before[0]).toBe('keep');
  expect(o.after[0]).toBe('kept');
  for (const why of [o.before[1], o.after[1]]) expect(why).toMatch(/restricted session/);
  expect(o).toMatchObject({ there: true, swept: false, main: null, plain: null }); // not on the sweep's list: it is not ours to remove later either
});

test('the ticket worktree the host made for a restricted session: the delete dialog says it goes, or stays and why', () => {
  const o = run(`
    const reap = await import('./server/reap.ts'), state = await import('./server/state.ts');
    const s = { id: 'sess_r', profile: { name: 'p' }, cwd: root, metadata: { fork: { path: path.join(D, 'fork'), madeFor: tree } } };
    const p = async () => { const v = (await reap.preview(s)).worktree; return v && [v.action, (v.reasons || []).join()]; };
    const clean = await p(); fs.writeFileSync(path.join(tree, 'new'), 'x'); const changed = await p(); fs.rmSync(path.join(tree, 'new'));
    const other = state.createSession({ title: 'o', cwd: tree }); const shared = await p(); state.deleteSession ? state.deleteSession(other.id) : 0;
    taint.record([root], 'sess_w', 't'); arm(); const written = await p();
    emit({ clean, changed, shared, written, ran: ran(), gone: await reap.preview({ ...s, metadata: { fork: { path: 'x', madeFor: path.join(D, 'nope') } } }).then((x) => x.worktree) });
  `);
  expect(o.clean[0]).toBe('remove');
  expect(o.changed[0]).toBe('keep');
  expect(o.changed[1]).toMatch(/uncommitted/);
  expect(o.shared).toBeNull(); // another session's now: not part of this delete
  expect(o.written[0]).toBe('keep');
  expect(o.written[1]).toMatch(/restricted session/);
  expect([o.ran, o.gone]).toEqual([false, null]);
});
