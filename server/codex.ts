// The OpenAI Codex CLI as arigami's second agent-engine — the `codex` half of
// server/lib/engine-driver.ts (claude.js is the first half). Verified against
// codex-cli 0.153.4 on this host; every claim below that says "measured" is
// backed by a real run whose raw JSONL sits in test/fixtures/codex-stream/.
//
// The two things that make this driver look different from claude's:
//
// 1. ONE PROCESS PER TURN. `codex exec` is not a long-lived stdin/stdout
//    conversation like `claude -p --input-format stream-json`. It reads ONE
//    prompt (we pass `-` so the prompt comes from stdin), runs one turn, and
//    exits 0. The next turn is a fresh `codex exec resume <thread_id>` against
//    the same $CODEX_HOME. That fits arigami's existing lifecycle unchanged:
//    the process exits → the close handler marks the session idle → the next
//    sendMessage() calls ensureRunning() which spawns again with resume=true,
//    because s.claude.sessionId (the thread id) is set. Nothing in claude.js's
//    spawn path had to learn about it.
//    Consequence: stdin is at EOF for the whole turn. See writeMessage() for
//    what happens to a message that arrives mid-turn.
//
// 2. THE THREAD ID IS OBSERVED, NOT ASSIGNED. Codex mints its own id and
//    announces it on `thread.started`; there is no `--session-id`. Hence
//    sessionId.mode === 'observed' and the store-on-first-event in handleEvent.
//
// Everything else — the chat log, the bus, personas, memory bootstrap, Simple
// mode, worktrees, the cockpit — is engine-agnostic and needed no change: this
// file only has to end up calling appendChat() with the same seven kinds.
//
// KNOWN LIMITS, stated rather than papered over:
//   - No live approval channel. `codex exec` has no `--permission-prompt-tool`
//     equivalent, so permissions.kind is 'none' and the process runs with
//     --dangerously-bypass-approvals-and-sandbox (also FORCED here: codex's own
//     bubblewrap sandbox cannot start on this box — `bwrap: loopback: Failed
//     RTM_NEWADDR`). Isolation comes from the session's worktree, as it already
//     did for claude's bypassPermissions.
//   - A3 allowlists: enforced by the same PreToolUse hook as claude, via $CODEX_HOME/hooks.json
//     + --dangerously-bypass-hook-trust (without the flag codex skips hooks silently — measured).
//   - Remote (url) MCP servers load only with a Codex-side grant (`codex mcp login`, P2-4); Claude's grants are not usable here.
//   - Quota recovery (P2-6) is codex-recovery.ts: rateLimits-confirmed account rotation, then cfg.codexModelChain.
//     LADDER1's compaction was actually TRIED (not just assumed absent): five
//     live turns with model_auto_compact_token_limit=3000 (both scope values)
//     and --enable context_management grew one thread to 41,474 tokens with
//     zero compaction. The RPC that actually triggers it, thread/compact/start,
//     only exists on the app-server surface — exec's one-process-per-turn shape
//     has no live process between turns to run a watcher even if the core has
//     one. See ENGINES.md limit 5.
//   - `item.type: 'reasoning'` was never observed in any live run, including a
//     dedicated retry with gpt-5.6-terra + model_reasoning_effort=high +
//     model_reasoning_summary=detailed (test/fixtures/codex-stream/
//     reasoning-test-*.jsonl) — usage.reasoning_output_tokens was >0 on that
//     run, so the model reasoned, it just never left the stream. Handled
//     defensively, still not verified. See ENGINES.md limit 6.
//   - The turn's limit text is a regex guess (lib/codex-quota.ts); the rateLimits read is what confirms it. See ENGINES.md limit 6b.

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { HOME } from './lib/platform.js';
import { bunExec } from './lib/bun-exec.js';
import { cfg, getSession, setClaude, untildify } from './state.js';
import { auth } from './auth.js';
import { HOST_MARK } from './lib/session-procs.js';
import { CODEX_GATEWAY_ONLY } from './lib/oneshot.js';
import { gatewayEnabled, codexEntry, COMPOSIO_SERVER } from './lib/mcp-gateway.js';
import { composioKey } from './lib/composio-mcp.js';
import * as hostGrants from './lib/mcp-grants.js';
import * as sessionMcp from './lib/session-mcp.js';
import * as scratch from './lib/scratch.js';
import { pickDriver } from './lib/screen-driver.js';
import { registerEngine } from './lib/engine-driver.js';
import type { EngineDriver } from './lib/engine-driver.js';
import type { Session } from './state.js';
import { SKILLS_DIR, USER_SKILLS_DIR } from './skills.js';
import { docsDir } from './lib/resource-root.js';
import * as extensions from './extensions.js';
import { hostMcpServers, ownerStdioServers } from './lib/mcp-servers.js';
import { codexServersFor, codexCredentialsFile, codexMcpHome, GLOBAL } from './mcp-connections.js';
import { looksLikeCodexLimit, setCodexCatalogSource, setCodexWindowSource } from './lib/codex-quota.js';
import { askToSignIn, codexSignedOut, signedOutError } from './engine-signin.js';
import { codexRealHome, codexAuthPathFor, codexHomeOfAccount, getActiveId } from './accounts.js';
import { isRestrictive, hookSettings, serverReachable } from './agent-policy.js';
import { policyForSession, spawnEnvFor } from './session-profile.js';
import * as sandbox from './lib/sandbox.js';
import { safeOpenRead } from './lib/safe-fs.js';
import { bunExecShell } from './lib/bun-exec.js';
import { hasMods } from './mods.js';
import { expirePendingPermissions, expirePendingScreenRequests } from './api.js';
import {
  appendChat,
  composeTurnText,
  describeAttachment,
  noteMcpResult,
  updateUsage,
  noteTurnUsage,
  recordTurn,
  ensureRunning,
  isRunning,
} from './claude.js';

// ---- the CLI --------------------------------------------------------------

/** The codex binary. Overridable for tests / a non-PATH install. */
function codexBin(): string {
  return process.env.ARIGAMI_CODEX_BIN || 'codex';
}

let versionCache: { at: number; value: string | null } | null = null;
/** `codex --version` → "0.153.4", cached per host process (a failed probe retries after a minute); `force` re-probes (after an update). */
export async function codexVersion(force = false): Promise<string | null> {
  if (!force && versionCache && (versionCache.value || Date.now() - versionCache.at < 60_000)) return versionCache.value;
  const value = await new Promise<string | null>((resolve) =>
    execFile(codexBin(), ['--version'], { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout).match(/\d+\.\d+\.\d+\S*/)?.[0] || null))
  );
  versionCache = { at: Date.now(), value };
  return value;
}

/**
 * The machine's own codex home (~/.codex) — where `codex login` on the host put
 * auth.json and where codex keeps models_cache.json. Every session gets its OWN
 * $CODEX_HOME (thread history + generated config must not be shared) and
 * symlinks auth.json to the login of the ACCOUNT it is pinned to
 * (accounts.js codexAuthPathFor): the machine login for a `codex-home`
 * account, a codex-accounts/<id>/ directory for a chatgpt / api-key one.
 */
