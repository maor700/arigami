// Shared runner for one-shot, non-interactive `claude -p` calls — used by any
// server module that needs a single headless completion outside a live session
// process (skills.ts's analyze(), memory.ts's episode hook).
//
// THE BUG THIS FIXES: a session's claude proc gets its auth two ways
// (claude.js) — baseEnv() strips any inherited CLAUDE_CODE_OAUTH_TOKEN (so a
// stray token from the shell that launched the host can't silently pin every
// session to one account), then accountEnv() injects the session's OWN
// resolved token. A one-shot spawned with plain `env: {...process.env}` gets
// neither: no session to resolve a token FROM, and nothing strips the (usually
// absent, sometimes stale) inherited token either way — it just runs with
// whatever auth happens to be in the host process's own environment, which is
// normally none, and fails with "claude exited 1". This helper resolves the
// same way a session does, just against the ACTIVE account instead of a
// per-session assignment (there is no session).
//
// runOneShot() picks the engine: claude = `claude -p`, codex = `codex exec --ephemeral`, gemini = `agy -p` (ACP when it needs MCP servers).
//
// THE RULE: the prompt often carries text someone else wrote (a transcript, a memory), so by default a one-shot is text
// in, text out — no token, no tools, no MCP servers, an empty cwd. A job asks for more with `tools`; none gets the host
// token. What codex and gemini cannot enforce: docs/ENGINES.md "Host utilities".
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { supervise, killTree } from './children.js';
import { tokenForSession, getActiveId, hasCredentials, codexAuthPathFor, claudeBaseEnv, claudeAuthEnv } from '../accounts.js';
import { claudeBin } from './claude-bin.js';
import { cfg, defaultEngine } from './config.js';
import { readCodexSandbox } from './codex-sandbox.js';
import { requireAgy, agyLoggedIn, geminiReady, AGY_SIGNED_OUT, acpMcpServers, parseAgyPrint, agyPrintModel, utilityModel, geminiHomeOverride } from './gemini-cli.js';

// The host's env without account credentials; a token only from the caller, and only for a job with all tools.
function runEnv(opts: OneShotOptions): NodeJS.ProcessEnv {
  const { ARIGAMI_TOKEN: _h, ...base } = claudeBaseEnv();
  const { ARIGAMI_TOKEN, ...extra } = opts.env || {};
  return { ...base, ...extra, ...(opts.tools === 'all' && ARIGAMI_TOKEN ? { ARIGAMI_TOKEN } : {}) };
}

// A text job runs in an empty directory (a fixed one: claude files its transcripts by cwd), emptied if anything got in —
// but a restricted session's in its own folder, the one its sandbox has.
function runCwd(opts: OneShotOptions): string {
  if (opts.tools || opts.sandboxed) return opts.cwd || process.cwd();
  const dir = path.join(cfg.configDir || os.homedir(), 'oneshot-empty');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  return dir;
}

// Resolved AT CALL TIME (never cached across runs): the active account may be
// switched, or its token refreshed by the oauth refresher, between two one-shots
// — a token captured once at boot would go stale (F3 #7: "OAuth access token
// has been revoked" from the episode hook right after a restart).
function accountEnv(opts: OneShotOptions): NodeJS.ProcessEnv {
  if (opts.apiKey) return { ANTHROPIC_API_KEY: opts.apiKey };
  if (opts.token) return { CLAUDE_CODE_OAUTH_TOKEN: opts.token };
  return claudeAuthEnv(opts.account ?? getActiveId());
}

// What `claude -p` says when its bearer token is dead. Matched on the
// --output-format json envelope's `.result` (plus stderr) of a failed run.
const AUTH_FAILURE = /\b401\b|revoked|expired|invalid.?(?:token|grant)|not logged in|authentication.?(?:failed|error)|unauthori[sz]ed/i;
export function isAuthFailure(reason: string): boolean {
  return AUTH_FAILURE.test(reason || '');
}

