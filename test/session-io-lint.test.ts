// (e) Every host read/write in the files that touch a session-writable place (a sandbox's copies, its codex home, its
// tree, its scratch) goes through lib/safe-fs.ts (no-follow, non-blocking, regular files, size caps) — or says why the
// path is the host's own. A NEW raw fs I/O call in these files fails this test until it is routed through safe-fs or
// annotated `// session-io: <why it is safe>` / `// host-only: <why no session can write it>` on the same line.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const FILES = ['server/lib/sandbox.ts', 'server/codex.ts', 'server/artifacts.ts', 'server/reap.ts', 'server/lib/scratch.ts', 'server/lib/taint.ts', 'server/lib/restricted-repo.ts', 'extensions/gatekeeper/lib/git-checkout.ts', 'server/lib/git-locate.ts', 'server/orchestration.ts', 'server/claude.js'];
const RAW = /\bfs\.(readFileSync|writeFileSync|appendFileSync|openSync|copyFileSync|cpSync|symlinkSync|linkSync|createReadStream|createWriteStream|renameSync|readSync|truncateSync|chmodSync)\(/;
// Removals, in the files that delete under what a session can write: safe-fs's safeRemove, or the reason (a link at a parent
// component takes a plain rmSync somewhere else).
const REMOVE_FILES = ['server/lib/sandbox.ts', 'server/lib/restricted-repo.ts', 'server/reap.ts', 'server/claude.js'];
const REMOVE = /\bfs\.(rmSync|unlinkSync|rmdirSync|promises\.(rm|unlink|rmdir))\(/;

test('no unannotated raw fs I/O in the files that touch session-writable paths', () => {
  const bad: string[] = [];
  for (const f of FILES) {
    const lines = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n');
    lines.forEach((l, i) => {
      if ((RAW.test(l) || (REMOVE_FILES.includes(f) && REMOVE.test(l))) && !/\/\/ (session-io|host-only):/.test(l)) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 120)}`);
    });
  }
  expect(bad).toEqual([]);
});

test('the lint itself catches an unannotated call', () => {
  expect(RAW.test("fs.writeFileSync(path.join(home, 'x'), data);")).toBe(true);
  expect(/\/\/ (session-io|host-only):/.test("fs.readFileSync(f); // host-only: egress dir")).toBe(true);
});