const realCodexHome = codexRealHome;

/** $CODEX_HOME for one session. Persistent: `codex exec resume` reads the thread history from it. */
export function codexHomeFor(sessionId: string): string {
  return path.join(cfg.configDir!, 'codex', sessionId);
}

// Codex gives up on an MCP tool call after `tool_timeout_sec` and reports it as
// a failed tool result. arigami's blocking host tools (request_screen,
// permission_prompt) wait on a HUMAN, for minutes — measured live: with 15s a
// request_screen died after exactly 15.1s; with 180s a real human answered at
// 38.35s and the call went through. So this is deliberately pinned to the
// host's own SCREEN_REQUEST_TIMEOUT_MS (server/api.ts, 30 minutes): the engine
// must not give up before the card the human is looking at does.
// The knob exists mainly so the give-up path above can be exercised for real
// (a 15s timeout reproduces in seconds what 1800s would take half an hour to
// show); lowering it in production trades human response time for nothing.
const TOOL_TIMEOUT_SEC = Number(process.env.ARIGAMI_CODEX_TOOL_TIMEOUT_SEC) || 30 * 60;
const STARTUP_TIMEOUT_SEC = 20;

// Codex silently falls back to its default model when `-m` names something it
// doesn't know (measured — no error, no warning), so a claude alias leaking in
// from a session's modelChoice would look like it worked. Only pass through
// names that plausibly belong to codex.
const CODEX_MODEL_RE = /^(?:gpt|codex|o[0-9])[a-zA-Z0-9._-]*$/;
// The rungs codex is known to take when no catalog is at hand; a rung the
// engine's own catalog lists passes too (isCodexEffort), so a newer CLI's
// ladder needs no edit here. Anything else is dropped and the turn runs at the
// model's default. `ultra` is gpt-5.6-terra's top rung; claude has no equivalent.
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** A reasoning level codex takes: one of the known rungs, or any rung the engine's own catalog lists (a newer CLI's). */
function isCodexEffort(effort: string | null | undefined, catalog: Array<{ efforts: string[] }> = knownCatalog(catalogHome())): boolean {
  if (!effort || !EFFORT_RE.test(effort)) return false;
  return EFFORTS.has(effort) || catalog.some((m) => m.efforts.includes(effort));
}

/** Pure: the levels a codex model accepts — its catalog ladder, else every level codex knows. */
export function codexEffortLevels(model: string | null | undefined, catalog: Array<{ id: string; efforts: string[] }>): string[] {
  const row = model ? catalog.find((m) => m.id === model) : null;
  return row?.efforts.length ? row.efforts.filter((e) => EFFORT_RE.test(e)) : [...EFFORTS];
}

// ---- TOML -----------------------------------------------------------------

// TOML basic strings take the same escapes JSON does for everything we write
// here (paths, ids, tokens, urls) — no multi-line, no literal control chars.
const tstr = (v: unknown): string => JSON.stringify(String(v ?? ''));
const tarr = (v: unknown[]): string => `[${v.map(tstr).join(', ')}]`;
/** A dotted TOML table header segment: bare when it can be, quoted otherwise. */
const tkey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tstr(k));

// ---- per-session bookkeeping ----------------------------------------------

interface ItemState {
  /** the flat `mcp__<server>__<tool>` name, or the pseudo tool name for non-MCP items */
  name: string;
  /** MCP server this item belongs to, for the live health map */
  server: string | null;
  /** an arigami host tool: its call/result echo is suppressed, exactly as claude's is */
  host: boolean;
  /** the bare tool name for an mcp_tool_call (`request_screen`), for the give-up cleanup */
  tool: string | null;
}

interface CodexSessionState {
  items: Map<string, ItemState>;
  /** top-level `{type:"error"}` messages already surfaced this turn (they repeat) */
  errs: Set<string>;
  turnStartedAt: number;
  /** messages that arrived while stdin was already at EOF — see writeMessage() */
  carry: string[];
  /** the "remote MCP grants don't work here" note is worth saying once, not every turn */
  warnedRemote: boolean;
  /** this thread's rollout file under $CODEX_HOME/sessions (found once) */
  rollout?: string | null;
}

const sessions = new Map<string, CodexSessionState>();

function stateOf(id: string): CodexSessionState {
  let st = sessions.get(id);
  if (!st) {
    st = { items: new Map(), errs: new Set(), turnStartedAt: 0, carry: [], warnedRemote: false };
    sessions.set(id, st);
  }
  return st;
}

/** Puts a thread of one session into another session's $CODEX_HOME, where thread/fork looks for it. False = there is no such thread. */
export function copyThread(from: string, to: string, thread: string): boolean {
  const rollouts = path.join(codexHomeFor(from), 'sessions');
  try {
    const file = fs.readdirSync(rollouts, { recursive: true }).map(String).find((f) => f.endsWith(`-${thread}.jsonl`));
    if (!file) return false;
    const dest = path.join(codexHomeFor(to), 'sessions', file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(rollouts, file), dest); // host-only: both are Full sessions (server/rewind.ts)
    return true;
  } catch {
    return false;
  }
}

/**
 * A deleted session takes its $CODEX_HOME with it. That directory holds the
 * thread history `codex exec resume` reads, so it CANNOT be cleaned per turn —
 * but once the session is gone it is dead weight, and this host runs close to
 * full. Called from api.ts's DELETE handler, next to artifacts.removeSession().
 */
export function removeCodexSession(id: string): void {
  sessions.delete(id);
  try {
    fs.rmSync(codexHomeFor(id), { recursive: true, force: true });
  } catch (e) {
    console.error(`[codex] could not remove ${codexHomeFor(id)}: ${(e as Error).message}`);
  }
}

// ---- prepare(): $CODEX_HOME ------------------------------------------------

