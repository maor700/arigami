// The WebAssembly that runs permission scripts, and the loader beside it, are the ones built from pinned source
// (scripts/quickjs-wasm.sh). A new package version fails here until somebody builds it and records the new checksums.
import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

test('the installed QuickJS is the one built from source', () => {
  const dir = path.dirname(Bun.resolveSync('@jitl/quickjs-wasmfile-release-sync/wasm', path.join(import.meta.dir, '..', 'server', 'lib')));
  const want = fs.readFileSync(path.join(import.meta.dir, '..', 'scripts', 'quickjs-wasm.sha256'), 'utf8').trim().split('\n').map((l) => l.split(/\s+/) as [string, string]);
  expect(want.map(([, f]) => f)).toEqual(['emscripten-module.wasm', 'emscripten-module.mjs']);
  for (const [sum, f] of want) expect([f, createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]).toEqual([f, sum]);
  // what the runner loads is that file
  expect(Bun.resolveSync('@jitl/quickjs-wasmfile-release-sync/emscripten-module', dir)).toBe(path.join(dir, 'emscripten-module.mjs'));
});