// Try to renew the active account's access token (oauth-login accounts carry a
// refresh token). Returns true when a NEW token is now stored — the caller
// re-resolves it via accountEnv() on the retry.
async function refreshActiveToken(opts: OneShotOptions): Promise<boolean> {
  try {
    const a = tokenForSession(opts.account ?? getActiveId())?.account;
    if (!a || a.type !== 'oauth-token' || !a.refreshToken) return false;
    const o = await import('../oauth-login.js');
    return !!(await (o as any).refreshOne(a.id));
  } catch {
    return false;
  }
}

export type OneShotEngine = 'claude' | 'codex' | 'gemini';

/** codex tells only the sum: it is in `input`. */
export interface OneShotUsage { input: number; output: number; costUsd?: number }

export interface OneShotOptions {
  engine?: OneShotEngine; // default: 'claude'
  model?: string; // claude default 'sonnet'; codex: only gpt/codex/o* names pass, else codex's default; gemini: only gemini-* ids pass
  effort?: string; // codex model_reasoning_effort — default 'low'; gemini: the id's effort tail
  json?: object; // JSON Schema for the final message (codex --output-schema; claude relies on the prompt)
  account?: string | null; // account id to run as (pinned session account); default the active one
  env?: Record<string, string>; // extra env, e.g. a session's ARIGAMI_SESSION_ID/TOKEN
  // 'read' = file-reading tools over cwd + addDirs; 'all' = a session's own run (explain / review / summary / inbox):
  // its env token, its MCP servers, every tool. Omitted = none of it.
  tools?: 'read' | 'all';
  addDirs?: string[]; // 'read' on claude: directories besides cwd
  mcpServers?: Record<string, any>; // {command,args,env?} servers — replaces the user's global MCP set
  pluginDirs?: string[]; // claude only
  cwd?: string; // with `tools`; default: process.cwd()
  timeoutMs?: number; // default: 3 minutes
  tag?: string; // supervise() tag for the children.json record — default 'oneshot'
  // Explicit credential for THIS run instead of the active account (used to
  // verify a pasted token before it becomes an account — onboarding.ts).
  token?: string;
  apiKey?: string;
  // A restricted session's run (runHeadless): started inside its sandbox, under its profile's own policy.
  sandboxed?: {
    launch: (built: { bin: string; args: string[]; env: Record<string, string | undefined>; cwd: string }) => { bin: string; args: string[]; env: Record<string, string | undefined>; cwd: string };
    claudeArgs: string[]; // its policy: --disallowedTools, --strict-mcp-config, the hook; a text job: no account connectors
    codexHooks: string; // hooks.json: the same hook
  };
  onUsage?: (u: OneShotUsage) => void; // claude, codex, and gemini with denyTools
  // claude: this system prompt and nothing else. Its own one, the user's CLAUDE.md, plugins and hooks are several
  // times the size of a short job. No transcript is kept either.
  plain?: string;
  denyTools?: boolean; // gemini has no "no tools" switch: a hook refuses every call instead (the other engines have none in a text job anyway)
  // Internal: set on the retry after a token refresh so we don't loop.
  _retried?: boolean;
}

const STDERR_CAP = 20_000; // generous — this is for full diagnostic logging, not a UI-facing string

// Runs `claude -p <prompt>` headless (--output-format json)
// with the host's active-account auth, and resolves the unwrapped result text
// (the --output-format json envelope's `.result`, or raw stdout if the output
// wasn't that envelope). Rejects on a non-zero exit — the full stderr is always
// logged via console.error first (not just a truncated snippet in the Error),
// since auth/config failures like this one are otherwise invisible.
//
// F3 #7: when the run fails with an auth error (revoked/expired token — e.g.
// the episode hook fired before the boot-time token refresh finished) and the
// active account has a refresh token, refresh it once and retry once with the
// freshly resolved token. Explicit `opts.token`/`opts.apiKey` runs never retry.
export async function runClaudeOneShot(prompt: string, opts: OneShotOptions = {}): Promise<string> {
  return runOneShot(prompt, { ...opts, engine: 'claude' });
}