/** Point `link` at `target`, replacing whatever is there. Returns false if it couldn't. */
function linkDir(link: string, target: string): boolean {
  try {
    const st = fs.lstatSync(link);
    if (st.isSymbolicLink() && fs.readlinkSync(link) === target) return true;
    fs.rmSync(link, { recursive: true, force: true });
  } catch {
    /* nothing there — fall through and create it */
  }
  try {
    fs.symlinkSync(target, link); // host-only: the host's codex home is never mounted into a sandbox (restricted sessions get a copy)
    return true;
  } catch (e) {
    console.error(`[codex] could not link ${link} -> ${target}: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Skills, verbatim. Codex reads $CODEX_HOME/skills/<root>/<name>/SKILL.md and
 * derives the namespace from the ROOT DIRECTORY NAME — so a symlink called
 * `arigami` produces `arigami:<name>`, the exact package name personaBlock()
 * already promises the model. Measured: all 13 shipped skills load with zero
 * frontmatter warnings and `/arigami:explain-changes` runs end to end.
 *
 * The three roots mirror pluginDirArgs()'s three --plugin-dir entries, and get
 * the same namespaces claude gives them. Note codex has NO override-by-order
 * semantics: a name present in two roots is two separate skills, not a shadow.
 *
 * $CODEX_HOME/skills/.system is codex's OWN pack, deleted and rewritten on
 * every codex upgrade — nothing of ours may ever live under it. We also don't
 * link it in: arigami sessions have no use for imagegen/skill-creator, and
 * leaving it out keeps headroom under codex's skills context budget.
 */
function linkSkills(codexHome: string): void {
  const skillsRoot = path.join(codexHome, 'skills');
  fs.mkdirSync(skillsRoot, { recursive: true });
  linkDir(path.join(skillsRoot, 'arigami'), SKILLS_DIR);
  if (fs.existsSync(USER_SKILLS_DIR)) linkDir(path.join(skillsRoot, 'arigami-user'), USER_SKILLS_DIR);
  let extSkills = '';
  try {
    if (extensions.extPluginHasSkills()) extSkills = path.join(extensions.EXT_PLUGIN_DIR, 'skills');
  } catch {
    /* loader not ready — a session must still start */
  }
  if (extSkills && fs.existsSync(extSkills)) linkDir(path.join(skillsRoot, 'arigami-ext'), extSkills);
  else fs.rmSync(path.join(skillsRoot, 'arigami-ext'), { recursive: true, force: true });
}

/**
 * The MCP dict, as TOML. The host server, the enabled extensions' servers, the
 * host-managed external servers (lib/mcp-servers.ts), and (see below) the agent's own
 * remote grants — only written to $CODEX_HOME/config.toml instead of passed as
 * inline JSON on argv, because codex has no `--mcp-config`.
 *
 * The key is `mcp_servers` in snake_case. `mcpServers`, the spelling every
 * other tool uses, is IGNORED IN SILENCE — verified live: a config with
 * `[mcpServers.arigami]` produced no warning and no tools at all.
 */
function mcpTables(s: Session, st: CodexSessionState): string[] {
  // The MCP gateway (lib/mcp-gateway.ts): arigami + extensions are the host's
  // own HTTP endpoints, authenticated by $ARIGAMI_TOKEN — no process per session.
  const gw = gatewayEnabled();
  const servers: Record<string, any> = { arigami: gw ? codexEntry('arigami') : bunExec('host') };
  const slug = typeof s.metadata?.agent === 'string' && s.metadata.agent ? s.metadata.agent : null;
  try {
    const ext = extensions.extServersFor(slug ? `agent:${slug}` : 'global', s);
    for (const name of Object.keys(ext)) servers[name] = gw ? codexEntry(name) : ext[name];
  } catch {
    /* a broken extension must never stop a session from starting */
  }
  // Composio over the gateway once the host holds a key; it replaces a hand-installed stdio composio-mcp below.
  if (gw && composioKey()) servers[COMPOSIO_SERVER] = codexEntry(COMPOSIO_SERVER);
  // Remote grants the host holds (lib/mcp-grants.ts): the same login claude uses, through the gateway.
  if (gw) for (const g of hostGrants.grantsFor(slug ? `agent:${slug}` : GLOBAL)) servers[g.name] = codexEntry(g.name);
  // Host-managed external servers (composio-mcp) — claude gets them from ~/.claude.json.
  const external = new Set<string>();
  try {
    // a restricted session reaches the owner's stdio servers through the gateway
    if (s.profile) for (const name of Object.keys(ownerStdioServers())) servers[name] ??= codexEntry(name);
    else for (const [name, sv] of Object.entries(hostMcpServers())) {
      if (servers[name]) continue;
      servers[name] = sv;
      external.add(name);
    }
  } catch {
    /* unreadable mcp-servers.json — the session still starts */
  }
  // A3: a server the allowlist never touches is not loaded at all (claude's `--disallowedTools mcp__<server>`).
  // A3 + restricted run mode: the agent's allowlist and the session profile's layers (null for a Full session).
  const policy = policyForSession(s);
  for (const name of Object.keys(servers)) if (!serverReachable(policy, name)) delete servers[name];
  // P2-4: remote grants load only when Codex holds its own (`codex mcp login`, mcp-connections codexServersFor); Claude-only ones get a one-time note.
  let remote: { granted: Record<string, { url: string }>; claudeOnly: string[] } = { granted: {}, claudeOnly: [] };
  try {
    if (!s.profile) remote = codexServersFor(slug ? `agent:${slug}` : GLOBAL);
  } catch {
    /* no connections.json */
  }
  for (const [name, sv] of Object.entries(remote.granted)) {
    if (!servers[name] && serverReachable(policy, name)) servers[name] = sv;
  }
  if (remote.claudeOnly.length && !st.warnedRemote) {
    st.warnedRemote = true;
    appendChat(s.id, {
      kind: 'system',
      text:
        `⤷ These remote MCP servers are granted for Claude only, so this Codex session doesn't have them: ${remote.claudeOnly.join(', ')}. ` +
        'Run the connect-mcp skill from this session to authorize them for Codex.',
    });
  }

  const env: Record<string, string> = {
    ARIGAMI_SESSION_ID: s.id,
    // Ownership markers (session-procs.ts): every process this session starts
    // inherits them, detached or not, so deleting the session can find it.
    ARIGAMI_HOST_ID: HOST_MARK,
    ...scratch.envFor(s.id), // TMPDIR → ~/.arigami/scratch/<id>, removed with the session
    ARIGAMI_URL: cfg.hostBase!,
    ARIGAMI_PUBLIC_PATH: '/__host/',
    ARIGAMI_TOKEN: auth.tokenForSession(s.id),
    ARIGAMI_ENGINE: 'codex',
    ...(cfg.publicUrl ? { ARIGAMI_PUBLIC_URL: cfg.publicUrl } : {}),
    ...(s.profile ? { ARIGAMI_PROFILE: String(s.profile.name || 'restricted') } : {}),
  };

  // What this codex really loads (lib/session-mcp.ts reads it for the /mcp panel).
  sessionMcp.recordSpawn(
    s.id,
    Object.entries(servers).map(([name, sv]) => (remote.granted[name] === sv ? { name, via: 'codex-grant' as const, kind: 'grant' as const } : sessionMcp.classify(name, sv)))
  );
  const out: string[] = [];
  for (const [name, sv] of Object.entries(servers)) {
    const header = `[mcp_servers.${tkey(name)}]`;
    if (sv && typeof sv === 'object' && typeof (sv as any).url === 'string') {
      out.push(
        header,
        `url = ${tstr((sv as any).url)}`,
        // a gateway server: codex reads the session token from this env var
        ...((sv as any).bearerEnv ? [`bearer_token_env_var = ${tstr((sv as any).bearerEnv)}`] : []),
        `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
        ''
      );
      continue;
    }
    if (!sv || typeof (sv as any).command !== 'string') continue;
    out.push(
      header,
      `command = ${tstr((sv as any).command)}`,
      `args = ${tarr(Array.isArray((sv as any).args) ? (sv as any).args : [])}`,
      `startup_timeout_sec = ${STARTUP_TIMEOUT_SEC}`,
      `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`,
      ''
    );
    // The host server carries this session's identity; an extension server gets
    // whatever env it declared, plus the same identity so it can call back.
    const svEnv = { ...(external.has(name) ? {} : env), ...((sv as any).env && typeof (sv as any).env === 'object' ? (sv as any).env : {}) };
    out.push(`[mcp_servers.${tkey(name)}.env]`);
    for (const [k, v] of Object.entries(svEnv)) out.push(`${tkey(k)} = ${tstr(v)}`);
    out.push('');
  }
  return out;
}

/**
 * Everything a spawn needs that argv can't express: the per-session $CODEX_HOME
 * with its generated config.toml, the auth symlink, and the skill roots.
 * Re-run before EVERY spawn (which, for codex, means every turn) — it is
 * idempotent, and that is what makes a mid-session change to the extensions or
 * the user's skills take effect on the next turn instead of the next restart.
 */
/** A3: does the session's agent carry an allowlist? */
function restrictedAgentOf(s: Session): boolean {
  // A3 agent allowlist, or a restricted session profile (session-profile.ts) — both need the PreToolUse hook.
  return isRestrictive(policyForSession(s));
}

/** P2-4: `.credentials.json` → the host-wide codex MCP grant file; a real file codex left behind (a token refresh) is copied back first if newer. */
export function linkMcpCredentials(codexHome: string, { copyBack = true }: { copyBack?: boolean } = {}): void {
  const link = path.join(codexHome, '.credentials.json');
  const shared = codexCredentialsFile();
  try {
    const st = fs.lstatSync(link);
    // A RESTRICTED session's codex home never feeds the owner's store, whatever a file here claims (any mtime): it is
    // dropped and replaced by the link below, never copied: a session could otherwise replace the owner's stored logins.
    if (!copyBack && !st.isSymbolicLink()) fs.rmSync(link, { force: true, recursive: true }); // host-only: the host codex home
    else if (!st.isSymbolicLink() && st.isFile()) {
      let sharedMtime = 0;
      try { sharedMtime = fs.statSync(shared).mtimeMs; } catch { /* none yet */ }
      if (st.mtimeMs > sharedMtime) {
        fs.mkdirSync(codexMcpHome(), { recursive: true, mode: 0o700 });
        fs.copyFileSync(link, shared); // host-only: copies back only from the host's own codex home, which no sandbox can write
        fs.chmodSync(shared, 0o600); // host-only: the shared store
      }
    }
  } catch {
    /* nothing there yet */
  }
  if (fs.existsSync(shared)) linkDir(link, shared);
  else fs.rmSync(link, { force: true });
}

/** $CODEX_HOME/hooks.json — codex reads Claude Code's hooks shape verbatim. */
export const codexHooksFile = (codexHome: string): string => path.join(codexHome, 'hooks.json');

/** A codex session runs the policy hook for an A3 allowlist, or while an extension contributes a mod. */
export const needsPolicyHook = (s: Session): boolean => !!restrictedAgentOf(s) || hasMods();

function codexPrepare(s: Session, _opts: { resume: boolean }): void {
  const codexHome = codexHomeFor(s.id);
  fs.mkdirSync(codexHome, { recursive: true });

  // A3: the policy hook (mcp/policy-hook.js), rewritten per spawn; codexBuildSpawn adds the trust flag for the same sessions.
  // MODS: codex has none, so the extensions' mods run in the host (server/mods.ts) and this same hook is their
  // adapter — PreToolUse/PostToolUse carry tool.call across the tool run.
  if (needsPolicyHook(s)) fs.writeFileSync(codexHooksFile(codexHome), // host-only: host codex home
     hookSettings(bunExecShell('policy', hasMods() ? ['--mods'] : []), { post: hasMods() }) + '\n');
  else fs.rmSync(codexHooksFile(codexHome), { force: true });

  // One login, many sessions: auth.json stays where the ACCOUNT keeps it and
  // every per-session home symlinks to it. A copy would go stale the moment
  // codex refreshes the ChatGPT token. The session's pinned account wins; a
  // pin to a vanished account falls back to the active codex account.
  const authSrc = codexAuthPathFor(s.claude?.accountId);
  if (!authSrc) {
    throw signedOutError('no Codex account is connected — sign in with ChatGPT or paste an OpenAI API key');
  }
  linkDir(path.join(codexHome, 'auth.json'), authSrc);

  linkSkills(codexHome);
  linkMcpCredentials(codexHome, { copyBack: !s.profile });

  const st = stateOf(s.id);
  const cwd = untildify(s.cwd) || HOME;
  const lines = [
    '# generated by server/codex.ts — rewritten before every spawn, do not edit by hand',
    `# session ${s.id}`,
    '',
    // P2-4: MCP OAuth tokens live in the file linkMcpCredentials() points at, never the keyring.
    'mcp_oauth_credentials_store = "file"',
    '',
    // Without this codex asks whether the directory is trusted; the session's
    // worktree IS the sandbox boundary arigami already chose for it.
    `[projects.${tstr(cwd)}]`,
    'trust_level = "trusted"',
    '',
    ...(s.profile ? CODEX_GATEWAY_ONLY : []),
    ...mcpTables(s, st),
  ];
  fs.writeFileSync(path.join(codexHome, 'config.toml'), lines.join('\n') + '\n'); // host-only: host codex home
}

// ---- buildSpawn() ----------------------------------------------------------

/**
 * `--model` / reasoning effort, as argv. Effort is not a flag on codex — it is
 * the `model_reasoning_effort` config key — but `-c key=value` is accepted by
 * both `exec` and `exec resume`, so it can still be argv here and stay out of
 * the generated config (which would otherwise have to be rewritten per turn
 * just to change it).
 */
function codexModelArgs({ model, effort }: { model?: string | null; effort?: string | null } = {}): string[] {
  const out: string[] = [];
  if (model && CODEX_MODEL_RE.test(model)) out.push('-m', model);
  else if (model) console.warn(`[codex] ignoring model "${model}" — not a codex model name`);
  if (isCodexEffort(effort)) out.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
  else if (effort && effort !== 'default') console.warn(`[codex] ignoring effort "${effort}" — not a codex reasoning level`);
  return out;
}

/** File-based: everything MCP was written into config.toml by prepare(). */
function codexInjectMcp(_s: Session): string[] {
  return [];
}

function codexBuildSpawn(s: Session, { resume, sessionId }: { resume: boolean; sessionId: string | null }) {
  const common = [
    '--json',
    // Codex's own sandbox cannot start on this host (bwrap: loopback: Failed
    // RTM_NEWADDR), and arigami already isolates a session in its worktree and
    // grants claude bypassPermissions — same posture, different flag name.
    '--dangerously-bypass-approvals-and-sandbox',
    // A3: without this flag codex silently skips the hooks.json prepare() wrote (measured).
    ...(needsPolicyHook(s) ? ['--dangerously-bypass-hook-trust'] : []),
    // A session cwd is often a plain directory (~/repos, an artifact dir), not a repo.
    '--skip-git-repo-check',
    ...codexModelArgs({ model: s.claude?.modelChoice, effort: s.claude?.effort }),
    // `-` = read the prompt from stdin. writeMessage() writes the turn and
    // closes stdin; codex starts working on EOF. (Leaving stdin open with a
    // prompt on argv instead makes codex print "Reading additional input from
    // stdin..." and hang forever — measured.)
    '-',
  ];
  // `exec resume` takes no -C/--cd (verified against 0.153.4), so the working
  // directory comes from the spawn's own cwd for both forms — which is what
  // spawnProc passes to child_process.spawn anyway.
  const args = resume && sessionId ? ['exec', 'resume', sessionId, ...common] : ['exec', ...common];

  const cwd = untildify(s.cwd) || HOME;
  const screenHandle = pickDriver().peek(s.id);
  // Claude's account token has no meaning here and must not leak into a codex
  // process; codex authenticates purely through $CODEX_HOME/auth.json.
  const { CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ...rest } = process.env;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    CODEX_HOME: codexHomeFor(s.id),
    ARIGAMI_SESSION_ID: s.id,
    // Ownership markers (session-procs.ts): every process this session starts
    // inherits them, detached or not, so deleting the session can find it.
    ARIGAMI_HOST_ID: HOST_MARK,
    ...scratch.envFor(s.id), // TMPDIR → ~/.arigami/scratch/<id>, removed with the session
    ARIGAMI_URL: cfg.hostBase,
    ARIGAMI_PUBLIC_PATH: '/__host/',
    ...(cfg.publicUrl ? { ARIGAMI_PUBLIC_URL: cfg.publicUrl } : {}),
    ARIGAMI_TOKEN: auth.tokenForSession(s.id),
    ...(typeof s.metadata?.agent === 'string' && s.metadata.agent ? { ARIGAMI_AGENT: s.metadata.agent } : {}),
    ...(s.profile ? { ARIGAMI_PROFILE: String(s.profile.name || 'restricted') } : {}),
    ARIGAMI_SKILLS: SKILLS_DIR,
    ARIGAMI_DOCS: docsDir(), // host docs, absolute (server/lib/resource-root.ts)
    ARIGAMI_USER_SKILLS: USER_SKILLS_DIR,
    ...(s.metadata?.port ? { PORT: String(s.metadata.port) } : {}),
    ...(screenHandle?.display ? { DISPLAY: String(screenHandle.display) } : {}),
  };
  // Restricted run mode: an allowlisted env, none of the host's secrets. A Full session's env is this object, unchanged.
  return { bin: codexBin(), args, env: spawnEnvFor(s, env as Record<string, string | undefined>) as NodeJS.ProcessEnv, cwd };
}

