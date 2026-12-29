// Engine CLIs on first need (server/lib/engine-install.ts): when the host may install them, and the codex install.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoInstallAllowed, inContainerEnv, codexNpmArgs, isUserInstall, ensureCodexCli, installerArgv, installerCommand } from '../server/lib/engine-install.ts';
import { tmpDir } from './_tmp.js';
import { runInChild } from './_child.js';

test('autoInstallAllowed: on in a container, off on a bare host, knobs override both ways', () => {
  expect(autoInstallAllowed('claude', {}, true)).toBe(true);
  expect(autoInstallAllowed('codex', {}, false)).toBe(false);
  expect(autoInstallAllowed('codex', { ARIGAMI_CODEX_AUTOINSTALL: '1' }, false)).toBe(true);
  expect(autoInstallAllowed('claude', { ARIGAMI_CLAUDE_AUTOINSTALL: '0' }, true)).toBe(false);
  expect(inContainerEnv({ ARIGAMI_SUPERVISOR: 'docker' }, false)).toBe(true);
  expect(inContainerEnv({ KUBERNETES_SERVICE_HOST: 'kubernetes.default.svc' }, false)).toBe(true);
  expect(inContainerEnv({}, false)).toBe(false);
});

test('codex installs/updates into the user prefix; isUserInstall follows symlinks into it', () => {
  const root = tmpDir('arigami-engine-');
  const prefix = path.join(root, '.local');
  expect(codexNpmArgs(prefix)).toEqual(['install', '-g', '--prefix', prefix, '@openai/codex@latest']);
  const real = path.join(prefix, 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '');
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.symlinkSync(real, path.join(prefix, 'bin', 'codex'));
  expect(isUserInstall(path.join(prefix, 'bin', 'codex'), prefix)).toBe(true);
  expect(isUserInstall('/usr/local/bin/codex', prefix)).toBe(false);
  expect(isUserInstall(null, prefix)).toBe(false);
});

test('ensureCodexCli: found → no install; missing+allowed → one shared install with started/done events', async () => {
  const events: any[] = [];
  expect(await ensureCodexCli({ find: () => '/x/codex', run: async () => { throw new Error('must not run'); } })).toBe('/x/codex');
  let installed = false;
  let runs = 0;
  const deps = {
    find: () => (installed ? '/home/u/.local/bin/codex' : null),
    allowed: () => true,
    run: async (args: string[]) => { runs++; expect(args).toContain('@openai/codex@latest'); installed = true; return { code: 0, output: 'added 1 package' }; },
    emit: (e: any) => events.push(e),
  };
  const [a, b] = await Promise.all([ensureCodexCli(deps), ensureCodexCli(deps)]);
  expect(a).toBe('/home/u/.local/bin/codex');
  expect(b).toBe(a);
  expect(runs).toBe(1);
  expect(events.map((e) => e.kind)).toEqual(['codex-update-started', 'codex-update-done']);
  expect(events.every((e) => e.reason === 'install')).toBe(true);
});

test('ensureCodexCli: not allowed → clear error, no install; a failed install reports its output', async () => {
  await expect(ensureCodexCli({ find: () => null, allowed: () => false, run: async () => { throw new Error('no'); } })).rejects.toThrow(/not installed/);
  const events: any[] = [];
  await expect(
    ensureCodexCli({ find: () => null, allowed: () => true, run: async () => ({ code: 1, output: 'npm ERR! code EACCES\nnpm ERR! permission denied' }), emit: (e) => events.push(e) })
  ).rejects.toThrow(/permission denied/);
  expect(events.at(-1)).toMatchObject({ kind: 'codex-update-failed', reason: 'install' });
});

test('the installers need no npm: PowerShell on Windows, bash elsewhere, and the same line for a terminal', () => {
  for (const e of ['claude', 'codex'] as const) {
    for (const os of ['linux', 'darwin', 'win32'] as const) {
      const [cmd, args] = installerArgv(e, os);
      expect(cmd).toBe(os === 'win32' ? 'powershell.exe' : 'bash');
      expect([cmd, ...args, installerCommand(e, os)].join(' ')).not.toContain('npm');
    }
  }
  expect(installerCommand('claude', 'win32')).toBe('irm https://claude.ai/install.ps1 | iex');
  expect(installerCommand('claude', 'darwin')).toBe('curl -fsSL https://claude.ai/install.sh | bash');
});

