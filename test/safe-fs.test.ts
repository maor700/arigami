// The host must not follow a symlink a restricted session planted in its per-session dir:
// overwriting a host file, staging a login / config through a swapped path, or creating a host
// file at a dangling-link target. safe-fs verifies the whole dir chain from a trusted base and writes O_NOFOLLOW.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDirChain, safeWriteFile, safeCreateFile } from '../server/lib/safe-fs.ts';
import { tmpDir } from './_tmp.js';

describe('ensureDirChain', () => {
  test('builds a real dir chain', () => {
    const base = tmpDir('sfs-');
    const d = ensureDirChain(base, ['sessions', 's1', 'home']);
    expect(d).toBe(path.join(base, 'sessions', 's1', 'home'));
    expect(fs.statSync(d).isDirectory()).toBe(true);
  });

  test('a symlink planted as a component is removed and rebuilt as a real dir (parent-swap)', () => {
    const base = tmpDir('sfs-');
    const victim = tmpDir('sfs-victim-');
    fs.writeFileSync(path.join(victim, 'secret'), 'HOST');
    // the session swaps `home` for a symlink to a host dir
    ensureDirChain(base, ['sessions', 's1']);
    fs.symlinkSync(victim, path.join(base, 'sessions', 's1', 'home'));
    const d = ensureDirChain(base, ['sessions', 's1', 'home']);
    expect(fs.lstatSync(d).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(d).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(victim, 'secret'))).toBe(true); // the victim dir is untouched (only the link was removed)
  });
});

describe('safeWriteFile', () => {
  test('writes a fresh file', () => {
    const dir = tmpDir('sfs-w-');
    safeWriteFile(dir, 'f.json', '{"a":1}');
    expect(fs.readFileSync(path.join(dir, 'f.json'), 'utf8')).toBe('{"a":1}');
  });

  test('a planted symlink is NOT followed — the host file is untouched, a real file replaces the link (b1/b2)', () => {
    const dir = tmpDir('sfs-w-');
    const hostFile = path.join(tmpDir('sfs-host-'), 'precious');
    fs.writeFileSync(hostFile, 'DO-NOT-OVERWRITE');
    fs.symlinkSync(hostFile, path.join(dir, 'config.toml'));
    safeWriteFile(dir, 'config.toml', 'NEW CONTENT');
    expect(fs.readFileSync(hostFile, 'utf8')).toBe('DO-NOT-OVERWRITE'); // the link's target is untouched
    expect(fs.lstatSync(path.join(dir, 'config.toml')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')).toBe('NEW CONTENT');
  });
});

describe('safeCreateFile', () => {
  test('creates when absent, skips when a real file exists', () => {
    const dir = tmpDir('sfs-c-');
    expect(safeCreateFile(dir, '.gitconfig', 'A')).toBe(true);
    expect(safeCreateFile(dir, '.gitconfig', 'B')).toBe(false);
    expect(fs.readFileSync(path.join(dir, '.gitconfig'), 'utf8')).toBe('A');
  });

  test('a dangling symlink does NOT become a host file at the target (b5)', () => {
    const dir = tmpDir('sfs-c-');
    const target = path.join(tmpDir('sfs-t-'), 'new-host-file'); // does not exist
    fs.symlinkSync(target, path.join(dir, '.gitconfig'));
    const created = safeCreateFile(dir, '.gitconfig', 'OWNER IDENTITY');
    expect(created).toBe(true); // it wrote a real file in `dir`…
    expect(fs.existsSync(target)).toBe(false); // …NOT at the attacker-chosen link target
    expect(fs.lstatSync(path.join(dir, '.gitconfig')).isSymbolicLink()).toBe(false);
  });
});
