// The agent-engine seam: pickEngine(session) returns the EngineDriver for its process — same pattern as screen-driver.ts's pickDriver().
// Three engines register via registerEngine(): 'claude' (claude.js), 'codex' (codex.ts / codex-app.ts) and 'gemini' (gemini-acp.ts) — see docs/ENGINES.md.
// This file has zero imports from claude.js on purpose (registry pattern, not a direct import) so claude.js -> engine-driver.ts stays one-way, never a cycle.

import type { Session } from '../state.js';

export type EngineId = 'claude' | 'codex' | 'gemini';

/** [bin, args, env, cwd] for spawn() — pure data, buildSpawn never itself spawns. */
export interface BuiltSpawn {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/** claude assigns its own session id before spawn; codex only announces one on its first event. */
export type EngineSessionIdPolicy =
  | { mode: 'assigned'; assign: () => string }
  | { mode: 'observed'; from: (rawEvent: unknown) => string | null };

/** How a live tool call gets approved, if at all. */
export type EnginePermissions =
  | { kind: 'mcp-tool'; tool: string } // claude: mcp__arigami__permission_prompt
  | { kind: 'rpc-request' } // the engine asks over its own RPC (codex app-server, gemini ACP)
  | { kind: 'none' };

/** What an engine can do with a stored conversation, beyond running its next turn. */
export interface EngineConversation {
  /** Continues its own stored conversation in a new process. */
  resume: boolean;
  /** Copies a stored conversation up to one point and continues the copy. The value says which id names that point. */
  forkAt: 'message-uuid' | 'turn-id' | null;
  /** Starts a new conversation from a history that the host writes in front of the first message. */
  replay: boolean;
}

/** A point in a stored conversation, as `forkAt` names it. */
export interface ConversationPoint {
  conversation: string;
  point: string;
}

export interface EngineDriver {
  readonly id: EngineId;
  readonly conversation: EngineConversation;
  /** Declares that this engine runs inside the sandbox (lib/sandbox.ts). Absent = a restricted session on it is refused. */
  readonly sandbox?: true;
  /** Runs synchronously before spawn (codex writes $CODEX_HOME/config.toml here); claude's is a no-op. */
  prepare(session: Session, opts: { resume: boolean }): void;
  /** sessionId is already resolved by the caller; this only arranges it into argv. */
  buildSpawn(session: Session, opts: { resume: boolean; sessionId: string | null; fork?: ConversationPoint | null }): BuiltSpawn;
  /** One raw stdout event -> zero or more appendChat() calls plus engine-local bookkeeping; not a pure normalize() since claude's bookkeeping needs claude-shaped fields directly (see note below). */
  handleEvent(sessionId: string, rawEvent: unknown): void;
  /** Writes one already-composed turn (see composeTurnText in claude.js) to the process in the engine's wire format. */
  writeMessage(proc: unknown, msg: { text: string; attachments?: unknown[] }): void;
  /**
   * Anything the engine has to say on stdin the instant the process is up,
   * before any user turn. claude sends its `control_request/initialize`
   * handshake here (the reply is also the "proc is up" signal a restart waits
   * on — see restart()'s `restarting` state). Added because spawnProc() used to
   * write that claude-shaped JSON inline, in the engine-AGNOSTIC spawn path:
   * for codex, whose stdin IS the prompt (`codex exec -`), the same bytes would
   * be prepended to the user's first message.
   *
   * ABSENT (codex) means two things to the generic path: write nothing, and
   * treat the process as usable the moment it spawns — there is no reply to
   * wait for, so a session must not be left showing `restarting` forever.
   */
  handshake?(proc: unknown): void;
  /**
   * Stop the turn in flight without killing the session. claude has a real
   * protocol for it (`control_request/interrupt` on stdin); codex `exec` has
   * none — its stdin is already at EOF by the time a turn is running, so the
   * only interrupt is a signal to the process. Optional: an engine that
   * implements neither falls back to interrupt() in claude.js doing nothing.
   */
  interrupt?(proc: unknown): void;
  /** Model/effort changed on a live session: the engine applies it with no respawn (gemini). Absent = respawn with resume. */
  liveSettings?(sessionId: string): void;
  sessionId: EngineSessionIdPolicy;
  permissions: EnginePermissions;
  /** Extra argv so this session's process sees the shared MCP server dict (claude: --mcp-config inline JSON). */
  injectMcp(session: Session): string[];
  /** --model/--effort or the engine's equivalent. */
  modelArgs(opts: { model?: string | null; effort?: string | null }): string[];
  /** The effort levels this session's model accepts (validated by setEffort). */
  effortLevels(session: Session): string[];
}

// Codex-shape notes (handled in codex.ts handleEvent):
// Codex reports {server, tool} as separate fields, not a flat name — handleEvent has to compose mcp__<server>__<tool> itself.
// Codex's item.started/item.completed are two events sharing one item.id — handleEvent must correlate across calls, not assume 1 event = 1 tool call.

export const ENGINE_IDS: readonly EngineId[] = ['claude', 'codex', 'gemini'];

export function isEngineId(v: unknown): v is EngineId {
  return typeof v === 'string' && (ENGINE_IDS as readonly string[]).includes(v);
}

const registry = new Map<EngineId, EngineDriver>();

/** Each engine implementation calls this once at module load (claude.js and codex.ts, at the bottom of the file). */
export function registerEngine(driver: EngineDriver): void {
  registry.set(driver.id, driver);
}

/** Defaults to 'claude'; throws (does not silently fall back) for a named engine with no registered driver. */
export function pickEngine(session?: Pick<Session, 'engine'> | null): EngineDriver {
  const id: EngineId = (session?.engine as EngineId) || 'claude';
  const driver = registry.get(id);
  if (!driver) throw new Error(`engine not implemented: ${id}`);
  return driver;
}

/** The engine's declaration in one place. A restricted profile is enforced only inside the sandbox, so `sandbox` answers for it. */
export function engineCan(id: EngineId): EngineConversation & { restrictedProfile: boolean } {
  const driver = pickEngine({ engine: id });
  return { ...driver.conversation, restrictedProfile: driver.sandbox === true };
}
