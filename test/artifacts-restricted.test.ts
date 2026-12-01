// A restricted session's publish runs on the HOST, so a link or a swap in its tree must not turn a host file into an
// artifact. copyTree opens every file without following a final symlink and
// non-blocking, then checks it is a regular file with one link whose real path is still inside the session's roots.
// The request-level cases (symlink, symlinked parent, hard link, fifo, another session's folder) were proven
// against a live host; this covers the copy-time races deterministically.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { walkSource, copyTree } from '../server/artifacts.ts';
import { tmpDir } from './_tmp.js';

const site = () => {
  const root = tmpDir('art-r-');
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), 'ok');
  const outside = tmpDir('art-out-');
  fs.mkdirSync(path.join(outside, 'dist'));
  fs.writeFileSync(path.join(outside, 'dist', 'index.html'), 'HOST-SECRET');
  return { root: fs.realpathSync(root), outside: fs.realpathSync(outside) };
};

describe('copyTree under a restricted guard', () => {
  test('a legit file copies', () => {
    const { root } = site();
    const dest = tmpDir('art-d-');
    copyTree(walkSource(path.join(root, 'dist')), dest, 1e6, { roots: [root], singleLink: true });
    expect(fs.readFileSync(path.join(dest, 'index.html'), 'utf8')).toBe('ok');
  });

  test('parent dir swapped for a symlink out of the tree between walk and copy → refused, nothing copied', () => {
    const { root, outside } = site();
    const entries = walkSource(path.join(root, 'dist'));
    fs.renameSync(path.join(root, 'dist'), path.join(root, 'dist.old'));
    fs.symlinkSync(path.join(outside, 'dist'), path.join(root, 'dist')); // the swap
    const dest = tmpDir('art-d-');
    expect(() => copyTree(entries, dest, 1e6, { roots: [root], singleLink: true })).toThrow(/outside the session/);
    expect(fs.existsSync(path.join(dest, 'index.html')) && fs.readFileSync(path.join(dest, 'index.html'), 'utf8')).not.toBe('HOST-SECRET');
  });

  test('file swapped for a fifo between walk and copy → refused at once, no hang', () => {
    const { root } = site();
    const entries = walkSource(path.join(root, 'dist'));
    fs.rmSync(path.join(root, 'dist', 'index.html'));
    expect(spawnSync('mkfifo', [path.join(root, 'dist', 'index.html')]).status).toBe(0);
    const t0 = Date.now();
    expect(() => copyTree(entries, tmpDir('art-d-'), 1e6, { roots: [root], singleLink: true })).toThrow(/not a regular file/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test('a hard-linked file → refused (its other name may be outside the tree)', () => {
    const { root, outside } = site();
    fs.rmSync(path.join(root, 'dist', 'index.html'));
    fs.linkSync(path.join(outside, 'dist', 'index.html'), path.join(root, 'dist', 'index.html'));
    expect(() => copyTree(walkSource(path.join(root, 'dist')), tmpDir('art-d-'), 1e6, { roots: [root], singleLink: true })).toThrow(/hard-linked/);
  });

  test('a file growing past the cap while copying → refused', () => {
    const { root } = site();
    const entries = walkSource(path.join(root, 'dist'));
    fs.writeFileSync(path.join(root, 'dist', 'index.html'), Buffer.alloc(5000, 1));
    expect(() => copyTree(entries, tmpDir('art-d-'), 100, { roots: [root], singleLink: true })).toThrow(/size cap/);
  });

  test('no guard (a Full session): the fifo swap is still refused without hanging', () => {
    const { root } = site();
    const entries = walkSource(path.join(root, 'dist'));
    fs.rmSync(path.join(root, 'dist', 'index.html'));
    spawnSync('mkfifo', [path.join(root, 'dist', 'index.html')]);
    expect(() => copyTree(entries, tmpDir('art-d-'))).toThrow(/not a regular file/);
  });
});
