// Engine CLIs on first need. The container image bakes in neither `claude` nor `codex`: both install into the user's
// ~/.local (the persistent volume; ~/.local/bin is first on PATH in the image), always the latest release, and then
// update in place through their normal update channel.
//   claude — at first boot when missing (it is the default engine): claude-update.js runs the native installer.
//   codex  — lazily, the first time a Codex account is added: `npm i -g --prefix ~/.local @openai/codex@latest`, or the
//            vendor's installer where there is no npm, and on Windows.
// Outside a container nothing is installed behind the user's back unless ARIGAMI_<ENGINE>_AUTOINSTALL=1;
// =0 turns it off everywhere. A person's click on "Install" (installEngine) always may.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which, extraBinDirs, HOME, isWin } from './platform.js';
import { killTree } from './children.js';

export type Engine = 'claude' | 'codex';

export function inContainerEnv(env: NodeJS.ProcessEnv = process.env, dockerenv = fs.existsSync('/.dockerenv')): boolean {
  return env.ARIGAMI_SUPERVISOR === 'docker' || dockerenv || !!env.KUBERNETES_SERVICE_HOST;
}

/** May the host install `engine` by itself? Pure (the container probe is injectable). */
export function autoInstallAllowed(engine: Engine, env: NodeJS.ProcessEnv = process.env, container = inContainerEnv(env)): boolean {
  const knob = env[`ARIGAMI_${engine.toUpperCase()}_AUTOINSTALL`];
  if (knob === '0') return false;
  return knob === '1' || container;
}

// The vendors' own installers. They need no Node and no admin rights, and put the CLI under the user's home.
const INSTALLERS = {
  claude: { sh: 'https://claude.ai/install.sh', ps1: 'https://claude.ai/install.ps1', shArgs: 'bash -s latest', shShown: 'bash' },
  codex: { sh: 'https://chatgpt.com/codex/install.sh', ps1: 'https://chatgpt.com/codex/install.ps1', shArgs: 'sh', shShown: 'sh' },
} as const;

/** argv that runs the vendor's installer. A clean Ubuntu desktop has wget and no curl. */
export function installerArgv(engine: Engine, platform: NodeJS.Platform = process.platform): [string, string[]] {
  const i = INSTALLERS[engine];
  if (platform === 'win32') return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `irm ${i.ps1} | iex`]];
  return ['bash', ['-c', `set -o pipefail; get() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"; else wget -qO- "$1"; fi; }; get ${i.sh} | ${i.shArgs}`]];
}

/** The same install as a line for a person's own terminal. */
export function installerCommand(engine: Engine, platform: NodeJS.Platform = process.platform): string {
  const i = INSTALLERS[engine];
  return platform === 'win32' ? `irm ${i.ps1} | iex` : `curl -fsSL ${i.sh} | ${i.shShown}`;
}

/** Where a user-level install puts things: ~/.local (bin → ~/.local/bin). */
export const USER_PREFIX = path.join(HOME, '.local');

/** The npm command that installs (or updates) codex into ~/.local. */
export function codexNpmArgs(prefix = USER_PREFIX): string[] {
  return ['install', '-g', '--prefix', prefix, '@openai/codex@latest'];
}

/** True when `bin` (resolved through symlinks) lives under ~/.local — i.e. it was installed by codexNpmArgs. */
export function isUserInstall(bin: string | null, prefix = USER_PREFIX): boolean {
  if (!bin) return false;
  let real = bin;
  try { real = fs.realpathSync(bin); } catch {}
  return real === prefix || real.startsWith(prefix + path.sep);
}

export function findCodex(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.ARIGAMI_CODEX_BIN) return env.ARIGAMI_CODEX_BIN;
  return which('codex', [path.join(USER_PREFIX, 'bin'), ...extraBinDirs()]);
}

export interface RunResult { code: number; output: string; timedOut?: boolean; error?: string | null }

const MAX_OUTPUT = 64 * 1024;