// ---- writeMessage() --------------------------------------------------------

/**
 * One turn, written to stdin and then closed — the EOF is what starts codex.
 *
 * A message that arrives while a turn is already running finds stdin at EOF.
 * Claude just queues such a message on its live stdin; codex physically
 * cannot, and a write-after-end is a silent no-op in node (an async 'error'
 * event, not a throw), so it would LOSE the message. Instead it is carried
 * over and delivered as its own turn the moment this process exits — the user
 * already saw their bubble in the transcript, so re-delivering through
 * sendMessage() (which would append it a second time) is exactly what we don't
 * want here.
 */
function codexWriteMessage(proc: any, { text, attachments = [] }: { text: string; attachments?: any[] }): void {
  let txt = text || '';
  if (attachments.length) {
    // No inline images: codex only takes them as `-i` at spawn, and by now the
    // process is up. Every attachment is on disk with an absolute path, which
    // the model can read itself — that is what describeAttachment lists.
    const list = attachments.map(describeAttachment).join('\n');
    txt += (txt ? '\n\n' : '') + `📎 Attached ${attachments.length} file(s) — read them as needed:\n${list}`;
  }
  if (!txt) txt = '(empty message)';

  const st = stateOf(proc.id);
  if (proc.codexStdinDone || !proc.child.stdin || proc.child.stdin.writableEnded) {
    st.carry.push(txt);
    // The current process is what has to finish before a new turn can start.
    if (!proc.codexCarryHooked) {
      proc.codexCarryHooked = true;
      proc.child.once('close', () => setTimeout(() => deliverCarryOver(proc.id), 150));
    }
    return;
  }
  proc.codexStdinDone = true;
  try {
    proc.child.stdin.end(txt.endsWith('\n') ? txt : txt + '\n');
  } catch (e) {
    appendChat(proc.id, { kind: 'error', text: `codex: could not write the turn to stdin: ${(e as Error).message}` });
  }
}