/** One headless completion on `opts.engine`; resolves the final message text. */
export async function runOneShot(prompt: string, opts: OneShotOptions = {}): Promise<string> {
  if (opts.engine === 'codex') return runCodexOnce(prompt, opts);
  if (opts.engine === 'gemini') return runGeminiOnce(prompt, opts);
  try {
    return await runOnce(prompt, opts);
  } catch (e: any) {
    const explicit = !!(opts.token || opts.apiKey);
    if (opts._retried || explicit || !isAuthFailure(String(e?.message || ''))) throw e;
    if (!(await refreshActiveToken(opts))) throw e;
    console.warn('[oneshot] auth failure — token refreshed, retrying once');
    return runOnce(prompt, { ...opts, _retried: true });
  }
}

function runOnce(prompt: string, opts: OneShotOptions): Promise<string> {
  const bin = claudeBin();
  const args = ['-p', '--permission-mode', opts.tools === 'all' ? 'bypassPermissions' : 'dontAsk', '--output-format', 'json'];
  args.push('--model', opts.model || 'sonnet');
  if (opts.tools !== 'all') args.push('--strict-mcp-config', '--tools', opts.tools ? 'Read,Grep,Glob' : '', ...(opts.addDirs || []).flatMap((d) => ['--add-dir', d]));
  if (opts.mcpServers) args.push('--mcp-config', JSON.stringify({ mcpServers: opts.mcpServers }), '--strict-mcp-config');
  for (const d of opts.pluginDirs || []) args.push('--plugin-dir', d);
  if (opts.plain) args.push('--system-prompt', opts.plain, '--no-session-persistence');
  if (opts.sandboxed) args.push(...opts.sandboxed.claudeArgs);
  return new Promise((resolve, reject) => {
    const built = { bin, args, env: { ...runEnv(opts), ...accountEnv(opts), ...(opts.plain ? { CLAUDE_CODE_SAFE_MODE: '1' } : {}) }, cwd: runCwd(opts) };
    const run = opts.sandboxed ? opts.sandboxed.launch(built) : built;
    const child = spawn(run.bin, run.args, { cwd: run.cwd, env: run.env, stdio: ['pipe', 'pipe', 'pipe'] });
    supervise(child, opts.tag || 'oneshot');
    let out = '';
    let err = '';
    child.stdin.on('error', () => {}); // it exited before it read everything: 'close' says why
    child.stdin.end(prompt); // not an argument: Linux refuses one over 128 KB
    child.stdout.setEncoding('utf8'); // a letter of two bytes may be cut between two chunks
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-STDERR_CAP); });
    // killTree, not child.kill: a one-shot run has its own MCP/tool children.
    const guard = setTimeout(() => killTree(child.pid), opts.timeoutMs || 3 * 60 * 1000);
    child.on('error', (e) => { clearTimeout(guard); reject(e); });
    child.on('close', (code) => {
      clearTimeout(guard);
      if (code) {
        // The interesting failures here (no credentials, quota, etc.) exit 1
        // with EMPTY stderr — `claude`'s own error ("Not logged in · Please
        // run /login") lands in the --output-format json envelope on STDOUT
        // (`is_error:true`, `.result`), not stderr. Surface that first; fall
        // back to stderr, then a bare exit code, and always log everything
        // captured (not just a truncated snippet) so this failure mode is
        // diagnosable instead of a bare "claude exited 1".
        let reason = '';
        try {
          const env = JSON.parse(out);
          if (env && env.is_error && typeof env.result === 'string') reason = env.result;
        } catch { /* not the envelope */ }
        if (!reason) reason = err.trim();
        console.error(`[oneshot] claude exited ${code}${reason ? ': ' + reason : ''}\nstdout:\n${out}\nstderr:\n${err}`);
        return reject(new Error(`claude exited ${code}${reason ? ': ' + reason.slice(0, 500) : ''}`));
      }
      // --output-format json wraps the run; the final text is in .result.
      let text = out;
      try {
        const env = JSON.parse(out);
        if (env && typeof env.result === 'string') text = env.result;
        const u = env?.usage;
        if (u) opts.onUsage?.({ input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output: u.output_tokens || 0, costUsd: Number(env.total_cost_usd) || 0 });
      } catch { /* not the envelope — treat stdout as the text */ }
      resolve(text);
    });
  });
}

