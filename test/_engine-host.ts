// A real host (own port, own $ARIGAMI_DIR) on the recorded engines of test/_replay-engine.ts, for the contract suites.
import { expect } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { hostDiag } from './_host-diag.js';
import { tmpDir } from './_tmp.js';

const ROOT = path.resolve(import.meta.dir, '..');
export const ENGINES = ['claude', 'codex', 'gemini'] as const;
export type Engine = (typeof ENGINES)[number];

/** The three replay engines as binaries. `home` gets a sign-in for Codex and for Gemini. */
export function engineEnv(at: string, home: string): Record<string, string> {
  const bin = (e: Engine) => {
    const f = path.join(at, `${e}-replay`);
    fs.writeFileSync(f, `#!/bin/sh\nexec ${process.execPath} --no-env-file ${path.join(ROOT, 'test/_replay-engine.ts')} ${e} "$@"\n`, { mode: 0o755 });
    return f;
  };
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"auth_mode":"chatgpt"}');
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'x');
  return {
    ARIGAMI_CLAUDE_BIN: bin('claude'), ARIGAMI_CODEX_BIN: bin('codex'), ARIGAMI_AGY_BIN: bin('gemini'),
    ARIGAMI_CODEX_HOME: path.join(home, '.codex'), ANTHROPIC_API_KEY: 'test', ARIGAMI_ENGINE_AUTOPICK: '1',
  };
}

export async function until<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 10_000): Promise<T> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await Bun.sleep(40)) {
    const v = await fn();
    if (v) return v as T;
  }
  throw new Error(`not in time: ${what}`);
}

const results = (evs: any[]) => evs.filter((e) => e.kind === 'result' && !e.isError).length;

/** `prepare` runs once before the first start: it writes files in `dir` and may change the environment. */
export async function engineHost(prepare: (o: { dir: string; env: Record<string, string | undefined> }) => Record<string, string | undefined> = ({ env }) => env) {
  const dir = tmpDir('arigami-engine-contract-');
  const replayLog = path.join(dir, 'replay.jsonl');
  const workspace = path.join(dir, 'workspace');
  fs.writeFileSync(replayLog, '');
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const port = await new Promise<number>((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  let host: ChildProcess;
  const env = prepare({ dir, env: {
    ...process.env, ...engineEnv(dir, path.join(dir, 'home')), REPLAY_LOG: replayLog, HOME: path.join(dir, 'home'), ARIGAMI_DIR: dir, ARIGAMI_PORT: String(port), ARIGAMI_AUTH: 'off',
    ARIGAMI_SCREEN_ENABLED: '0', ARIGAMI_SUPERVISOR: '0', ARIGAMI_TELEMETRY: '0', ARIGAMI_WA_DATA_DIR: path.join(dir, 'wa'), ARIGAMI_DEFAULT_CWD: workspace,
    COMPOSIO_API_KEY: '', GH_TOKEN: '', GITHUB_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
  } });

  async function boot(): Promise<void> {
    host = spawn('bun', ['--no-env-file', 'server/index.ts'], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let said = '';
    host.stdout!.on('data', (d) => (said += d));
    host.stderr!.on('data', (d) => (said += d));
    await until('the host', async () => (await fetch(`${base}/__api/config`).catch(() => null))?.ok, 30_000).catch(() => {
      throw new Error(`host did not come up: ${said.slice(-1500)}${hostDiag(host)}`);
    });
  }
  async function down(signal: NodeJS.Signals): Promise<void> {
    const gone = new Promise((r) => host.once('exit', r));
    host.kill(signal);
    await gone;
  }
  await boot();

  async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
    const r = await fetch(`${base}/__api${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  }
  const get = async (id: string) => (await api('GET', `/sessions/${id}`)).json;
  const chat = async (id: string): Promise<any[]> => (await api('GET', `/sessions/${id}/chat`)).json;
  // The engine may be in the middle of a line: what comes after the last newline is not a line yet.
  const logged = (kind: string): any[] => fs.readFileSync(replayLog, 'utf8').split('\n').slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
  const idle = async (id: string) => (await get(id)).claude.state === 'idle';
  return {
    dir, replayLog, workspace, api, get, chat, logged,
    /** What the engine wrote to its own log for this session. */
    log: (id: string, kind: string): any[] => logged(kind).filter((e) => e.session === id),
    answered: (what: string, id: string, before: number) => until(what, async () => results(await chat(id)) > before && (await idle(id))),
    results: async (id: string) => results(await chat(id)),
    async say(id: string, text: string, attachments?: unknown[]): Promise<void> {
      const before = results(await chat(id));
      expect((await api('POST', `/sessions/${id}/message`, { text, attachments })).status).toBe(200);
      await this.answered(`an answer to "${text}"`, id, before);
    },
    start: async (engine: Engine, o: Record<string, unknown> = {}): Promise<string> =>
      (await api('POST', '/sessions', { title: `on ${engine}`, engine, cwd: workspace, ...o })).json.id,
    /** Switches and waits for the opening turn. */
    async move(id: string, engine: Engine, model?: string) {
      const before = results(await chat(id));
      const r = await api('POST', `/sessions/${id}/engine`, { engine, ...(model ? { model } : {}) });
      if (r.status === 200) await this.answered(`${engine} opens`, id, before);
      return r;
    },
    /** A file beside the log changes what the recorded engines do (test/_replay-engine.ts). */
    async during<T>(flag: string, fn: () => Promise<T>): Promise<T> {
      fs.writeFileSync(`${replayLog}.${flag}`, '');
      try { return await fn(); } finally { fs.rmSync(`${replayLog}.${flag}`, { force: true }); }
    },
    async restart(edit?: () => void) {
      await down('SIGTERM');
      edit?.();
      await boot();
    },
    async stop() {
      await down('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
export type EngineHost = Awaited<ReturnType<typeof engineHost>>;