/** Send everything that piled up while the last turn was running, as one new turn. */
function deliverCarryOver(id: string): void {
  const st = sessions.get(id);
  if (!st?.carry.length) return;
  if (isRunning(id)) return; // a newer process already picked the session up
  const text = st.carry.join('\n\n');
  st.carry = [];
  try {
    const p: any = ensureRunning(id); // spawns `codex exec resume <thread>`
    setClaude(id, { state: 'working' });
    codexWriteMessage(p, { text: composeTurnText(p, text) });
  } catch (e) {
    appendChat(id, {
      kind: 'error',
      text: `codex: a message sent during the previous turn could not be delivered: ${(e as Error).message}`,
    });
  }
}

// ---- handleEvent(): the codex stream → the seven normalized kinds ----------

const textOfContent = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((c: any) => (typeof c?.text === 'string' ? c.text : typeof c === 'string' ? c : JSON.stringify(c)))
      .join('\n');
  return content == null ? '' : JSON.stringify(content);
};

/**
 * Codex reports an MCP call as `{server, tool}` in two separate fields; every
 * A3 allowlist, every persona line and claude's whole `mcp__*` convention is
 * written against the FLAT name. Composing it here is what keeps one vocabulary
 * across both engines.
 */
const flatToolName = (server: string, tool: string): string =>
  `mcp__${String(server).replace(/[^A-Za-z0-9_-]/g, '_')}__${tool}`;

/** What kind of item this is, and how it should look in the transcript. */
function describeItem(item: any): ItemState {
  switch (item?.type) {
    case 'mcp_tool_call': {
      const server = String(item.server || '');
      const tool = String(item.tool || '');
      return { name: flatToolName(server, tool), server, host: server === 'arigami', tool };
    }
    case 'command_execution':
      // Named `Bash` on purpose: it is the same thing claude's Bash tool is, and
      // the cockpit already renders that name well.
      return { name: 'Bash', server: null, host: false, tool: null };
    case 'file_change':
      return { name: 'FileChange', server: null, host: false, tool: null };
    default:
      return { name: String(item?.type || 'item'), server: null, host: false, tool: null };
  }
}

/** The `input` bubble for a tool-use, per item type. */
function itemInput(item: any): unknown {
  switch (item?.type) {
    case 'mcp_tool_call':
      return item.arguments ?? {};
    case 'command_execution':
      return { command: item.command || '' };
    case 'file_change':
      return { changes: Array.isArray(item.changes) ? item.changes : [] };
    default:
      return item ?? {};
  }
}

