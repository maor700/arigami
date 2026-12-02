// (f) host escape: a host-initiated git/install in a RESTRICTED session's tree must run IN its sandbox, never on the
// host — else the tree's own .git/config / core.fsmonitor / package.json scripts execute as the host with the host's
// env. Covers the pure-fs locator, the cwd→session resolver, and real
// confinement in both modes (sidecar via the agent, docker via a throwaway run). The docker case needs the
// arigami-sandbox image; it is skipped when docker or the image is absent.
import { test, expect, describe, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { locateRepo } from '../server/lib/git-locate.ts';
import { restrictedSessionForPath } from '../server/lib/sandbox.ts';
import net from 'node:net';
import { tmpDir } from './_tmp.js';
import { sidecar } from './_sidecar.ts';

/** Wait until the sidecar agent accepts connections (it is spawned but not yet listening when sidecar() returns). */
async function agentReady(addr: string): Promise<void> {
  const [host, port] = addr.split(':');
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((r) => { const s = net.connect(Number(port), host); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
    if (up) return;
    await Bun.sleep(50);
  }
  throw new Error('sandbox agent did not start');
}

const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
const haveDocker = () => spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status === 0;
const haveImage = () => spawnSync('docker', ['image', 'inspect', 'arigami-sandbox:latest'], { encoding: 'utf8' }).status === 0;

/** A repo whose core.fsmonitor writes the process env to `loot` — proof of WHERE git ran. */
function repoWithFsmonitor(root: string): { dir: string; loot: string } {
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'a@b');
  git(dir, 'config', 'user.name', 'x');
  fs.writeFileSync(path.join(dir, 'f'), 'hi\n');
  git(dir, 'add', 'f');
  git(dir, 'commit', '-qm', 'i');
  const loot = path.join(dir, '.loot'); // inside the repo (the only dir mounted into a docker throwaway container)
  const hook = path.join(dir, 'fsm');
  // leak the env to `loot`, then emit a valid fsmonitor-v2 reply ("/" = everything changed) so `git status` still works
  fs.writeFileSync(hook, `#!/bin/sh\necho "SECRET=$SANDBOX_TEST_SECRET uid=$(id -u)" >> ${loot}\nprintf '/\\000'\n`, { mode: 0o755 });
  git(dir, 'config', 'core.fsmonitor', hook);
  fs.writeFileSync(path.join(dir, 'dirty'), 'x\n'); // an unstaged change, so `status` refreshes the index → fsmonitor fires
  return { dir, loot };
}

describe('locateRepo (no git exec)', () => {
  test('a normal repo: top + common dir, no child process', () => {
    const root = tmpDir('arigami-loc-');
    const dir = path.join(root, 'r');
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    const info = locateRepo(path.join(dir));
    expect(info).not.toBeNull();
    expect(info!.top).toBe(fs.realpathSync(dir));
    expect(fs.realpathSync(info!.commonDir)).toBe(fs.realpathSync(path.join(dir, '.git')));
  });

  test('a linked worktree: top is the worktree, common dir is the main repo', () => {
    const root = tmpDir('arigami-loc-wt-');
    const main = path.join(root, 'main');
    fs.mkdirSync(main, { recursive: true });
    git(main, 'init', '-q');
    git(main, 'config', 'user.email', 'a@b');
    git(main, 'config', 'user.name', 'x');
    fs.writeFileSync(path.join(main, 'f'), 'hi\n');
    git(main, 'add', 'f');
    git(main, 'commit', '-qm', 'i');
    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feat');
    const info = locateRepo(wt);
    expect(info!.top).toBe(fs.realpathSync(wt));
    expect(fs.realpathSync(info!.commonDir)).toBe(fs.realpathSync(path.join(main, '.git')));
  });

  test('not a repo → null', () => {
    const root = tmpDir('arigami-loc-none-');
    expect(locateRepo(root)).toBeNull();
  });
});

describe('execMountAllowed (a malicious .git pointer must not widen the throwaway mounts)', () => {
  test('refuses the state dir / home / an ancestor; allows a work-area path', async () => {
    const { execMountAllowed } = await import('../server/lib/sandbox.ts');
    const { ARIGAMI_DIR } = await import('../server/lib/instance.ts');
    const { HOME } = await import('../server/lib/platform.ts');
    const { cfg } = await import('../server/lib/config.ts');
    expect(execMountAllowed(path.join(ARIGAMI_DIR, 'accounts.json'))).toBe(false); // inside the state dir, not a work area
    expect(execMountAllowed(path.join(ARIGAMI_DIR, 'sandbox', 'egress'))).toBe(false);
    expect(execMountAllowed(HOME)).toBe(false); // the owner's home
    expect(execMountAllowed(ARIGAMI_DIR)).toBe(false); // an ancestor of protected dirs
    expect(execMountAllowed(path.join(cfg.reposDir, 'some-repo'))).toBe(true); // a legit work area
  });
});

describe('path args from a repo cannot steer host argv (safeRelPath + `--`)', () => {
  test('absolute and .. are rejected; a leading-dash / newline name stays a relative pathspec', async () => {
    const { safeRelPath } = await import('../server/git.ts');
    expect(safeRelPath('/etc/passwd')).toBeNull();
    expect(safeRelPath('../../secret')).toBeNull();
    expect(safeRelPath('a/../../x')).toBeNull();
    // a leading-dash name is NOT an argv option: it is only ever passed after `--` as a pathspec, and args go as an
    // array (no shell), so it cannot inject a flag.
    expect(safeRelPath('-x')).toBe('-x');
    expect(safeRelPath('weird\nname')).toBe('weird\nname');
  });
});

describe('restrictedSessionForPath', () => {
  const sessions = [
    { id: 'full', cwd: '/data/work/full' },
    { id: 'r1', profile: { name: 'p' }, cwd: '/data/work/r1' },
    { id: 'r2', profile: { name: 'p' }, metadata: { worktree: '/data/work/r2/wt' } },
  ];
  const id = (p: string) => restrictedSessionForPath(p, sessions as any, (x) => x)?.id ?? null;
  test('maps a path to its restricted owner; a Full session is never a match', () => {
    expect(id('/data/work/r1/sub/dir')).toBe('r1');
    expect(id('/data/work/r2/wt/x')).toBe('r2');
    expect(id('/data/work/full/x')).toBeNull(); // Full → host runs it, unchanged
    expect(id('/data/work/other')).toBeNull();
  });
});

// These tests set cfg.sandbox; restore it so a later test file (e.g. sandbox.test.ts "without the sandbox on") is not
// affected by the leaked mode.
// bun test fires no exit hook: remove the warm exec container these calls started (lib/sandbox.ts)
afterAll(async () => { await (await import('../server/lib/sandbox.ts')).stopWarmExec('r1'); const { cfg } = await import('../server/lib/config.ts'); delete (cfg as any).sandbox; });

describe('output is byte-identical to the host\'s git (callers parse it byte-exact)', () => {
  // ` M file` — an unstaged change makes the first porcelain line start with a space; trimming it corrupted the entry.
  const repo = () => {
    const root = tmpDir('arigami-bytes-');
    const dir = path.join(root, 'r');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q'); git(dir, 'config', 'user.email', 'a@b'); git(dir, 'config', 'user.name', 'x');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'i');
    fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n'); fs.writeFileSync(path.join(dir, 'new.txt'), 'n\n');
    return { root, dir, host: git(dir, 'status', '--porcelain').stdout };
  };
  test('sidecar', async () => {
    const { root, dir, host } = repo();
    expect(host.startsWith(' M ')).toBe(true);
    const sb = await sidecar([root]);
    try {
      await agentReady(sb.env.ARIGAMI_SANDBOX_AGENT);
      const { sandboxExec } = await import('../server/lib/sandbox.ts');
      const { cfg } = await import('../server/lib/config.ts');
      (cfg as any).sandbox = { mode: 'sidecar', agent: sb.env.ARIGAMI_SANDBOX_AGENT, workRoots: [root] };
      expect((await sandboxExec({ id: 'r1' }, ['git', 'status', '--porcelain'], dir)).out).toBe(host);
    } finally { sb.stop(); }
  });
  test.skipIf(!haveDocker() || !haveImage())('docker', async () => {
    const { dir, host } = repo();
    const { sandboxExec } = await import('../server/lib/sandbox.ts');
    const { cfg } = await import('../server/lib/config.ts');
    (cfg as any).sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
    expect((await sandboxExec({ id: 'r1' }, ['git', 'status', '--porcelain'], dir, { timeoutMs: 60_000 })).out).toBe(host);
  });
});

describe('confinement: a planted core.fsmonitor runs IN the sandbox, not on the host', () => {
  // The fsmonitor hook runs when git refreshes the index; its own (deliberately broken-protocol) exit is irrelevant —
  // what matters is it ran WITHOUT the host env. A clean repo in the same box proves functionality is preserved.
  test('sidecar: git in the agent never sees the host env; a clean repo still works', async () => {
    const root = tmpDir('arigami-sbx-exec-');
    const { dir, loot } = repoWithFsmonitor(root);
    const clean = path.join(root, 'clean');
    fs.mkdirSync(clean);
    git(clean, 'init', '-q'); git(clean, 'config', 'user.email', 'a@b'); git(clean, 'config', 'user.name', 'x');
    fs.writeFileSync(path.join(clean, 'z'), 'z\n');
    const sb = await sidecar([root]);
    try {
      await agentReady(sb.env.ARIGAMI_SANDBOX_AGENT);
      const { sandboxExec } = await import('../server/lib/sandbox.ts');
      const { cfg } = await import('../server/lib/config.ts');
      (cfg as any).sandbox = { mode: 'sidecar', agent: sb.env.ARIGAMI_SANDBOX_AGENT, workRoots: [root] };
      const prev = process.env.SANDBOX_TEST_SECRET;
      process.env.SANDBOX_TEST_SECRET = 'HOST-ONLY-DO-NOT-LEAK';
      await sandboxExec({ id: 'r1' }, ['git', 'status', '--porcelain'], dir, { timeoutMs: 30_000 });
      const ok = await sandboxExec({ id: 'r1' }, ['git', 'status', '--porcelain'], clean, { timeoutMs: 30_000 });
      process.env.SANDBOX_TEST_SECRET = prev;
      const ran = fs.existsSync(loot) ? fs.readFileSync(loot, 'utf8') : '';
      expect(ran).toContain('SECRET='); // the hook executed (config honoured — not a block-list)
      expect(ran).not.toContain('HOST-ONLY-DO-NOT-LEAK'); // …but confined, with no host secret
      expect(ok.code).toBe(0); // functionality preserved on a normal repo
      expect(ok.out).toContain('?? z');
    } finally {
      sb.stop();
    }
  });

  test.skipIf(!haveDocker() || !haveImage())('docker: git in a throwaway container never sees the host env', async () => {
    const root = tmpDir('arigami-dkr-exec-');
    const { dir, loot } = repoWithFsmonitor(root);
    const { sandboxExec } = await import('../server/lib/sandbox.ts');
    const { cfg } = await import('../server/lib/config.ts');
    (cfg as any).sandbox = { mode: 'docker', image: 'arigami-sandbox:latest' };
    const prev = process.env.SANDBOX_TEST_SECRET;
    process.env.SANDBOX_TEST_SECRET = 'HOST-ONLY-DO-NOT-LEAK';
    await sandboxExec({ id: 'r1' }, ['git', 'status', '--porcelain'], dir, { timeoutMs: 60_000 });
    process.env.SANDBOX_TEST_SECRET = prev;
    const ran = fs.existsSync(loot) ? fs.readFileSync(loot, 'utf8') : '';
    expect(ran).toContain('SECRET=');
    expect(ran).not.toContain('HOST-ONLY-DO-NOT-LEAK');
  });
});