// ---- codex ------------------------------------------------------------------

const CODEX_MODEL_RE = /^(?:gpt|codex|o[0-9])[a-zA-Z0-9._-]*$/;
const tstr = (v: unknown): string => JSON.stringify(String(v ?? ''));
const tkey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tstr(k));

// Codex has no "no tools" switch: for a text job its tool features go off one by one (here and not as --disable, where
// an unknown feature is an error), and an untrusted cwd keeps a planted .codex/config.toml from starting MCP servers.
// `apply_patch` cannot be turned off; the read-only mode refuses its writes (no OS sandbox needed for that).
const CODEX_TOOLS = ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'goals', 'multi_agent', 'image_generation', 'browser_use', 'computer_use'];
/** A restricted session: no connectors or plugins of the signed-in account — those calls would skip the MCP gateway. */
const CODEX_CONNECTORS = ['apps', 'plugins', 'remote_plugin'];
export const CODEX_GATEWAY_ONLY = ['[features]', ...CODEX_CONNECTORS.map((f) => `${f} = false`), ''];

// `gateway`: a restricted session's run. Its policy hook is ours and stays on, in a text job too.
function codexConfig(cwd: string, servers: Record<string, any> = {}, { text = false, gateway = false } = {}): string {
  const off = [...new Set([...(text ? CODEX_TOOLS.filter((f) => !(gateway && f === 'hooks')) : []), ...(gateway ? CODEX_CONNECTORS : [])])];
  const out = [
    ...(text ? ['web_search = "disabled"'] : []),
    ...(off.length ? ['[features]', ...off.map((f) => `${f} = false`)] : []),
    `[projects.${tstr(cwd)}]`, `trust_level = "${text ? 'untrusted' : 'trusted'}"`, '',
  ];
  for (const [name, sv] of Object.entries(servers)) {
    if (gateway && typeof sv?.url === 'string') out.push(`[mcp_servers.${tkey(name)}]`, `url = ${tstr(sv.url)}`, `bearer_token_env_var = ${tstr(sv.bearerEnv)}`, '');
    if (!sv || typeof sv.command !== 'string') continue;
    out.push(`[mcp_servers.${tkey(name)}]`, `command = ${tstr(sv.command)}`, `args = [${(sv.args || []).map(tstr).join(', ')}]`, '');
    if (sv.env && typeof sv.env === 'object') {
      out.push(`[mcp_servers.${tkey(name)}.env]`);
      for (const [k, v] of Object.entries(sv.env)) out.push(`${tkey(k)} = ${tstr(v)}`);
      out.push('');
    }
  }
  return out.join('\n') + '\n';
}

// Scratch $CODEX_HOME under $ARIGAMI_DIR (codex warns about PATH aliases for a home under /tmp).
function scratchCodexHome(tag: string, sandboxed = false): string {
  // a sandbox mounts a codex home from $ARIGAMI_DIR/codex only (lib/sandbox.ts planMounts)
  const root = path.join(cfg.configDir || os.homedir(), sandboxed ? 'codex' : 'oneshot-codex');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `${tag.replace(/[^\w-]/g, '_')}-`));
}