test.skipIf(process.platform === 'win32')('the installer runs with wget when there is no curl, and fails when the download fails', () => {
  const bin = tmpDir('arigami-inst-');
  const tool = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const bash = Bun.which('bash')!;
  fs.symlinkSync(bash, path.join(bin, 'bash'));
  const run = () => Bun.spawnSync([bash, ...installerArgv('claude', 'linux')[1]], { env: { PATH: bin }, stdout: 'pipe', stderr: 'pipe' });
  tool('wget', 'echo "echo installed-$1 via $2"'); // $2 is wget's URL; the printed script gets `latest` as its $1
  const ok = run();
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString()).toContain('via https://claude.ai/install.sh');
  tool('wget', 'exit 4');
  expect(run().exitCode).not.toBe(0);
});

test('installView: an install that nobody clicked for shows as done', () => {
  const home = tmpDir('arigami-ei-home-');
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ['claude', 'codex']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n', { mode: 0o755 });
  const states = (codexBin: string) => {
    const r = runInChild(
      "const ei=await import('./server/lib/engine-install.ts');emit([(await ei.installView('claude')).state,(await ei.installView('codex')).state]);",
      { ARIGAMI_DIR: tmpDir('arigami-ei-'), HOME: home, ARIGAMI_CLAUDE_BIN: '', ARIGAMI_CODEX_BIN: codexBin }
    );
    if (!r.ok) throw new Error(r.error);
    return r.out[0];
  };
  expect(states('')).toEqual(['done', 'done']);
  expect(states(path.join(home, 'no-such-codex'))).toEqual(['done', 'idle']);
});

test.skipIf(process.platform === 'win32')('at the timeout the whole installer ends, not only its shell', async () => {
  const home = tmpDir('arigami-ei-slow-'), bin = path.join(home, 'bin'), late = path.join(home, 'late');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\necho 'sleep 2; echo done > ${late}'\n`, { mode: 0o755 });
  const r = runInChild(
    "const ei=await import('./server/lib/engine-install.ts');const r=await ei.runInstaller('claude',700);await Bun.sleep(2500);emit(r.timedOut);",
    { ARIGAMI_DIR: tmpDir('arigami-ei-'), HOME: home, PATH: `${bin}:${process.env.PATH}` }
  );
  if (!r.ok) throw new Error(r.error);
  expect(r.out[0]).toBe(true);
  expect(fs.existsSync(late)).toBe(false);
}, 20_000);

test.skipIf(process.platform === 'win32')('the installer does not get the module folders of a parent PowerShell 7', () => {
  const home = tmpDir('arigami-ei-ps-'), bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho \'echo "modules: ${PSModulePath-none}"\'\n', { mode: 0o755 });
  const r = runInChild("const ei=await import('./server/lib/engine-install.ts');emit((await ei.runInstaller('claude')).output);", {
    ARIGAMI_DIR: tmpDir('arigami-ei-'), HOME: home, PATH: `${bin}:${process.env.PATH}`, PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
  });
  expect(r.ok, r.error).toBe(true);
  expect(r.out[0]).toBe('modules: none');
});

test('installView: names low memory as the reason, so the card does not blame the internet connection', () => {
  const dir = tmpDir('arigami-ei-mem-'), home = tmpDir('arigami-ei-home-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: { claudeUpdateMinFreeMb: 1e9 } }));
  const r = runInChild("console.log=console.error;const ei=await import('./server/lib/engine-install.ts');emit(await ei.installEngine('claude'));", {
    ARIGAMI_DIR: dir, HOME: home, ARIGAMI_CLAUDE_BIN: '', PATH: path.dirname(process.execPath),
  });
  expect(r.ok, r.error).toBe(true);
  expect(r.out[0]).toMatchObject({ state: 'failed', reason: 'memory' });
});