/** The `content` / `isError` of a finished item, as a tool-result. */
function itemResult(item: any): { content: string; isError: boolean } {
  const failed = item?.status === 'failed' || !!item?.error;
  switch (item?.type) {
    case 'mcp_tool_call':
      // Codex has no `is_error` flag on the result — `status:"failed"` plus an
      // `error.message` is the whole signal (a tool timeout arrives this way:
      // "timed out awaiting tools/call after 15s").
      return failed
        ? { content: String(item.error?.message || 'tool call failed'), isError: true }
        : { content: textOfContent(item.result?.content ?? item.result ?? ''), isError: false };
    case 'command_execution': {
      const code = item.exit_code;
      return {
        content: String(item.aggregated_output ?? ''),
        isError: failed || (typeof code === 'number' && code !== 0),
      };
    }
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      // `--json` carries only {path, kind} per change, never the patch itself —
      // unlike claude's Edit tool_use, which carries the full new content.
      return { content: changes.map((c: any) => `${c.kind}: ${c.path}`).join('\n') || 'no changes', isError: failed };
    }
    default:
      return { content: JSON.stringify(item ?? {}), isError: failed };
  }
}

/**
 * A blocking arigami tool that codex GAVE UP on leaves the host still waiting:
 * the card in the cockpit stays live for SCREEN_REQUEST_TIMEOUT_MS (30 minutes)
 * with nobody behind it, because the host's timer knows nothing about codex's.
 * The generic close handler reaps this when the process exits — but a turn can
 * run for minutes after a tool gave up, and a card the model already stopped
 * waiting for must not keep asking the human to act. So close it here, the
 * moment the failed result lands.
 */
function reapGivenUpHostTool(id: string, tool: string | null): void {
  if (tool === 'request_screen') expirePendingScreenRequests(id, 'codex gave up on the tool call (tool_timeout_sec)');
  else if (tool === 'permission_prompt') expirePendingPermissions(id, 'codex gave up on the tool call (tool_timeout_sec)');
}

/** P2-6: a limit-looking error goes to codex-recovery.ts, which confirms it via account/rateLimits/read before noting or acting. */
/** The turn failed on the account's sign-in: the card replaces the raw error. */
function onSignedOutText(id: string, text: string): boolean {
  if (looksLikeCodexLimit(text) || !codexSignedOut(text)) return false;
  askToSignIn(id, { text }).catch(() => {});
  return true;
}

function onLimitText(id: string, text: string): void {
  if (!looksLikeCodexLimit(text)) return;
  import('./codex-recovery.js').then((m) => m.onCodexLimit(id, text)).catch(() => {});
}

function emitToolUse(id: string, item: any, st: CodexSessionState): ItemState {
  const meta = describeItem(item);
  st.items.set(String(item.id), meta);
  // arigami's own tools drive the UI directly (a status badge, an action card,
  // a tab) — echoing the raw call and its JSON result would show the same thing
  // twice, exactly as it would for claude, so both halves are suppressed.
  if (!meta.host) appendChat(id, { kind: 'tool-use', toolUseId: String(item.id), name: meta.name, input: itemInput(item) });
  return meta;
}

/** Codex's notice about OUR --dangerously-bypass-hook-trust flag (emitted twice per turn as `error` items) — expected, not a failure. */
export function isHookTrustNotice(msg: string): boolean {
  return /--dangerously-bypass-hook-trust/.test(msg);
}

function codexHandleEvent(id: string, raw: unknown): void {
  const j = raw as any;
  const st = stateOf(id);
  switch (j?.type) {
    case 'thread.started': {
      // The id is OBSERVED, not assigned: this is the only place arigami learns
      // which codex thread this session is, and storing it is what makes the
      // next turn a `codex exec resume` instead of a brand-new conversation.
      const threadId = codexDriver.sessionId.mode === 'observed' ? codexDriver.sessionId.from(j) : null;
      if (threadId) setClaude(id, { sessionId: threadId });
      st.items.clear();
      st.errs.clear();
      break;
    }
    case 'turn.started':
      st.turnStartedAt = Date.now();
      st.errs.clear();
      break;
    case 'item.started': {
      const item = j.item;
      if (!item?.id) break;
      // Emitted the moment the call starts, NOT when it finishes: a blocking
      // host tool can sit `in_progress` for minutes (measured: request_screen
      // opened at +11.9s, answered at +50.3s), and the cockpit must show the
      // call bubble while the human is being asked, not after.
      if (item.type === 'agent_message' || item.type === 'reasoning' || item.type === 'error') break;
      emitToolUse(id, item, st);
      break;
    }
    case 'item.completed': {
      const item = j.item;
      if (!item) break;
      switch (item.type) {
        case 'agent_message':
          if (item.text) appendChat(id, { kind: 'assistant-text', text: String(item.text) });
          break;
        case 'reasoning':
          // NOT VERIFIED: no live run ever produced a `reasoning` item, even
          // with model_reasoning_summary="detailed" and effort high (the usage
          // block did report reasoning_output_tokens > 0, so the model reasons —
          // it just isn't surfaced on the `exec --json` stream). Handled the
          // obvious way rather than left to fall through as JSON; treat this
          // branch as unproven until a fixture shows it.
          if (item.text || item.summary)
            appendChat(id, { kind: 'thinking', text: String(item.text || item.summary) });
          break;
        case 'error': {
          const msg = String(item.message || 'codex error');
          if (isHookTrustNotice(msg)) { console.warn(`[codex] ${id}: (expected) ${msg}`); break; }
          appendChat(id, { kind: 'error', text: msg, isError: true });
          break;
        }
        default: {
          // Codex packs the call AND its result into one `item.completed`; the
          // two are separate kinds here, so the started/completed pair is what
          // gets correlated — and an item we never saw start still has to
          // produce its call bubble before its result.
          const meta = st.items.get(String(item.id)) || emitToolUse(id, item, st);
          st.items.delete(String(item.id));
          const { content, isError } = itemResult(item);
          if (meta.server) noteMcpResult(id, meta.server, { content, is_error: isError });
          if (meta.host) {
            if (isError) reapGivenUpHostTool(id, meta.tool);
            break; // suppressed, like claude's mcp__arigami__* results
          }
          appendChat(id, { kind: 'tool-result', toolUseId: String(item.id), content, isError });
          break;
        }
      }
      break;
    }
    case 'turn.completed': {
      // turn.completed sums every request of the turn (ledger); the rollout's last request is the live context.
      const mapped = mapCodexUsage(j.usage);
      const seen = readRollout(id, st);
      const model = seen.model || getSession(id)?.claude?.modelChoice || null;
      if (model && getSession(id)?.claude?.model !== model) setClaude(id, { model });
      // The window codex reported for this request beats the catalog row.
      const catalog = [...(model && seen.window ? [{ id: model, contextWindow: seen.window }] : []), ...codexModels()];
      updateUsage(id, seen.last ? mapCodexUsage(seen.last) : mapped, catalog);
      noteTurnUsage(id, mapped);
      const durationMs = st.turnStartedAt ? Date.now() - st.turnStartedAt : undefined;
      setClaude(id, { state: 'idle' });
      // The turn's own text already landed as assistant-text; this event is the
      // footer (duration, tokens), so it carries no text of its own.
      appendChat(id, { kind: 'result', text: '', isError: false, durationMs });
      // codex reports no cost — null makes the ledger record tokens only.
      recordTurn(id, { duration_ms: durationMs, total_cost_usd: null });
      onTurnEnd(id);
      break;
    }
    case 'turn.failed': {
      const text = String(j.error?.message || 'codex turn failed');
      setClaude(id, { state: 'idle' });
      // A failing turn usually ends with the SAME message twice: once as the
      // last top-level `error` event and once as turn.failed's `error.message`
      // (verified on the 401 fixture). Say it once.
      if (onSignedOutText(id, text)) st.errs.add(text);
      if (!st.errs.has(text)) {
        st.errs.add(text);
        appendChat(id, { kind: 'error', text, isError: true });
        onLimitText(id, text);
      }
      // NOTE: the process still exits 0 on a failed turn (measured on a 401
      // run) — the exit code says nothing, only this event does.
      onTurnEnd(id);
      break;
    }
    case 'error': {
      // Top-level (not item-level) errors are transport chatter — a 401 run
      // produced ten near-identical "Reconnecting... N/5" lines. Surfacing each
      // one floods the transcript with something the human can't act on, and
      // the real failure arrives right after as `turn.failed`. So: drop the
      // retry noise, surface anything else once per turn.
      const msg = String(j.message || '');
      if (/^Reconnecting\.\.\./.test(msg)) {
        console.warn(`[codex] ${id}: ${msg}`);
        break;
      }
      if (isHookTrustNotice(msg)) { console.warn(`[codex] ${id}: (expected) ${msg}`); break; }
      if (!msg || st.errs.has(msg)) break;
      st.errs.add(msg);
      appendChat(id, { kind: 'error', text: msg, isError: true });
      onLimitText(id, msg);
      break;
    }
    default:
      break;
  }
}

