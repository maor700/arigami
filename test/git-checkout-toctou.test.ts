// (6) github_checkout realpath→copy TOCTOU: the session shares its directory and can swap a parent component for a
// symlink out of its own dir between checkoutTarget()'s realpath check and the copy. assertRealChainInside re-verifies
// every component is a real dir right before the write and refuses a planted symlink.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
// Import the store-FREE module, never git-checkout.ts → store.ts: that would freeze store.ts's DIR before the
// gatekeeper tests set GATEKEEPER_DIR (and, with no env, would have pointed at a live dir).
import { assertRealChainInside } from '../extensions/gatekeeper/lib/checkout-path.ts';
import { tmpDir } from './_tmp.js';

describe('assertRealChainInside', () => {
  test('a real chain to a not-yet-created leaf passes', () => {
    const root = tmpDir('co-');
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    expect(() => assertRealChainInside(root, path.join(root, 'a', 'b', 'leaf'))).not.toThrow();
  });

  test('a symlinked PARENT component is refused (parent-swap)', () => {
    const root = tmpDir('co-');
    const outside = tmpDir('co-outside-');
    fs.mkdirSync(path.join(root, 'a'), { recursive: true });
    // the session swaps `a/b` for a symlink pointing out of root
    fs.symlinkSync(outside, path.join(root, 'a', 'b'));
    expect(() => assertRealChainInside(root, path.join(root, 'a', 'b', 'leaf'))).toThrow(/symlink/);
  });

  test('a target outside root is refused', () => {
    const root = tmpDir('co-');
    expect(() => assertRealChainInside(root, path.join(root, '..', 'escape'))).toThrow(/own directory/);
  });
});