async function runCodexOnce(prompt: string, opts: OneShotOptions): Promise<string> {
  const authSrc = codexAuthPathFor(opts.account ?? null);
  if (!authSrc) throw new Error('codex: no Codex account is connected');
  const cwd = runCwd(opts);
  const home = scratchCodexHome(opts.tag || 'oneshot', !!opts.sandboxed);
  try {
    fs.symlinkSync(authSrc, path.join(home, 'auth.json'));
    fs.writeFileSync(path.join(home, 'config.toml'), codexConfig(cwd, opts.mcpServers, { text: !opts.tools, gateway: !!opts.sandboxed }));
    if (opts.sandboxed) fs.writeFileSync(path.join(home, 'hooks.json'), opts.sandboxed.codexHooks);
    const outFile = path.join(home, 'last-message.txt');
    // OPEN: codex reads files only through its shell, so a 'read' job keeps it — sandboxed only where codex's sandbox starts.
    const readOnly = !opts.tools || (opts.tools === 'read' && readCodexSandbox()?.available);
    const sandbox = readOnly ? ['-s', 'read-only'] : ['--dangerously-bypass-approvals-and-sandbox'];
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', ...sandbox, ...(opts.sandboxed ? ['--dangerously-bypass-hook-trust'] : ['-o', outFile])]; // sandboxed: the final message comes back on stdout
    if (opts.model && CODEX_MODEL_RE.test(opts.model)) args.push('-m', opts.model);
    args.push('-c', `model_reasoning_effort=${JSON.stringify(opts.effort || 'low')}`);
    if (opts.json) {
      const schema = path.join(home, 'schema.json');
      fs.writeFileSync(schema, JSON.stringify(opts.json));
      args.push('--output-schema', schema);
    }
    args.push('-');
    let out = '';
    await new Promise<void>((resolve, reject) => {
      const built = { bin: process.env.ARIGAMI_CODEX_BIN || 'codex', args, cwd, env: { ...runEnv(opts), CODEX_HOME: home } };
      const run = opts.sandboxed ? opts.sandboxed.launch(built) : built;
      const child = spawn(run.bin, run.args, { cwd: run.cwd, env: run.env, stdio: ['pipe', 'pipe', 'pipe'] });
      supervise(child, opts.tag || 'oneshot');
      let err = '';
      const keep = (d: any) => { err = (err + d).slice(-STDERR_CAP); };
      child.stdout.on('data', opts.sandboxed ? (d) => { out += d; } : keep);
      child.stderr.on('data', keep);
      child.stdin.on('error', () => {});
      child.stdin.end(prompt); // EOF starts the turn; an open stdin hangs codex
      const guard = setTimeout(() => killTree(child.pid), opts.timeoutMs || 3 * 60 * 1000);
      child.on('error', (e) => { clearTimeout(guard); reject(e); });
      child.on('close', (c) => {
        clearTimeout(guard);
        if (c) {
          console.error(`[oneshot] codex exited ${c}\n${err}`);
          const line = err.trim().split('\n').filter((l) => /error/i.test(l)).pop() || err.trim().split('\n').pop() || '';
          return reject(new Error(`codex exited ${c}${line ? ': ' + line.slice(0, 500) : ''}`));
        }
        const used = [...err.matchAll(/^tokens used\s*\n\s*([\d,]+)\s*$/gm)].pop(); // its last words; the prompt, repeated above them, may say the same
        if (used) opts.onUsage?.({ input: Number(used[1].replaceAll(',', '')), output: 0 });
        resolve();
      });
    });
    if (opts.sandboxed) return out.trim();
    return fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// ---- gemini -----------------------------------------------------------------

// One argv string tops out at 128 KB on Linux; a longer prompt goes through a scratch file.
const AGY_ARG_MAX = 100_000;

async function runGeminiOnce(prompt: string, opts: OneShotOptions): Promise<string> {
  const bin = requireAgy();
  if (!agyLoggedIn()) throw new Error(`gemini: ${AGY_SIGNED_OUT}`);
  const cwd = runCwd(opts);
  const { OPENAI_API_KEY, CODEX_HOME, ...env } = runEnv(opts); // OPEN: agy has no proven way to run without its tools
  // No gemini model named (or another engine's alias): a utility runs on the cheap family, not the account's default.
  const model = agyPrintModel(opts.model, opts.effort) || utilityModel((await import('../gemini-acp.js')).geminiModels());
  // Print mode takes neither MCP servers nor another gemini home — such a run goes over ACP, like a session does.
  if ((opts.mcpServers && Object.keys(opts.mcpServers).length) || geminiHomeOverride() || opts.denyTools) {
    const { acpOnce } = await import('../gemini-acp.js');
    const mcpServers = acpMcpServers(opts.mcpServers || {}, { ARIGAMI_TOKEN: String(env.ARIGAMI_TOKEN || '') }, opts.env || {});
    return acpOnce({ cwd, env, timeoutMs: opts.timeoutMs, tag: opts.tag || 'oneshot', denyTools: opts.denyTools }, async (c) => {
      const r = await c.rpc('session/new', { cwd, mcpServers });
      const sessionId = r.result?.sessionId;
      if (r.error || !sessionId) throw new Error(`gemini: ${r.error?.message || 'no session'}`);
      if (model) await c.rpc('session/set_model', { sessionId, modelId: model });
      let text = '';
      c.onUpdate((u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') text += u.content.text;
        else if (u.sessionUpdate === 'tool_call') text = ''; // keep the final message only
      });
      const done = await c.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
      if (done.error) throw new Error(`gemini: ${done.error.message}`);
      const u = done.result?.usage;
      if (u) opts.onUsage?.({ input: u.inputTokens || 0, output: (u.outputTokens || 0) + (u.thoughtTokens || 0) });
      return text;
    });
  }
  let scratchFile: string | null = null;
  let arg = prompt;
  if (Buffer.byteLength(prompt) > AGY_ARG_MAX) {
    const root = path.join(cfg.configDir || os.homedir(), 'oneshot-gemini');
    fs.mkdirSync(root, { recursive: true });
    scratchFile = path.join(fs.mkdtempSync(path.join(root, `${(opts.tag || 'oneshot').replace(/[^\w-]/g, '_')}-`)), 'prompt.md');
    fs.writeFileSync(scratchFile, prompt);
    arg = `Read the file ${scratchFile} — it is your full prompt. Follow it exactly and reply with nothing but what it asks for.`;
  }
  const args = ['--output-format', 'json', '--dangerously-skip-permissions', ...(model ? ['--model', model] : []), `-p=${arg}`];
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      supervise(child, opts.tag || 'oneshot');
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err = (err + d).slice(-STDERR_CAP); });
      const guard = setTimeout(() => killTree(child.pid), opts.timeoutMs || 3 * 60 * 1000);
      child.on('error', (e) => { clearTimeout(guard); reject(e); });
      child.on('close', (code) => {
        clearTimeout(guard);
        try {
          const text = parseAgyPrint(out);
          if (code) throw new Error(err.trim().split('\n')[0] || `exit ${code}`);
          resolve(text);
        } catch (e) {
          console.error(`[oneshot] agy exited ${code}: ${(e as Error).message}\n${err}`);
          reject(new Error(`agy exited ${code}: ${(e as Error).message.slice(0, 500)}`));
        }
      });
    });
  } finally {
    if (scratchFile) fs.rmSync(path.dirname(scratchFile), { recursive: true, force: true });
  }
}

// ---- engine routing ---------------------------------------------------------

const ready = (e: OneShotEngine): boolean => (e === 'gemini' ? geminiReady() : hasCredentials(e));

/** Engine for a host-level utility: the default engine when it is signed in, else the first one that is. */
export function hostEngine(): OneShotEngine {
  const d = defaultEngine();
  try {
    if (!ready(d)) return (['claude', 'codex', 'gemini'] as const).find((e) => e !== d && ready(e)) || d;
  } catch { /* accounts not loaded */ }
  return d;
}

/** Engine for a utility about a session: the session's own engine. */
export function sessionEngine(s: { engine?: string | null } | null | undefined): OneShotEngine {
  return s?.engine === 'codex' || s?.engine === 'gemini' ? s.engine : 'claude';
}