/** Codex usage → claude field names; codex's input_tokens already includes the cached part. */
export function mapCodexUsage(u: any) {
  const cached = Number(u?.cached_input_tokens) || 0;
  return {
    input_tokens: Math.max(0, (Number(u?.input_tokens) || 0) - cached),
    output_tokens: Number(u?.output_tokens) || 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: Number(u?.cache_write_input_tokens) || 0,
  };
}

/** Pure: the last turn_context model and last request usage in a rollout .jsonl tail (exec --json names neither). */
export function parseRolloutTail(text: string): { model: string | null; last: any | null; window: number | null } {
  let model: string | null = null;
  let last: any = null;
  let window: number | null = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"')) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === 'turn_context' && typeof j.payload?.model === 'string') model = j.payload.model;
      else if (j.payload?.type === 'token_count' && j.payload.info?.last_token_usage) {
        last = j.payload.info.last_token_usage;
        window = Number(j.payload.info.model_context_window) || window;
      }
    } catch {
      /* the tail's first line is usually cut */
    }
  }
  return { model, last, window };
}

const ROLLOUT_CHUNK = 1 << 20;
const ROLLOUT_MAX_SCAN = 32 << 20;

/**
 * Where this session's codex writes its rollouts: its own CODEX_HOME — for a sandboxed (restricted) session that is the
 * copy the session itself can write (lib/sandbox.ts sandboxCodexHome), so everything read from it is untrusted.
 */
function rolloutRoot(id: string): string {
  const s = getSession(id);
  return path.join(s && sandbox.isSandboxed(s) ? sandbox.sandboxCodexHome(id) : codexHomeFor(id), 'sessions');
}

function readRollout(id: string, st: CodexSessionState): { model: string | null; last: any | null; window: number | null } {
  const thread = getSession(id)?.claude?.sessionId;
  if (!thread) return { model: null, last: null, window: null };
  if (!st.rollout || !st.rollout.endsWith(`-${thread}.jsonl`)) st.rollout = findRollout(rolloutRoot(id), thread);
  if (!st.rollout) return { model: null, last: null, window: null };
  return readRolloutFile(st.rollout);
}

/**
 * The model / last usage / window from a rollout file. Opened with safeOpenRead: no final symlink, never blocking — a
 * fifo planted at this path used to freeze the whole host — a regular file only. Exported for its test.
 */
export function readRolloutFile(file: string): { model: string | null; last: any | null; window: number | null } {
  try {
    const { fd, size } = safeOpenRead(file);
    try {
      // Walk back a chunk at a time: turn_context sits at the start of the turn, token_count near the end.
      let pos = size;
      let tail = Buffer.alloc(0);
      let seen: { model: string | null; last: any; window: number | null } = { model: null, last: null, window: null };
      while (pos > 0 && size - pos < ROLLOUT_MAX_SCAN) {
        const len = Math.min(pos, ROLLOUT_CHUNK);
        pos -= len;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, pos); // session-io: fd from safeOpenRead
        tail = Buffer.concat([buf, tail]);
        if (pos > 0 && !tail.subarray(0, len + 64).includes('"turn_context"')) continue;
        seen = parseRolloutTail(tail.toString('utf8'));
        if (seen.model) break;
      }
      return seen.model ? seen : parseRolloutTail(tail.toString('utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { model: null, last: null, window: null };
  }
}

function findRollout(dir: string, thread: string): string | null {
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(dir).isDirectory()) return null; // a link in place of a dir is never followed
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const hit = findRollout(p, thread);
      if (hit) return hit;
    } else if (e.name.endsWith(`-${thread}.jsonl`)) return p;
  }
  return null;
}

/** The bookkeeping claude does on its `result` event — kept identical on purpose. */
function onTurnEnd(id: string): void {
  import('./listeners.js').then((m) => m.onSessionIdle(id)).catch(() => {});
  // a restricted session's commits come back to its origin repo as refs/remotes/restricted/<id>/<branch>
  import('./lib/restricted-repo.js').then((m) => m.afterTurn(id)).catch(() => {});
  import('./host-control.js').then((m) => m.restarts.onSessionIdle()).catch(() => {});
  import('./claude.js')
    .then((m: any) => {
      try { m.kickAutoPlay(id); } catch { /* queued prompts are best-effort */ }
    })
    .catch(() => {});
}

// ---- the driver ------------------------------------------------------------