function run(cmd: string, args: string[], env: Record<string, string | undefined>, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    // The installer is a tree of processes. In a group of its own all of it ends at the timeout, so a second try never runs beside the first.
    const child = spawn(cmd, args, { detached: !isWin, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', NO_COLOR: '1', ...env } });
    let output = '', timedOut = false;
    const add = (chunk: Buffer) => { output = (output + chunk).slice(-MAX_OUTPUT); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      if (isWin) killTree(child.pid);
      else try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    const done = (code: number, error: string | null) => { clearTimeout(timer); resolve({ code, timedOut, output: output.trim(), error }); };
    child.on('error', (e) => done(1, e.message));
    child.on('close', (code) => done(code ?? 1, code === 0 ? null : timedOut ? 'timed out' : `exit ${code}`));
  });
}

export function runNpm(args: string[], timeoutMs = 10 * 60 * 1000): Promise<RunResult> {
  return run('npm', args, { npm_config_update_notifier: 'false' }, timeoutMs);
}

export function runInstaller(engine: Engine, timeoutMs = 10 * 60 * 1000): Promise<RunResult> {
  const [cmd, args] = installerArgv(engine);
  // Windows PowerShell cannot load its own modules from the module folders that a parent PowerShell 7 puts here.
  return run(cmd, args, { CODEX_NON_INTERACTIVE: '1', PSModulePath: undefined }, timeoutMs);
}

/** The last lines an installer printed: what a person needs to read when it failed. */
export function outputTail(output: string): string {
  return output.split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' · ');
}

let codexInflight: Promise<string> | null = null;

/**
 * The codex binary, installing it first when it's missing and that's allowed. Concurrent callers share one install.
 * Rejects with a message fit for the cockpit when codex is missing and can't be installed.
 */
export function ensureCodexCli(deps: {
  find?: () => string | null;
  allowed?: () => boolean;
  run?: (args: string[]) => Promise<RunResult>;
  emit?: (event: Record<string, unknown>) => void;
} = {}): Promise<string> {
  const find = deps.find || (() => findCodex());
  const found = find();
  if (found) return Promise.resolve(found);
  if (!(deps.allowed || (() => autoInstallAllowed('codex')))()) return Promise.reject(new Error('codex is not installed on this host — press Install on the Codex card and try again'));
  if (codexInflight) return codexInflight;
  const emit = deps.emit || defaultEmit;
  const install = deps.run || ((a: string[]) => (!isWin && which('npm') ? runNpm(a) : runInstaller('codex')));
  emit({ kind: 'codex-update-started', from: null, to: 'latest', reason: 'install' });
  codexInflight = (async () => {
    const r = await install(codexNpmArgs());
    const bin = find();
    if (r.code === 0 && bin) {
      emit({ kind: 'codex-update-done', from: null, to: 'latest', reason: 'install' });
      return bin;
    }
    const tail = outputTail(r.output);
    const error = r.timedOut ? 'the codex install timed out' : `the codex install failed${tail ? `: ${tail}` : ` (exit ${r.code})`}`;
    emit({ kind: 'codex-update-failed', from: null, error, reason: 'install' });
    throw new Error(error);
  })().finally(() => { codexInflight = null; });
  return codexInflight;
}

export interface InstallView { state: 'idle' | 'running' | 'failed' | 'done'; error: string | null; reason?: 'memory'; command: string }

let codexError: string | null = null;

/** What the setup card shows while an engine's CLI is missing. */
export async function installView(engine: Engine): Promise<InstallView> {
  const command = installerCommand(engine);
  if (engine === 'codex') {
    if (codexInflight) return { state: 'running', error: null, command };
    const bin = findCodex();
    return bin && (!path.isAbsolute(bin) || fs.existsSync(bin)) ? { state: 'done', error: null, command } : { state: codexError ? 'failed' : 'idle', error: codexError, command };
  }
  const { claudeUpdater, isMissing } = await import('./claude-update.js');
  const st = (await claudeUpdater()).status();
  if (st.applying) return { state: 'running', error: null, command };
  if (!isMissing((await import('./claude-bin.js')).claudeBin())) return { state: 'done', error: null, command };
  const last = st.lastUpdate?.reason === 'install' && !st.lastUpdate.ok ? st.lastUpdate.error : null;
  if (st.deferred) return { state: 'failed', reason: 'memory', error: `not enough free memory: ${st.deferred.availableMb}MB available, ${st.deferred.minFreeMb}MB needed`, command };
  return { state: last ? 'failed' : 'idle', error: last, command };
}

/** A person pressed Install. Starts it and returns at once; installView() follows it. */
export async function installEngine(engine: Engine): Promise<InstallView> {
  if (engine === 'codex') {
    codexError = null;
    ensureCodexCli({ allowed: () => true }).catch((e) => { codexError = (e as Error).message; });
  } else {
    const cu = await import('./claude-update.js');
    void cu.installClaude(await cu.claudeUpdater());
  }
  return installView(engine);
}

function defaultEmit(event: Record<string, unknown>): void {
  import('../bus.js').then((bus) => bus.broadcast({ type: 'host', event } as any)).catch(() => {});
}
