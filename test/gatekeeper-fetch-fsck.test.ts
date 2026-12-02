// The gatekeeper's side: what it fetches from a session's repo before a push is checked as objects (a plain fetch, so
// fetch.fsckObjects applies — unlike a bundle). A malformed object is refused with git's reason and nothing lands in the
// gatekeeper's mirror, which keeps its refs; old harmless quirks still push.
import { test, expect } from 'bun:test';
import { runInChild } from './_child.js';
import { tmpDir } from './_tmp.js';

const run = (body: string) => {
  const r = runInChild(`
    const fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib'), crypto = require('node:crypto'), { execFileSync } = require('node:child_process');
    const D = process.env.GATEKEEPER_DIR, GP = await import('./extensions/gatekeeper/lib/git-push.ts');
    const s = path.join(D, 'session-repo'), mirror = path.join(D, 'git', 'sess_x.git'); execFileSync('git', ['init', '-q', '-b', 'main', s]);
    const put = (type, body) => { const d = Buffer.concat([Buffer.from(type + ' ' + body.length + '\\0'), body]), h = crypto.createHash('sha1').update(d).digest('hex'), f = path.join(s, '.git', 'objects', h.slice(0, 2), h.slice(2)); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, zlib.deflateSync(d)); return h; };
    const entry = (mode, name, sha) => Buffer.concat([Buffer.from(mode + ' ' + name + '\\0'), Buffer.from(sha, 'hex')]);
    const blob = put('blob', Buffer.from('x')), sub = put('tree', entry('100644', 'a', blob));
    const branch = (name, tree, who = 'A <a@b> 1 +0000') => { const c = put('commit', Buffer.from('tree ' + tree + '\\nauthor ' + who + '\\ncommitter ' + who + '\\n\\nm\\n')); fs.writeFileSync(path.join(s, '.git', 'refs', 'heads', name), c + '\\n'); return c; };
    const git = (...a) => execFileSync('git', ['--git-dir', mirror, ...a], { encoding: 'utf8' }).trim(), state = () => git('for-each-ref') + '|' + git('cat-file', '--batch-all-objects', '--batch-check');
    const go = (b) => GP.fetchFromSession(mirror, s, 'refs/heads/' + b, 'out').then((sha) => ({ sha }), (e) => ({ err: e.message }));
    ${body}
  `, { GATEKEEPER_DIR: tmpDir('gkfsck-'), HOME: tmpDir('gkfsck-h-') });
  if (!r.ok) throw new Error(r.error);
  return r.out[0];
};

test('an ordinary commit is fetched, the first time and into a mirror that has its history', () => {
  const o = run(`const a = branch('main', sub), r1 = await go('main'), b = branch('main', put('tree', entry('100644', 'b', blob))), r2 = await go('main'); emit([r1.sha === a, r2.sha === b]);`);
  expect(o).toEqual([true, true]);
});

for (const name of ['.git', '..', 'a/b']) {
  test(`a tree holding ${JSON.stringify(name)}: refused, nothing lands, the mirror keeps its refs and objects`, () => {
    const o = run(`
      branch('main', sub); await go('main'); const before = state(); branch('bad', put('tree', entry('100644', ${JSON.stringify(name)}, blob))); const r = await go('bad');
      emit({ err: r.err || '', same: before === state() });
    `);
    expect(o.same).toBe(true);
    expect(o.err).toMatch(/hasDot|fullPathname/);
  });
}

test('old harmless quirks (a zero-padded mode, odd dates and names) are still fetched', () => {
  const o = run(`branch('z', put('tree', entry('040000', 'd', sub))); branch('t', sub, 'A <a@b>1 +0000000'); branch('e', sub, 'A 1 +0000'); emit([await go('z'), await go('t'), await go('e')].map((r) => r.err || 'ok'));`);
  expect(o).toEqual(['ok', 'ok', 'ok']);
});