const codexDriver: EngineDriver = {
  id: 'codex',
  conversation: { resume: true, forkAt: null, replay: true }, // `codex exec` has no fork
  sandbox: true,
  prepare: codexPrepare,
  buildSpawn: codexBuildSpawn,
  handleEvent: codexHandleEvent,
  writeMessage: codexWriteMessage,
  // No handshake: codex has nothing to say before the first turn, and its stdin
  // IS the prompt — anything written here would be prepended to it. Its absence
  // also tells the generic path the process is usable the moment it spawns.
  interrupt: (proc: any) => {
    // stdin is already at EOF while a turn runs, so there is no protocol to
    // interrupt over. Signal the process; the close handler does the rest.
    try { proc.child.kill('SIGINT'); } catch { /* already gone */ }
  },
  sessionId: {
    mode: 'observed',
    from: (rawEvent: unknown) => {
      const j = rawEvent as any;
      return j?.type === 'thread.started' && typeof j.thread_id === 'string' ? j.thread_id : null;
    },
  },
  permissions: { kind: 'none' },
  injectMcp: codexInjectMcp,
  modelArgs: codexModelArgs,
  effortLevels: (s: Session) => codexEffortLevels(s.claude?.modelChoice, codexModels()),
};

registerEngine(codexDriver);
setCodexCatalogSource(() => codexModels().map((m) => m.id));
setCodexWindowSource(() => codexModels().map((m) => ({ id: m.id, contextWindow: m.contextWindow })));

// Exported for the tests, which drive the pure pieces against the recorded
// fixtures in test/fixtures/codex-stream/ without spawning anything.
export { codexDriver, codexPrepare, codexBuildSpawn, codexHandleEvent, codexModelArgs, flatToolName, mcpTables, TOOL_TIMEOUT_SEC };
// Shared with the app-server driver (server/codex-app.ts).
export { CODEX_MODEL_RE, EFFORTS, isCodexEffort, textOfContent, restrictedAgentOf, reapGivenUpHostTool, onSignedOutText, onLimitText, onTurnEnd };

/** One picker row for a Codex model — the catalog fields the cockpit needs. */
export type CodexModelRow = { id: string; name: string; desc: string; efforts: string[]; defaultEffort: string | null; contextWindow: number | null };

/**
 * Pure: the picker rows out of one `models_cache.json` — the server-pushed
 * catalog codex refreshes on its own schedule. Rows are keyed `slug`, ranked
 * by `priority` (lower first), and `visibility: "hide"` rows (gpt-reserve,
 * codex-auto-review) are internal and deliberately not offered. `efforts` is
 * the model's own `supported_reasoning_levels` in catalog order, which is why
 * the cockpit's effort ladder is per model (web/src/lib/engines.js).
 */
export function parseCodexModelsCache(raw: unknown): CodexModelRow[] {
  const rows: any[] = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.models) ? (raw as any).models : [];
  return rows
    .filter((m) => m && typeof (m.slug || m.id) === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
    .map((m) => ({
      id: String(m.slug || m.id),
      name: String(m.display_name || m.name || m.slug || m.id),
      desc: typeof m.description === 'string' ? m.description : '',
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((l: any) => (typeof l === 'string' ? l : l?.effort)).filter((e: any) => typeof e === 'string')
        : [],
      defaultEffort: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
      // The effective window codex itself enforces (rollout model_context_window = context_window × percent).
      contextWindow: Number(m.context_window) > 0 ? Math.round((Number(m.context_window) * (Number(m.effective_context_window_percent) || 100)) / 100) : null,
    }));
}

/** Pure: rows out of the engine's `model/list` (app-server) answer; hidden models dropped. */
export function parseCodexModelList(result: unknown): CodexModelRow[] {
  const rows: any[] = Array.isArray((result as any)?.data) ? (result as any).data : [];
  return rows
    .filter((m) => m && typeof (m.id || m.model) === 'string' && !m.hidden)
    .map((m) => ({
      id: String(m.id || m.model),
      name: String(m.displayName || m.id || m.model),
      desc: typeof m.description === 'string' ? m.description : '',
      efforts: Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map((e: any) => (typeof e === 'string' ? e : e?.reasoningEffort)).filter((e: any) => typeof e === 'string')
        : [],
      defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
      contextWindow: null,
    }));
}

const MODEL_LIST_TTL_MS = 5 * 60_000;
let liveModels: { home: string; rows: CodexModelRow[]; at: number } | null = null;
let modelsInflight: Promise<CodexModelRow[]> | null = null;
let lastModelsAttempt: { home: string; at: number } | null = null;

/** The codex home whose login decides the catalog: the active codex account, else the machine's ~/.codex. */
function catalogHome(): string {
  return codexHomeOfAccount(getActiveId('codex')) || realCodexHome();
}

/** The engine's own models_cache.json rows under `home` ([] when absent). */
function cachedCatalog(home: string): CodexModelRow[] {
  try {
    return parseCodexModelsCache(JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'))); // host-only: the account's codex home
  } catch {
    return [];
  }
}

/** What is known without asking the engine: the last live answer for `home`, else its cache, else the machine's. */
function knownCatalog(home: string): CodexModelRow[] {
  if (liveModels?.home === home) return liveModels.rows;
  const cached = cachedCatalog(home);
  if (cached.length || home === realCodexHome()) return cached;
  return cachedCatalog(realCodexHome());
}

/** Ask the engine for its model list now (`codex app-server` model/list); context windows merged from its cache. */
export function refreshCodexModels({ force = false }: { force?: boolean } = {}): Promise<CodexModelRow[]> {
  const home = catalogHome();
  if (!force && liveModels?.home === home && Date.now() - liveModels.at < MODEL_LIST_TTL_MS) return Promise.resolve(liveModels.rows);
  if (modelsInflight) return modelsInflight;
  // A failed ask is not retried for the TTL either — codexModels() is on every turn's path.
  if (!force && lastModelsAttempt?.home === home && Date.now() - lastModelsAttempt.at < MODEL_LIST_TTL_MS) return Promise.resolve(knownCatalog(home));
  lastModelsAttempt = { home, at: Date.now() };
  modelsInflight = import('./codex-account.js')
    .then((ca) => ca.appServerCall(home, [{ method: 'model/list', params: {} }]))
    .then((r) => {
      const rows = parseCodexModelList(r['model/list']?.result);
      if (!rows.length) return knownCatalog(home);
      const windows = new Map(cachedCatalog(home).map((m) => [m.id, m.contextWindow]));
      liveModels = { home, rows: rows.map((m) => ({ ...m, contextWindow: windows.get(m.id) ?? null })), at: Date.now() };
      return liveModels.rows;
    })
    .catch(() => knownCatalog(home))
    .finally(() => {
      modelsInflight = null;
    });
  return modelsInflight;
}

/**
 * The models codex offers, synchronously: the engine's last `model/list` answer
 * for the active login, else its models_cache.json while that call is in flight.
 * Never a hardcoded list — an unreachable engine yields [].
 */
export function codexModels(): CodexModelRow[] {
  const home = catalogHome();
  void refreshCodexModels();
  return knownCatalog(home);
}

// Deliberately NOT used: `codex queue --thread <id> --message <t>` exists and
// works (a queued message is consumed by the NEXT resume, no live daemon
// needed), but nothing wakes the thread on its own, so a queued message can sit
// unanswered indefinitely. writeMessage()'s carry-over delivers the same
// message as a real turn instead. Noted here so the next person doesn't
// rediscover `queue` and assume it is the missing piece.
