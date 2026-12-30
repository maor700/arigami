import fs from 'node:fs';
import { auth } from './auth.js';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { broadcast as busBroadcast, emitLocal, subscribe } from './bus.js';
import { ladderBadge, DEFAULT_THRESHOLDS } from './supervisor.js'; // pure — no cycle
import { sessionState, turnKind, type SessionState, type TurnOutcome, type ChatOutcome } from './session-state.js';
import { factsOf, forgetFacts } from './session-facts.js';
import { groupOf } from './own-states.js';
import * as sections from './sections.js';
import type { PanelCard, PanelCards } from './panel-cards.js';
import { prRefOf } from './lib/review-approval.js';
import { onSourceChange, statusesForWire, toStore, type SessionStatus, type StatusInput, type StoredStatus } from './session-statuses.js';
import { cfg, ensureConfigFile, defaultEngine } from './lib/config.js';
import { migrateFile, stamp, SchemaVersionError } from './lib/schema-version.js';
import { STATE_SCHEMA } from './lib/state-schemas.js';
import { listAccounts, pickSessionAccount } from './accounts.js';
import { providerForEngine, PROVIDER_IDS, PROVIDERS } from './lib/providers.js';
import { isEngineId } from './lib/engine-driver.js';
import type { EngineId } from './lib/engine-driver.js';
import * as funnel from './funnel.js';
import { forgetChatIndex } from './chat-index.js';
import { raiseCard, dropCard } from './lib/action-queue.js';
import type { Card, Cards } from './lib/action-queue.js';
import { fromHostRun, HELPER_KINDS, masterOf, sortHelpers, stopAll, withAsking, type Subagent } from './lib/subagents.js';

/** A helper's change shows on its session too (lib/subagents.ts): the session's list of helpers, and what it waits for. */
function broadcast(msg: { type: string; [k: string]: unknown }): void {
  busBroadcast(msg);
  if (msg.type !== 'session-updated') return;
  const master = (msg.session as Session | undefined)?.subagentOf;
  const p = typeof master === 'string' ? db.sessions.get(master) : null;
  if (p) busBroadcast({ type: 'session-updated', session: toWireSession(p) });
}

export { cfg, ensureConfigFile };

// A function, not a module-load-time const: `bun test` runs every file in one
// process, so whichever file imports this module first would otherwise freeze
// this path for the whole run — see test/_isolate.js's header for the class of
// bug that causes. Re-reading the env on every call costs nothing (env is
// static for the lifetime of a real process) and makes each test's own
// ARIGAMI_STATE_FILE win regardless of import order.
const stateFile = (): string => process.env.ARIGAMI_STATE_FILE || cfg.stateFile;
export const CHAT_DIR =
  process.env.ARIGAMI_CHAT_DIR || cfg.chatDir;

export const nano = (): string =>
  randomBytes(8).toString('base64url').replace(/[-_]/g, () => 'x');

export const untildify = (p: string | null | undefined): string | null | undefined => {
  return p && p.startsWith('~')
    ? path.join(process.env.HOME || '', p.slice(1))
    : p;
};

// ---- Type Definitions ----

// One MCP server's live health verdict. Unlike capabilities.mcpServers (a
// snapshot the init event takes once per proc and never revisits), these are
// re-derived from real signals — the init event, live mcp__* tool results, and
// `claude mcp list` probes under the session's own account — and invalidated
// when the session's account switches (claude.ai connector grants are
// per-account, so a switch silently drops connections the old snapshot still
// reports as "connected").
interface McpServerHealth {
  status: string; // connected | pending | needs-auth | degraded | needs-reconnect | failed | unknown
  statusText?: string;
  at?: number; // when this verdict was recorded
  source?: string; // init | traffic | probe | spawn | stale
  // RES1: the supervisor took this server out of play for the session after it
  // stayed down — the model was told, and the session kept working without it.
  disabled?: boolean;
}

export interface ClaudeState {
  /** lib/session-mcp.ts: the MCP servers the engine was last spawned with */
  mcpLoaded?: { at: number; servers: Array<{ name: string; via: string; kind: string }> };
  sessionId: string | null;
  // The next process does not simply resume `sessionId` (server/rewind.ts). `conversation` + `point`: a copy of that
  // conversation up to the point. `conversation` alone: that conversation. Neither: a new one. Chat events after `uptoSeq`
  // go in front of the first message. Gone once the engine answered (claude.js appendChat).
  startsFrom?: { conversation?: string; point?: string; uptoSeq: number; filesMoved?: boolean } | null;
  state: string;
  permissionMode: string;
  modelChoice?: string | null; // user-picked `claude --model` arg (null = default)
  effort?: string | null; // user-picked `claude --effort` arg (null = default)
  accountId?: string | null; // account this session runs on (null = active account)
  model?: string; // model id reported by the running session (init event)
  // RES1 — the model ladder. `modelChain` overrides the host default for this
  // session (agent → config → supervisor.DEFAULT_MODEL_CHAIN); `modelRung` is
  // where we currently sit in it (0 = the top rung the human picked) and
  // `modelRestoreAt` is when the top rung's quota resets, so the supervisor can
  // climb back. See server/supervisor.ts + docs/RESILIENCE.md §2.
  modelChain?: string[] | null;
  modelRung?: number;
  modelRestoreAt?: string | null;
  modelDowngradedFrom?: string | null; // the rung we dropped from (for the receipt)
  // LADDER1 — what the last ladder move replayed: the full conversation, or a
  // compacted digest+tail on a FRESH conversation because the full one did not
  // fit the weaker rung's window (server/lib/ladder-replay.ts). The climb back
  // reads it to resume the original full history.
  ladderReplay?: {
    mode: 'full' | 'compact' | 'full-restore' | 'compact-restore';
    at: string;
    from: string;
    to: string;
    estTokens: number;
    targetWindow: number;
    originalSessionId?: string | null;
    compactSessionId?: string | null;
    tailTurns?: number;
    imagesStripped?: number;
    digest?: 'llm' | 'fallback';
  } | null;
  // LADDER1 — wire-only (toWireSession): the "running below its model" badge,
  // null on the top rung. Never persisted; derived by supervisor.ladderBadge.
  ladder?: {
    running: string;
    configured: string;
    resetAt: string | null;
    compacted: boolean;
  } | null;
  capabilities?: Record<string, unknown>;
  // Live MCP server health map — what the /mcp panel renders (see McpServerHealth).
  mcp?: { servers: Record<string, McpServerHealth>; checkedAt?: number | null } | null;
  // Live context-window usage, derived from each assistant message's token
  // accounting. Drives the "context %" indicator in TermControls/ContextModal.
  usage?: {
    ctxTokens: number;
    ctxWindow: number;
    ctxPct: number;
    breakdown: { cacheRead: number; cacheCreation: number; input: number; output: number };
  } | null;
  // The request_screen call currently blocking this session (see api.ts
  // handleScreenRequest). Lives on the session (not only in the chat log) so
  // the rail can badge "needs you" on sessions whose chat isn't loaded.
  screenRequest?: { requestId: string; reason?: string; shared?: boolean; at?: string } | null;
  // S1: an open request_setup card this session is blocked on (manual/ask mode).
  // `signIn`: the engine itself needs a sign-in. The agent is not blocked on the card, and the session can move to another engine.
  setupRequest?: { id: string; capability: string; at?: string; signIn?: boolean } | null;
  // Auto-compact threshold (% of the window, and the token count it resolved to).
  autoCompactPct?: number | null;
  autoCompactTokens?: number | null;
  // P3-3: codex app-server's last turn/diff/updated (the Changes tab reloads on `at`).
  turnDiff?: { at: number; additions: number; deletions: number } | null;
}

interface ReviewTarget {
  kind?: string;
  path?: string;
  lineLabel?: string;
  featureTitle?: string;
  line?: number;
  key?: string;
}

interface ReviewReply {
  id: string;
  createdAt: string;
  body: string;
  dir?: string | null;
}

interface ReviewComment {
  id: string;
  createdAt: string;
  target?: ReviewTarget;
  body: string;
  dir?: string | null;
  resolved?: boolean;
  suggested?: boolean;
  replies?: ReviewReply[];
}


// ---- inbox: things PEOPLE said to us, from any platform ---------------------
//
// One normalized shape for a GitHub review comment, a Linear comment, a Slack
// message. Only `context` varies per provider, so adding a provider is one
// adapter that fills this in — nothing else moves.
//
// Items are PENDING BY DESIGN. A decision is recorded per item and NOTHING
// leaves this machine until the operator submits the batch (the same shape as
// the Changes tab's review flow). That gate is not a UI nicety: it is the
// enforcement of "never contact anyone on my behalf" — see formatInboxSubmit()
// in api.ts, which is the only place an outgoing reply is ever authorized.

/** The object a message refers to, carried so it can be read in place. */
export type InboxContext =
  // GitHub review comments carry `diff_hunk` for free — a few lines, not a
  // file diff, which is why this renders as a hunk and not through DiffView.
  | { kind: 'code'; path: string; lines?: string; hunk: string }
  | { kind: 'thread'; title?: string; messages: { author: string; ts?: string; text: string; focus?: boolean }[] }
  | { kind: 'text'; title?: string; body: string; dir?: string | null }
  | { kind: 'none' };

/**
 * What the agent proposes doing about it.
 *
 * `replyDir` is separate from the explanation's direction on purpose: the model
 * picks a language per item, so a Hebrew explanation and an English reply sit
 * in one card and each is laid out correctly.
 */
export interface InboxProposal {
  fix?: string | null; // what to change in the code, in prose
  reply?: string | null; // the exact text that would be sent
  replyDir?: string | null;
}

export type InboxDecision = 'fix' | 'reply' | 'both' | 'discuss' | 'dismiss';

export interface InboxItem {
  id: string;
  createdAt: string;
  source: {
    provider: string; // 'github' | 'linear' | 'slack' | …
    kind: string; // 'review-comment' | 'issue-comment' | 'review' | …
    ref: string; // stable provider id — the dedup key across polls
    url?: string;
    author?: string;
    at?: string;
    title?: string; // human label, e.g. 'acme/app#123'
  };
  body: string; // the original text, verbatim — never rewritten
  dir?: string | null;
  context: InboxContext;
  /** Worth spending a model run on? CI notices and "LGTM" render raw instead. */
  signal: boolean;
  enriching?: boolean;
  enrichment?: { explanation: string; explanationDir?: string | null; proposal: InboxProposal } | null;
  /** The operator's pending decision. Null until they touch it; cleared on submit. */
  decision?: InboxDecision | null;
  /** An edited reply overrides the proposed one on submit. */
  replyOverride?: string | null;
  /**
   * Free text for the AGENT, never for the person. `decision: 'fix'` says what
   * to do and not how — "do it, but don't touch the stories file" had nowhere
   * to live. Kept apart from replyOverride so an internal instruction can never
   * be the thing that goes out.
   */
  noteToAgent?: string | null;
  /** Set once submitted, so the item stays as a record. */
  settled?: { at: string; decision: string; note?: string } | null;
}

interface InboxState {
  items: InboxItem[];
}

interface ReviewDraft {
  comments: ReviewComment[];
}

interface TabSession {
  id: string;
  type: 'session';
  title: string;
}

interface TabUrl {
  id: string;
  type: 'url';
  title: string;
  url: string;
  external?: boolean;
  badge?: string;
  color?: string;
  /**
   * Dead legacy field. Kept only so an older state.json still parses and
   * round-trips — nothing reads it, and nothing new writes it.
   */
  compare?: unknown;
  // EXT: an extension tab is a `url` tab whose url is /__ext/<ext>/…; these two
  // fields let the cockpit find the manifest (and therefore the permissions the
  // postMessage bridge must enforce) without parsing the url back apart.
  ext?: string;
  extTab?: string;
}

interface TabContent {
  id: string;
  type: 'content';
  title: string;
  format: string;
  body: string;
  badge?: string;
}

/** One helper's conversation (lib/subagents.ts), as a tab of its session. */
interface TabSubagent {
  id: string;
  type: 'subagent';
  title: string;
  sub: string;
  badge?: string;
}

type Tab = TabSession | TabUrl | TabContent | TabSubagent;

// A published static artifact (A1, server/artifacts.ts). `path` is the
// host-relative URL of the CURRENT version (`/__artifacts/<id>/`); older
// versions stay reachable at `/__artifacts/<id>/v<N>/`.
export interface Artifact {
  id: string;
  title: string;
  path: string;        // '/__artifacts/<id>/'
  source: string;      // realpath of what was published (for re-publish → new version)
  entry: string;       // entry file inside the snapshot (default index.html)
  version: number;
  bytes: number;
  files: number;
  createdAt: string;
  updatedAt: string;
  // K2: the most recent share link minted for this artifact (the link itself
  // is never stored — only its expiry, nonce and pinned version).
  shareExp?: string;
  shareNonce?: string;
  shareVersion?: number;
}

interface ChangesExplanation {
  language: string | null;
  generatedAt: string;
  mode: 'pr' | 'uncommitted' | 'work';
  identity?: string;
  files: unknown[];
  features: unknown[];
}

// A prompt the user queued while the session was busy. Played (sent to Claude)
// manually via ▶, or automatically when the turn ends and autoPlay is on.
export interface PendingPrompt {
  id: string;
  text: string;
  createdAt: string;
  /** A turn the host's queue holds (profile-limits.ts) until it can start: kept here so a restart does not lose it. Not for auto-play. */
  turn?: { attachments: { name: string; path: string; type?: string }[]; system?: boolean };
}

/** The queued prompts that are played as such: a turn the host's queue holds starts by itself. */
export const playablePrompts = (s: { pendingPrompts?: PendingPrompt[] } | null | undefined): PendingPrompt[] => (s?.pendingPrompts || []).filter((p) => !p.turn);

// A manually-enabled, running status brief for a session (task / progress /
// current state / "what to do now"). Regenerated by a cheap headless run that
// folds the previous text with only the transcript delta since `atSeq`, so it
// stays cheap regardless of conversation length. See session-brief.ts.
export interface StatusSummary {
  text: string;
  tldr?: string; // 2–3 line condensation of `text`, shown as the rail-row tooltip
  lang?: 'auto' | 'en' | 'he'; // 'auto' = follow the conversation; 'en'/'he' = force that language (B9)
  generatedAt: string;
  autoUpdate: boolean; // refresh after each completed turn
  atSeq: number; // chat seq the summary already accounts for (the fold cursor)
}

export interface EngineThread {
  conversationId: string;
  uptoSeq: number;
}

/** Who wrote the name. 'owner' is locked until they release it. Absent = not known, so nothing renames it by itself. */
export type TitleSource = 'placeholder' | 'auto' | 'agent' | 'owner';

/** What a background call says about the session (session-brief.ts). Text made from untrusted text: shown as text, never acted on. */
export interface Brief {
  now: string;
  tldr: string;
  goal: string;
  done: string[];
  decided: string[];
  open: string[];
  next: string;
  atSeq: number; // the chat seq it covers
  at: string;
}

export interface Session {
  id: string;
  title: string;
  titleSource?: TitleSource;
  brief?: Brief | null;
  briefPrefs?: { lang?: 'en' | 'he'; off?: true } | null;
  outcome?: TurnOutcome | null; // how the agent said its last turn ended; a new turn clears it
  chatOutcome?: ChatOutcome | null; // how the chat says its last turn ended (session-brief.ts); a new turn, or the end of one, clears it
  ownerState?: { stateId: string; at: string } | null; // one of the owner's own states, set by hand until the next turn
  finishedAt?: string | null; // when the last turn ended well
  seenAt?: string | null; // when the owner last opened the session
  panelCards?: PanelCard[]; // the agent's own cards beside the chat (panel-cards.ts); the wire carries them without `ui`
  panelDismissed?: PanelCards['panelDismissed'];
  sessionState?: SessionState; // wire-only (session-state.ts): computed on every send, never stored
  // Its helpers (lib/subagents.ts). `engineHelpers` is stored: the engine's own ones. `subagents` is wire-only: those and the
  // host-run ones, sorted. Two keys, so that a raw record on the socket (a tab broadcast) never replaces the full list.
  engineHelpers?: Subagent[];
  subagents?: Subagent[];
  // What GitHub and the extensions say about it (session-statuses.ts), by source. `statuses` is wire-only: the same with its looks.
  sourceStatuses?: Record<string, StoredStatus>;
  statuses?: SessionStatus[];
  subagentOf?: string | null; // wire-only: this session is a host-run helper of that one, so the list leaves it out
  color: string;
  status: string;
  cwd: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  progress: unknown;
  action: unknown;
  actionQueue?: unknown[]; // cards waiting behind `action` (lib/action-queue.ts); the wire carries actionQueued instead
  actionQueued?: number; // wire-only (toWireSession)
  // VAULT1: an open sign-in card (lib/credentials.ts) — which fields, which origin; never a value.
  credentialRequest?: import('./lib/credentials.js').CredentialRequest | null;
  tabs: Tab[];
  activeTabId: string;
  artifacts?: Artifact[];
  claude: ClaudeState;
  // Agent-engine CLI driving this session — 'claude' (default), 'codex' or 'gemini'; read by pickEngine() (lib/engine-driver.ts).
  engine?: EngineId;
  // The conversation each FORMER engine keeps for this session, and the last chat seq it knows (server/engine-switch.ts).
  engineThreads?: Partial<Record<EngineId, EngineThread>>;
  switchingEngine?: EngineId | null; // the engine a switch is preparing (transient)
  bg: unknown[];
  pendingPrompts?: PendingPrompt[];
  promptAutoPlay?: boolean;
  autoPlayHold?: 'action' | null; // wire-only (toWireSession): why the queue isn't moving
  sortOrder?: number; // manual flat-mode rail order (set by reorderSessions)
  folderId?: string | null; // rail folder membership (null/absent = root)
  sectionId?: string | null; // its section (sections.ts) while it is in no folder; absent or not known = the first one
  changesExplaining?: 'pr' | 'uncommitted' | 'work' | null;
  changesExplanations?: Record<string, ChangesExplanation>;
  autoReviewing?: 'pr' | 'uncommitted' | 'work' | null;
  review?: ReviewDraft;
  inbox?: InboxState;
  statusSummary?: StatusSummary | null;
  summarizing?: boolean; // a summary generation run is in flight (transient)
  // Restricted run mode (session-profile.ts): the EFFECTIVE profile the host enforces. Absent = a Full session.
  // Host-owned: set once at creation (resolveProfile below), never through PATCH (not in PATCHABLE).
  profile?: import('./session-profile.js').SessionProfile;
}

// A user-defined rail folder. Membership lives on the session (folderId) so a
// deleted session can't leave a dangling reference; the folder itself is a thin
// record. controllerSessionId present ⇒ "project folder": that session is the
// folder's manager and may task the children (see task_session / DISPATCHER).
export interface Folder {
  id: string;
  name: string;
  collapsed: boolean;
  sortOrder?: number; // shares the root ordering axis with free sessions
  sectionId?: string | null; // its section (sections.ts); absent or not known = the first one
  controllerSessionId?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TabNormResult {
  url: string;
  external?: boolean;
  badge?: string;
}

// A deterministic poller a session arms for an external event it's waiting on
// (e.g. its own PR getting reviewed). The scheduler in listeners.ts polls it and
// wakes the session with a thin signal on a match. See docs/TRIGGERS.md.
export interface Listener {
  id: string;
  sessionId: string;
  type: string; // 'github-pr' | 'linear-issue' | 'slack' | 'worker'
  label: string; // human label for the UI chip, e.g. "PR #123"
  params: Record<string, unknown>; // type-specific (owner, repo, number)
  fireOn: string[]; // event kinds that wake the session
  watermark: Record<string, unknown>; // per-stream cursor (advanced after delivery)
  status: 'watching' | 'errored' | 'stopped';
  firedCount: number;
  createdAt: string;
  ttlAt: number; // epoch ms; auto-stop after this
  intervalSec: number;
  nextPollAt: number; // epoch ms; due when <= now
  backoffLevel: number; // transient-error backoff exponent
  authFails: number; // consecutive auth failures
  lastPolledAt?: number;
  lastError?: string | null;
  agent?: string | null; // A2: the agent the arming session was born from (metadata.agent) — the agent's routine
}

// ---- Store ----

const db: {
  colorIndex: number;
  sessions: Map<string, Session>;
  listeners: Map<string, Listener>;
  folders: Map<string, Folder>;
} = { colorIndex: 0, sessions: new Map(), listeners: new Map(), folders: new Map() };

// Set when state.json was written by a NEWER Arigami than this build (a
// rollback after an update — see lib/schema-version.ts rule 4). We refuse to
// read it AND we never write over it: the whole point of stopping is that the
// human's sessions are still in that file, intact, for the newer build.
let refusedTooNew = false;

export const interruptedAtBoot: string[] = [];

function load(): void {
  // Forward-migrate before the first read. A file already at the current
  // version is not touched; anything older is backed up next to itself first.
  try {
    const result = migrateFile(stateFile(), STATE_SCHEMA);
    if (result.status === 'unreadable') throw new Error(result.error);
  } catch (e) {
    if (e instanceof SchemaVersionError) {
      refusedTooNew = true;
      console.error(`[state] ${e.message}`);
    }
    throw new Error(`[state] Cannot load ${stateFile()}: ${(e as Error).message}. Recover from ${stateFile()}.bak before restarting`); // fatal: better to stop than to boot with an empty session list
  }
  try {
    const j = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as {
      colorIndex?: number;
      sessions?: Session[];
      listeners?: Listener[];
      folders?: Folder[];
    };
    db.colorIndex = j.colorIndex || 0;
    for (const f of j.folders || []) db.folders.set(f.id, f);
    for (const s of j.sessions || []) {
      if ((s.claude?.state === 'working' || s.claude?.state === 'awaiting-input') && !s.archived) interruptedAtBoot.push(s.id);
      if (s.claude) s.claude.state = 'idle';
      s.bg = [];
      delete (s as any).changesExplaining;
      delete (s as any).autoReviewing;
      delete (s as any).summarizing; // transient run flag never survives a restart
      delete s.switchingEngine;
      if (s.engineHelpers) s.engineHelpers = stopAll(s.engineHelpers, new Date().toISOString()); // the engine that ran them is gone
      // Older builds flagged a host page external over a link in its query.
      for (const t of s.tabs || []) if (t.type === 'url' && isHostPath(t.url || '')) delete t.external;
      db.sessions.set(s.id, s);
    }
    // Rehydrate live listeners; drop ones already finished (self-clean). Force a
    // catch-up poll on boot by making them due now — covers events missed while
    // the host was down (queue-until-idle wakes weren't persisted, so unadvanced
    // watermarks re-detect them).
    for (const l of j.listeners || []) {
      if (l.status === 'stopped') continue;
      if (db.sessions.has(l.sessionId)) {
        l.nextPollAt = 0;
        l.backoffLevel = l.status === 'errored' ? l.backoffLevel : 0;
        db.listeners.set(l.id, l);
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error(`[state] Cannot load ${stateFile()}: ${(e as Error).message}. Recover from ${stateFile()}.bak before restarting`);
  }
}
load();

let saveTimer: NodeJS.Timeout | null = null;

function persist(): void {
  if (dirSwapped) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushState, 500);
}

// A full import (server/backup.ts importFull) swaps the whole $ARIGAMI_DIR on
// disk under this still-running process, which keeps the OLD state in memory
// and then writes it back — shutdown() flushes before it exits, so the
// restart that finishes the import came up with the imported chat/ and
// agents/ but the pre-import session list. Reported live: "the import brought
// only the agents, not the sessions". Same shape as refusedTooNew: once the
// bytes on disk are not ours to own, stop writing them.
let dirSwapped = false;
export function freezeState(reason: string): void {
  if (dirSwapped) return;
  dirSwapped = true;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  // stderr, not stdout: test/_child.js parses this module's stdout as JSON,
  // and state.ts's own diagnostics already go to console.error.
  console.error(`[state] persistence frozen (${reason}) — the data dir on disk is no longer this process's to write`);
}

export function flushState(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  // Never overwrite a state.json we refused to read (see refusedTooNew), nor
  // one a full import just put there (see freezeState).
  if (refusedTooNew || dirSwapped) return;
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    const file = stateFile();
    const tmp = `${file}.tmp`;
    // Preserve the previous complete database before atomically replacing it.
    // Never promote unreadable bytes to the last-good backup.
    let previous: string | undefined;
    try {
      previous = fs.readFileSync(file, 'utf8');
      JSON.parse(previous);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (previous !== undefined) {
      fs.writeFileSync(`${file}.bak.tmp`, previous, { mode: 0o600 });
      fs.renameSync(`${file}.bak.tmp`, `${file}.bak`);
    }
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        stamp({
          colorIndex: db.colorIndex,
          sessions: [...db.sessions.values()],
          listeners: [...db.listeners.values()],
          folders: [...db.folders.values()],
        }, STATE_SCHEMA),
        null,
        2
      ),
      { mode: 0o600 }
    );
    fs.renameSync(tmp, file);
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    console.error('[state] persist failed:', error.message);
  }
}

// ---- Reads ----

export function listSessions({
  archived = false,
}: { archived?: boolean } = {}): Session[] {
  const all = [...db.sessions.values()];
  return archived ? all : all.filter((s) => !s.archived);
}

// ---- wire form -----------------------------------------------------------------
// What the UI receives for a session in a LIST (GET /__api/sessions, the WS
// state replay, session-updated broadcasts). The in-memory Session carries two
// things the rail never needs and that dominate the payload on a real host
// (~700KB for two dozen sessions, measured 2026-08-29):
//   - claude.capabilities: the Claude Code init handshake (commands, tools,
//     agents, models — ~35KB per session). The list keeps the small scalar
//     fields (permissionMode/model/version/account/mcpServers/skills) plus
//     item counts, flagged `slim: true`; the Capabilities panel fetches the
//     full blob lazily from GET /__api/sessions/:id.
//   - metadata.result.summary of finished workers: truncated to
//     SUMMARY_WIRE_MAX chars with `summaryTruncated: true` once the worker is
//     done (archived, or result.state !== 'milestone'). The Orchestration view
//     reads results through its own endpoint (childSummary), so nothing in the
//     UI depends on the list carrying the full text.
// GET /__api/sessions/:id always returns the full session.
export const SUMMARY_WIRE_MAX = 400;
const CAPS_KEEP = ['permissionMode', 'model', 'version', 'account', 'apiKeySource', 'mcpServers', 'skills'] as const;
const CAPS_COUNTED = ['commands', 'slashCommands', 'tools', 'agents', 'models'] as const;

export function slimCapabilities(caps: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!caps || typeof caps !== 'object') return caps;
  const out: Record<string, unknown> = { slim: true };
  for (const k of CAPS_KEEP) if (caps[k] !== undefined) out[k] = caps[k];
  const counts: Record<string, number> = {};
  for (const k of CAPS_COUNTED) if (Array.isArray(caps[k])) counts[k] = (caps[k] as unknown[]).length;
  out.counts = counts;
  return out;
}

// Auto-play is ON and prompts are waiting, yet nothing plays — why? This is the
// ONE place the rule lives: claude.js's settle timer asks it before playing, and
// toWireSession puts the human-facing half of the answer on the wire.
//   'action' — a sticky action bar (request_action / review card) is waiting on
//              a human decision; playing over it would bury the question.
//   'busy'   — a turn is running (or a permission request flipped the state);
//              the queue moves on its own when it ends.
//   null     — nothing holds it back.
export function autoPlayHold(s: Session): 'action' | 'busy' | null {
  if (!s.promptAutoPlay || !playablePrompts(s).length) return null;
  if (s.action) return 'action';
  if (s.claude?.state !== 'idle') return 'busy';
  return null;
}

const isReported = (s: Session): boolean => ['done', 'blocked', 'error'].includes(String((s.metadata?.result as any)?.state));
/** The master this session keeps waiting, or null. */
const keepsWaiting = (s: Session | null | undefined): string | null => {
  const master = s?.metadata?.master;
  return s && !s.archived && typeof master === 'string' && master && !isReported(s) ? master : null;
};

const SWITCH_MS = 60_000; // an account switch takes a second; later than this it did not happen

/** The quota of a session whose last turn hit a limit. */
function quotaOf(s: Session, errorAt: string): { quotaBackAt: string | null; switchesAccount: boolean } {
  const provider = providerForEngine(s.engine || 'claude');
  const { accounts, activeIds } = listAccounts();
  const pool = accounts.filter((a: any) => a.pool && a.provider === provider);
  const mine = s.claude?.accountId || activeIds[provider];
  return {
    switchesAccount: Date.now() - Date.parse(errorAt) < SWITCH_MS && pool.some((a: any) => a.id !== mine && a.available),
    quotaBackAt: pool.map((a: any) => a.quarantineUntil).filter(Boolean).sort()[0] || null,
  };
}

const exists = (id: string): boolean => db.sessions.has(id);
/** The host-run helpers of a session (lib/subagents.ts), archived ones too. */
export const hostHelpersOf = (id: string): Session[] => [...db.sessions.values()].filter((c) => masterOf(c, exists) === id);
const NEEDS_OWNER_STATES = new Set(['screen', 'ask', 'approve']);

/** What the helpers of a session that wait for the owner ask, so that the session shows it (decision 23). */
function helperAsks(s: Session, depth: number): NonNullable<Parameters<typeof sessionState>[0]['helpers']> {
  if (depth > 2) return [];
  return hostHelpersOf(s.id).filter((c) => !c.archived).flatMap((c) => {
    const st = sessionStateOf(c, depth + 1);
    return NEEDS_OWNER_STATES.has(st.state) && st.reason !== 'merge-pending'
      ? [{ state: st.state as 'screen' | 'ask' | 'approve', reason: st.reason, since: st.since, subagent: { id: c.id, title: c.title || c.id } }]
      : [];
  });
}

/** Every helper of a session, on the wire. */
export function subagentsOf(s: Session): Subagent[] {
  const host = hostHelpersOf(s.id);
  const native = s.engineHelpers || [];
  if (!host.length && !native.length) return [];
  const asking = factsOf(s.id).permission?.subagent?.id;
  return sortHelpers([...withAsking(native, s.claude?.state === 'awaiting-input' ? asking || null : null), ...host.map((c) => fromHostRun(c, sessionStateOf(c)))]);
}

/** When the owner approved, if nothing but the merge is left. A session with a pull request shows that on the pull request. */
export function mergeLeftSince(s: Session): string | null {
  const md = (s.metadata || {}) as Record<string, any>;
  const left = md.review?.state === 'approved' && md.review.target !== 'github' && !md.merged && factsOf(s.id).approval?.current !== false
    && !!md.branch && md.branch !== md.base && !prRefOf(md) && !Object.values(s.sourceStatuses || {}).some((x) => x.pr);
  return left ? String(md.review.at || s.updatedAt) : null;
}

/** The last turn left nothing to do for now: it waits for something, or all the work is done. */
export function restsAs(s: Session): 'waiting' | 'finished' | null {
  const kind = turnKind(s.outcome, s.chatOutcome, groupOf)?.kind;
  return kind === 'waiting' || kind === 'finished' ? kind : null;
}

export function sessionStateOf(s: Session, depth = 0): SessionState {
  const md = (s.metadata || {}) as Record<string, any>;
  const live = factsOf(s.id);
  const waitingOn = md.waitingOn || null;
  return sessionState({
    view: {
      id: s.id,
      archived: s.archived,
      claudeState: s.claude?.state,
      lastErrorClass: live.error?.cls || null,
      accountsExhausted: live.accountsExhausted,
      budgetExceeded: live.budgetExceeded,
      escalated: !!md.supervisor?.escalated,
      escalatedReason: md.supervisor?.reason,
      hasLiveChildren: !s.archived && [...db.sessions.values()].some((c) => keepsWaiting(c) === s.id),
      waitingOn,
      waitingOnChildGone: !!waitingOn && !db.sessions.has(String(waitingOn.sessionId)),
    },
    cards: pendingCards(s).map((c) => ({ kind: c.kind, at: c.at as string | undefined })),
    permission: live.permission,
    helpers: helperAsks(s, depth),
    screenRequest: s.claude?.screenRequest,
    setupRequest: s.claude?.setupRequest,
    credential: s.credentialRequest ? { kind: s.credentialRequest.kind ? 'vault' : 'sign-in', at: s.credentialRequest.at } : null,
    approvedAt: mergeLeftSince(s),
    recovers: cfg.supervisor?.enabled !== false,
    errorAt: live.error?.at,
    ...(live.error?.cls === 'limit' ? quotaOf(s, live.error.at) : {}),
    escalatedAt: md.supervisor?.at,
    turnStartedAt: live.turnStartedAt,
    finishedAt: s.finishedAt,
    seenAt: s.seenAt,
    outcome: s.outcome,
    chatOutcome: s.chatOutcome,
    ownerState: s.ownerState,
    heldTurnAt: (s.pendingPrompts || []).find((p) => p.turn)?.createdAt,
    playsNext: !!s.promptAutoPlay && playablePrompts(s).length > 0 && !s.action && s.claude?.state === 'idle',
    updatedAt: s.updatedAt,
  }, { now: Date.now(), ...DEFAULT_THRESHOLDS }, groupOf);
}

const SCRATCH = /^scratch-\d+$/;
export const titleSourceOf = (s: Session): TitleSource | undefined => s.titleSource ?? (SCRATCH.test(s.title || '') ? 'placeholder' : undefined);

/** The brief, or what a summary from before briefs says, so that a reader needs one field only. */
function briefOf(s: Session): Brief | null {
  const old = s.statusSummary;
  const b = s.brief || (old && (old.tldr || old.text) ? { now: '', tldr: old.tldr || old.text.slice(0, 400), goal: '', done: [], decided: [], open: [], next: '', atSeq: old.atSeq, at: old.generatedAt } : null);
  const step = s.claude?.state === 'working' ? ((s.progress as any)?.steps || []).find((x: any) => x?.state === 'active')?.label : null;
  return b && typeof step === 'string' && step ? { ...b, now: step.slice(0, 120) } : b;
}

/** One session with nothing left out: the record, and what is computed from it. */
// Both are sent even when empty: the client merges sessions, so a missing key would keep what it had.
export function withComputed(s: Session): Session {
  const helper = HELPER_KINDS.has(String(s.metadata?.kind)) ? { subagentOf: masterOf(s, exists) } : {};
  const { engineHelpers: _stored, sourceStatuses, ...rest } = s;
  return { ...rest, sessionState: sessionStateOf(s), statuses: statusesForWire(sourceStatuses), titleSource: titleSourceOf(s), brief: briefOf(s), subagents: subagentsOf(s), ...helper } as Session;
}

export function toWireSession(s: Session): Session {
  const { brief, panelCards, panelDismissed: _closed, ...computed } = withComputed(s);
  // An empty list is sent too: the client merges sessions, so a missing key would keep the last card on its screen.
  const cards = panelCards ? { panelCards: panelCards.map(({ ui: _ui, ...c }) => c as PanelCard) } : {};
  let out: Session = { ...computed, ...cards, brief: brief ? ({ now: brief.now, tldr: brief.tldr, atSeq: brief.atSeq, at: brief.at } as Brief) : null };
  if (s.claude?.capabilities) out = { ...out, claude: { ...s.claude, capabilities: slimCapabilities(s.claude.capabilities) } };
  // LADDER1: the rail row + chat header badge, derived once here so both agree.
  if (s.claude) {
    const ladder = ladderBadge(s.claude);
    if (ladder || out.claude?.ladder !== undefined) out = { ...out, claude: { ...(out.claude || s.claude), ladder } };
  }
  // 'busy' is already obvious in the UI (the session is visibly working) — only
  // the hold a human has to resolve is worth a hint next to the switch. The
  // client MERGES wire sessions ({...prev, ...next}), so a cleared hold has to
  // be sent as an explicit null, not an absent key — but only for sessions that
  // could be showing the hint at all (auto-play on, queue non-empty), so every
  // other session keeps its identity on the wire.
  const hold = autoPlayHold(s);
  if (hold === 'action') out = { ...out, autoPlayHold: 'action' };
  else if (s.promptAutoPlay && playablePrompts(s).length) out = { ...out, autoPlayHold: null };
  if (s.actionQueue) {
    const { actionQueue, ...rest } = out;
    out = { ...rest, actionQueued: actionQueue!.length };
  }
  const result = s.metadata?.result as { state?: string; summary?: unknown } | undefined;
  if (
    result &&
    typeof result.summary === 'string' &&
    result.summary.length > SUMMARY_WIRE_MAX &&
    (s.archived || result.state !== 'milestone')
  ) {
    out = {
      ...out,
      metadata: {
        ...s.metadata,
        result: { ...result, summary: result.summary.slice(0, SUMMARY_WIRE_MAX), summaryTruncated: true },
      },
    };
  }
  return out;
}

export function listSessionsForWire(opts: { archived?: boolean } = {}): Session[] {
  return listSessions(opts).map(toWireSession);
}

export function getSession(id: string): Session | null {
  return db.sessions.get(id) || null;
}

// ---- Mutations ----

function touch(s: Session): void {
  s.updatedAt = new Date().toISOString();
  persist();
}

function nextScratchName(): string {
  let max = 0;
  for (const s of db.sessions.values()) {
    const m = /^scratch-(\d+)$/.exec(s.title || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `scratch-${max + 1}`;
}

/**
 * Where a restricted session's own repo or folder is, and whose folders it may be given (lib/restricted-repo.ts), and what the
 * owner answered about its pull request (`prLink`): the host
 * mounts, deletes, fetches and runs git by these. Shown in `metadata` (the cockpit reads them), but only the host writes
 * them — here, at the two places metadata is ever written — whatever token or tool a patch or a create comes from.
 */
export const HOST_METADATA = ['fork', 'ownFolder', 'forkPending', 'boundTo', 'prLink'] as const;
const withoutHost = (md: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(md).filter(([k]) => !(HOST_METADATA as readonly string[]).includes(k)));
const onlyHost = (md: Record<string, unknown> | null | undefined): Record<string, unknown> => Object.fromEntries(Object.entries(md || {}).filter(([k, v]) => v !== undefined && (HOST_METADATA as readonly string[]).includes(k)));

export function createSession({
  title,
  titleSource,
  cwd,
  permissionMode,
  metadata,
  hostMetadata,
  model,
  effort,
  color,
  engine,
  folderId,
  folderName,
  profile,
  parentId,
}: {
  title?: string;
  titleSource?: TitleSource; // who wrote `title`; unset = the host named it
  cwd?: string;
  permissionMode?: string;
  metadata?: Record<string, unknown>;
  /** The host's own (HOST_METADATA keys only): never taken from a caller's body. */
  hostMetadata?: Record<string, unknown> | null;
  model?: string | null;
  effort?: string | null;
  color?: string | null; // A1: a session born from an agent takes the agent's color
  engine?: string | null; // 'claude' | 'codex' | 'gemini'; unset/unknown = cfg.defaultEngine — see Session.engine
  folderName?: string | null; // trimmed exact name; create if missing
  folderId?: string | null; // generic creation-time project-folder assignment (any caller) — same field the make-project/dispatch paths patch in after the fact
  // Restricted run mode: an explicit pick ('<profile id>' | 'full' | an inline spec) and the parent session it is born
  // under (default: metadata.master). Folded with the folder's / agent's / trigger's / parent's by the resolver.
  profile?: unknown;
  parentId?: string | null;
} = {}): Session {
  const eng = isEngineId(engine) ? engine : defaultEngine();
  funnel.firstTime('session.first'); // K5 funnel — once per instance
  // pm.first_tree: a master's SECOND child makes it a tree (≥2 children).
  const master = metadata?.master;
  if (typeof master === 'string' && master && !funnel.hasHappened('pm.first_tree')) {
    const siblings = listSessions({ archived: true }).filter((x) => x.metadata?.master === master).length;
    if (siblings >= 1) funnel.firstTime('pm.first_tree');
  }

  const now = new Date().toISOString();
  const firstTab: Tab = {
    id: 'tab_' + nano(),
    type: 'session', // the chat/terminal tab — NOT a url tab (empty url loops the proxy bootstrap)
    title: 'Session',
  };
  const session: Session = {
    id: 'sess_' + nano(),
    title: (title || '').trim() || nextScratchName(),
    ...(!(title || '').trim() || SCRATCH.test(title!.trim()) ? { titleSource: 'placeholder' as const } : titleSource ? { titleSource } : {}),
    color: color || cfg.palette[db.colorIndex++ % cfg.palette.length],
    status: 'In Progress',
    cwd: cwd || cfg.defaultCwd,
    // Generic creation-time project-folder assignment — same validation the
    // move-to-folder path uses (an unknown id is silently dropped to root
    // rather than failing the whole session creation over a bad folder ref).
    folderId: resolveSessionFolder({ folderId, folderName }),
    archived: false,
    createdAt: now,
    updatedAt: now,
    metadata: {
      // SIMPLE1: new sessions open in the Simple chat view (prose only; tool
      // activity folded). Sessions from before this field existed keep the
      // terminal view (the web treats "unset" as 'full' on desktop).
      chatMode: 'simple',
      ...(metadata && typeof metadata === 'object' ? withoutHost(metadata) : {}),
      ...onlyHost(hostMetadata),
    },
    progress: null,
    action: null,
    tabs: [firstTab],
    activeTabId: firstTab.id,
    // Recorded as-asked, even if unimplemented — pickEngine() is what refuses to spawn it.
    engine: eng,
    claude: {
      sessionId: null,
      state: 'idle',
      permissionMode: permissionMode || 'bypassPermissions',
      // Pin the account at creation so the session is explicitly owned and its
      // token is deterministic. Switching the active account later only affects
      // NEW sessions — existing ones keep the account they were created on.
      // Picks the active account, or the next available one if active is
      // rate-limited/quarantined, so a new session doesn't start dead-on-arrival.
      // Per PROVIDER: a codex session is pinned to a codex login, never to a
      // Claude token it could not use (server/lib/providers.ts).
      // An engine with no account provider (gemini: agy's own Google login) is pinned to none.
      accountId: (PROVIDER_IDS.some((p) => PROVIDERS[p].engine === eng) && pickSessionAccount(providerForEngine(eng))) || null,
      // Seed the session's model from the caller's pick, falling back to the
      // configured default (cfg.defaultModel, 'opus' unless set); 'default'
      // means "no --model choice", so the CLI picks. The per-session dropdown can still override later.
      modelChoice: model || (eng === 'claude' ? cfg.defaultModel : null) || null,
      // Seed the effort the same way (cfg.defaultEffort, claude only — a codex
      // model keeps its own default_reasoning_level); 'default' from a caller
      // means "no override" and also gets the configured default.
      effort: (effort && effort !== 'default' ? effort : eng === 'claude' ? cfg.defaultEffort : null) || null,
    },
    bg: [],
  };
  // Restricted run mode: every create path lands here, so inheritance cannot be skipped by picking another one.
  // No source applies → no field at all (a Full session's record is unchanged).
  if (profileResolver) {
    const md = session.metadata;
    const prof = profileResolver({
      parentId: parentId ?? (typeof md.master === 'string' && md.master ? md.master : null),
      folderId: session.folderId ?? null,
      agent: typeof md.agent === 'string' && md.agent ? md.agent : null,
      triggerId: ([md.cronTriggerId, md.fromTrigger].find((x) => typeof x === 'string' && x) as string | undefined) ?? null,
      explicit: profile ?? null,
    });
    if (prof) session.profile = prof;
  }
  db.sessions.set(session.id, session);
  touch(session);
  broadcast({ type: 'session-created', session: toWireSession(session) });
  // EXT domain event — the dotted name is the public one (`session-created` on
  // the wire stays exactly as it is for the cockpit).
  try { emitLocal('session.created', { sessionId: session.id, title: session.title, cwd: session.cwd, agent: (session.metadata as any)?.agent ?? null }); } catch {}
  return session;
}

// Restricted run mode: injected by api.ts (session-profile.ts resolveForNewSession) so state.ts has no import cycle.
export interface ProfileResolverInput {
  parentId: string | null;
  folderId: string | null;
  agent: string | null;
  triggerId: string | null;
  explicit: unknown;
}
type ProfileResolver = (i: ProfileResolverInput) => import('./session-profile.js').SessionProfile | null;
let profileResolver: ProfileResolver | null = null;
/** Host-owned: no PATCH reaches `profile` (profile-api.ts, an admin person). */
export function setSessionProfile(id: string, profile: import('./session-profile.js').SessionProfile): void {
  const s = db.sessions.get(id);
  if (!s?.profile) return;
  s.profile = profile;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
}

export function setProfileResolver(fn: ProfileResolver | null): void {
  profileResolver = fn;
}

const PATCHABLE = new Set([
  'title',
  'titleSource',
  'color',
  'status',
  'metadata',
  'progress',
  'archived',
  'action',
  'credentialRequest',
  'folderId',
]);

const cardsOf = (s: Session): Cards => ({ action: (s.action as Card) || null, queue: (s.actionQueue as Card[]) || [] });
function setCards(s: Session, c: Cards): void {
  s.action = c.action;
  if (c.queue.length || s.actionQueue) s.actionQueue = c.queue;
}

/** Every pending card of a session, the shown one first. */
export function pendingCards(s: Session | null): Card[] {
  const c = s ? cardsOf(s) : { action: null, queue: [] };
  return c.action ? [c.action, ...c.queue] : [];
}

/** Take one card down by id, shown or still waiting — never another card that came up meanwhile. */
export function clearAction(id: string, actionId: string): void {
  const s = getSession(id);
  if (!s) return;
  const before = s.action;
  setCards(s, dropCard(cardsOf(s), actionId));
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  if (s.action !== before) broadcast({ type: `action:${id}`, action: s.action });
}

export function patchSession(
  id: string,
  patch: Record<string, unknown> = {},
  { host = false }: { host?: boolean } = {} // the host's own write of HOST_METADATA (server/index.ts, for lib/restricted-repo.ts)
): Session | null {
  const s = getSession(id);
  if (!s) return null;
  for (const [k, v] of Object.entries(patch)) {
    if (!PATCHABLE.has(k)) continue;
    if (k === 'metadata')
      s.metadata = { ...s.metadata, ...(host ? (v as Record<string, unknown> || {}) : withoutHost(v && typeof v === 'object' ? v as Record<string, unknown> : {})) };
    else if (k === 'action') setCards(s, v ? raiseCard(cardsOf(s), v as Card) : dropCard(cardsOf(s)));
    else (s as any)[k] = v;
  }
  // An archived controller can't manage anyone — demote its project folder.
  if (patch.archived === true) releaseControllerOf(id);
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  if ('action' in patch) broadcast({ type: `action:${id}`, action: s.action });
  if ('progress' in patch)
    broadcast({ type: `progress:${id}`, progress: s.progress });
  return s;
}

/**
 * Host-only: the OWNER chose to open a Full session on a folder a restricted session wrote ("open anyway",
 * POST /__api/sessions/:id/taint/open-anyway — an admin person only). Not in PATCHABLE: no session can set it.
 */
/**
 * Host-only: the OWNER chose "use this folder anyway" for this restricted session (lib/restricted-repo.ts own folders):
 * it works in the folder it was given even though that is a work area, holds repos or is another session's. Not in
 * PATCHABLE: no session can set it.
 */
export function setFolderAccepted(id: string, v: { path: string; by: string; at: string } | null): Session | null {
  const s = getSession(id);
  if (!s) return null;
  (s as any).folderAccepted = v;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setTaintAccepted(id: string, v: { path: string; paths?: string[]; by: string; at: string } | null): Session | null {
  const s = getSession(id);
  if (!s) return null;
  (s as any).taintAccepted = v;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

/**
 * Host-only: move a session into the folder it really works in — a restricted session's own repo
 * (lib/restricted-repo.ts). Deliberately not in PATCHABLE: no API caller can repoint a session's folder.
 */
export function moveSessionCwd(id: string, cwd: string): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.cwd = cwd;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setClaude(
  id: string,
  patch: Partial<ClaudeState> = {}
): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.claude = { ...s.claude, ...patch };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setSwitchingEngine(id: string, engine: EngineId | null): void {
  const s = getSession(id);
  if (!s) return;
  s.switchingEngine = engine;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
}

/** Moves the session to another engine: the engine, its whole `claude` state and the kept conversations change together. */
export function setEngine(id: string, next: { engine: EngineId; claude: ClaudeState; engineThreads: Session['engineThreads'] }): void {
  const s = getSession(id);
  if (!s) return;
  s.engine = next.engine;
  s.claude = next.claude;
  s.engineThreads = next.engineThreads;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
}

// ---- pending prompts --------------------------------------------------------

export function addPendingPrompt(id: string, text: string, turn?: PendingPrompt['turn']): PendingPrompt | null {
  const s = getSession(id);
  if (!s) return null;
  const p: PendingPrompt = {
    id: 'pp_' + nano(),
    text: String(text),
    createdAt: new Date().toISOString(),
    ...(turn ? { turn } : {}),
  };
  s.pendingPrompts = [...(s.pendingPrompts || []), p];
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return p;
}

export function removePendingPrompt(id: string, promptId: string): PendingPrompt | null {
  const s = getSession(id);
  if (!s) return null;
  const list = s.pendingPrompts || [];
  const p = list.find((x) => x.id === promptId) || null;
  if (!p) return null;
  s.pendingPrompts = list.filter((x) => x.id !== promptId);
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return p;
}

export function reorderPendingPrompts(id: string, orderedIds: string[]): Session | null {
  const s = getSession(id);
  if (!s) return null;
  const list = s.pendingPrompts || [];
  const byId = new Map(list.map((p) => [p.id, p]));
  const next: PendingPrompt[] = [];
  for (const pid of orderedIds) {
    const p = byId.get(pid);
    if (p) {
      next.push(p);
      byId.delete(pid);
    }
  }
  next.push(...byId.values()); // anything the client didn't mention keeps its place at the end
  s.pendingPrompts = next;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setPromptAutoPlay(id: string, on: boolean): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.promptAutoPlay = !!on;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setBg(id: string, bg: unknown[]): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.bg = bg;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setChangesExplanation(
  id: string,
  mode: string,
  explanation: ChangesExplanation
): Session | null {
  const s = getSession(id);
  if (!s) return null;
  const m = mode === 'pr' ? 'pr' : mode === 'work' ? 'work' : 'uncommitted';
  if (!s.changesExplanations || typeof s.changesExplanations !== 'object')
    s.changesExplanations = {};
  (s.changesExplanations as Record<string, ChangesExplanation>)[m] =
    explanation;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

export function setChangesExplaining(
  id: string,
  mode?: string
): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.changesExplaining =
    mode === 'pr' || mode === 'uncommitted' || mode === 'work'
      ? (mode as 'pr' | 'uncommitted' | 'work')
      : null;
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// ---- status summary ---------------------------------------------------------

// Store a freshly-generated summary (from the headless run). Clears the running
// flag and stamps the fold cursor + timestamp. Persisted (survives restart).
export function setStatusSummary(
  id: string,
  patch: Partial<StatusSummary>
): Session | null {
  const s = getSession(id);
  if (!s) return null;
  const prev = s.statusSummary || ({} as Partial<StatusSummary>);
  s.statusSummary = {
    text: patch.text ?? prev.text ?? '',
    tldr: patch.tldr ?? prev.tldr,
    lang: patch.lang ?? prev.lang ?? 'auto',
    generatedAt: new Date().toISOString(),
    autoUpdate: patch.autoUpdate ?? prev.autoUpdate ?? false,
    atSeq: patch.atSeq ?? prev.atSeq ?? 0,
  };
  s.summarizing = false;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// Toggle auto-update without regenerating.
export function setSummaryAutoUpdate(id: string, on: boolean): Session | null {
  const s = getSession(id);
  if (!s || !s.statusSummary) return null;
  s.statusSummary = { ...s.statusSummary, autoUpdate: !!on };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

const summaryLang = (lang: unknown): 'auto' | 'en' | 'he' => (lang === 'en' || lang === 'he' ? lang : 'auto');

export const briefLang = (s: Session): 'auto' | 'en' | 'he' => summaryLang(s.briefPrefs?.lang ?? s.statusSummary?.lang);

// Set the output language preference. Caller regenerates.
export function setSummaryLang(id: string, lang: 'auto' | 'en' | 'he'): Session | null {
  const s = getSession(id);
  if (!s) return null;
  const l = summaryLang(lang);
  const { lang: _old, ...rest } = s.briefPrefs || {};
  s.briefPrefs = l === 'auto' ? rest : { ...rest, lang: l };
  if (s.statusSummary) s.statusSummary = { ...s.statusSummary, lang: l };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

/** The owner turned the background call of this session on or off. */
export function setBriefOff(id: string, off: boolean): void {
  const s = getSession(id);
  if (!s || !!s.briefPrefs?.off === off) return;
  const { off: _old, ...rest } = s.briefPrefs || {};
  s.briefPrefs = off ? { ...rest, off: true } : rest;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
}

// Turn the feature off for a session.
export function clearStatusSummary(id: string): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.statusSummary = null;
  s.brief = null;
  s.summarizing = false;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// Transient "generating…" flag — broadcast only, never persisted.
export function setSummarizing(id: string, on: boolean): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.summarizing = !!on;
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// ---- where the session stands ------------------------------------------------

/**
 * The host's own write of the fields the state and the list entry are made of. `updatedAt` stays: the supervisor reads it
 * as "the session moved", and opening a session or renaming it is not that.
 */
export function setStanding(id: string, patch: Partial<Pick<Session, 'title' | 'titleSource' | 'brief' | 'outcome' | 'chatOutcome' | 'ownerState' | 'finishedAt' | 'seenAt' | 'statusSummary' | 'panelCards' | 'panelDismissed'>>): Session | null {
  const s = getSession(id);
  if (!s) return null;
  Object.assign(s, patch);
  persist();
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

/** A fact outside the record changed (session-facts.ts): send the session again. */
export function rebroadcast(id: string | null | undefined): void {
  const s = id ? getSession(id) : null;
  if (s) broadcast({ type: 'session-updated', session: toWireSession(s) });
}

/** One source says where it stands on this session, or takes its status away. False: not a session, or not a status it declared. */
export function setSessionStatus(id: string, source: string, input: StatusInput | null): boolean {
  const s = getSession(id);
  if (!s) return false;
  const { [source]: had, ...others } = s.sourceStatuses || {};
  const next = input && toStore(source, input, had);
  if (input && !next) return false;
  if (JSON.stringify(next) === JSON.stringify(had ?? null)) return true;
  s.sourceStatuses = next ? { ...others, [source]: next } : others;
  persist();
  rebroadcast(id);
  return true;
}
onSourceChange((source) => {
  for (const s of db.sessions.values()) if (s.sourceStatuses?.[source]) rebroadcast(s.id);
});

// A master's state depends on its sessions, so it is sent again when one of them starts or stops keeping it waiting.
const waits = new Map<string, string>();
subscribe((msg: any) => {
  const id = msg?.type === 'session-deleted' ? msg.id : msg?.type === 'session-created' || msg?.type === 'session-updated' ? msg.session?.id : null;
  if (typeof id !== 'string') return;
  const was = waits.get(id) || null;
  const is = keepsWaiting(getSession(id));
  if (was === is) return;
  if (is) waits.set(id, is);
  else waits.delete(id);
  rebroadcast(was);
  rebroadcast(is);
});
for (const s of db.sessions.values()) {
  const master = keepsWaiting(s);
  if (master) waits.set(s.id, master);
}

export function addReviewComment(
  id: string,
  comment: Omit<ReviewComment, 'id' | 'createdAt'>
): ReviewComment | null {
  const s = getSession(id);
  if (!s) return null;
  const c: ReviewComment = {
    id: 'cm_' + nano(),
    createdAt: new Date().toISOString(),
    ...comment,
  };
  s.review = {
    comments: [...(s.review?.comments || []), c],
  };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return c;
}

export function addReviewComments(
  id: string,
  list: Omit<ReviewComment, 'id' | 'createdAt'>[]
): ReviewComment[] | null {
  const s = getSession(id);
  if (!s) return null;
  const add = (Array.isArray(list) ? list : []).map((comment) => ({
    id: 'cm_' + nano(),
    createdAt: new Date().toISOString(),
    ...comment,
  }));
  s.review = {
    comments: [...(s.review?.comments || []), ...add],
  };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return add;
}

export function removeReviewComment(id: string, cid: string): boolean {
  const s = getSession(id);
  if (!s?.review) return false;
  s.review = {
    comments: s.review.comments.filter((c) => c.id !== cid),
  };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return true;
}

const findComment = (s: Session | null, cid: string): ReviewComment | null =>
  s?.review?.comments.find((c) => c.id === cid) || null;

export function patchReviewComment(
  id: string,
  cid: string,
  patch: Partial<ReviewComment> = {}
): ReviewComment | null {
  const s = getSession(id);
  const c = findComment(s, cid);
  if (!c) return null;
  if (typeof patch.body === 'string' && patch.body.trim())
    c.body = patch.body;
  if ('resolved' in patch) c.resolved = !!patch.resolved;
  if ('suggested' in patch) c.suggested = !!patch.suggested;
  if (typeof patch.dir === 'string') c.dir = patch.dir;
  touch(s!);
  broadcast({ type: 'session-updated', session: toWireSession(s!) });
  return c;
}

export function addReviewReply(
  id: string,
  cid: string,
  reply: Omit<ReviewReply, 'id' | 'createdAt'>
): ReviewReply | null {
  const s = getSession(id);
  const c = findComment(s, cid);
  if (!c) return null;
  const r: ReviewReply = {
    id: 're_' + nano(),
    createdAt: new Date().toISOString(),
    ...reply,
  };
  c.replies = [...(c.replies || []), r];
  touch(s!);
  broadcast({ type: 'session-updated', session: toWireSession(s!) });
  return r;
}

export function patchReviewReply(
  id: string,
  cid: string,
  rid: string,
  patch: Partial<ReviewReply> = {}
): ReviewReply | null {
  const s = getSession(id);
  const r = findComment(s, cid)?.replies?.find((x) => x.id === rid);
  if (!r) return null;
  if (typeof patch.body === 'string' && patch.body.trim())
    r.body = patch.body;
  touch(s!);
  broadcast({ type: 'session-updated', session: toWireSession(s!) });
  return r;
}

export function removeReviewReply(
  id: string,
  cid: string,
  rid: string
): boolean {
  const s = getSession(id);
  const c = findComment(s, cid);
  if (!c?.replies) return false;
  c.replies = c.replies.filter((x) => x.id !== rid);
  touch(s!);
  broadcast({ type: 'session-updated', session: toWireSession(s!) });
  return true;
}

export function setAutoReviewing(id: string, mode?: string): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.autoReviewing =
    mode === 'pr' || mode === 'uncommitted' || mode === 'work'
      ? (mode as 'pr' | 'uncommitted' | 'work')
      : null;
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// ---- inbox ------------------------------------------------------------------

const inboxOf = (s: Session): InboxItem[] => s.inbox?.items || [];

function putInbox(s: Session, items: InboxItem[]): void {
  s.inbox = { items };
  touch(s);
  broadcast({ type: 'session-updated', session: s });
}

export function listInbox(id: string): InboxItem[] {
  const s = getSession(id);
  return s ? inboxOf(s) : [];
}

/**
 * Append items, skipping any provider ref we already hold.
 *
 * Pollers are at-least-once by design — a listener's watermark only advances
 * after delivery, so the same comment legitimately arrives twice. Dedup lives
 * here rather than in every adapter, which means a new provider cannot forget
 * to do it.
 */
export function addInboxItems(
  id: string,
  list: Omit<InboxItem, 'id' | 'createdAt'>[]
): InboxItem[] | null {
  const s = getSession(id);
  if (!s) return null;
  const seen = new Set(inboxOf(s).map((i) => i.source?.ref).filter(Boolean));
  const add = (Array.isArray(list) ? list : [])
    .filter((i) => i?.source?.ref && !seen.has(i.source.ref))
    .map((item) => ({ id: 'ib_' + nano(), createdAt: new Date().toISOString(), ...item }));
  if (!add.length) return [];
  putInbox(s, [...inboxOf(s), ...add]);
  return add;
}

export function patchInboxItem(id: string, itemId: string, patch: Partial<InboxItem>): InboxItem | null {
  const s = getSession(id);
  if (!s) return null;
  const items = inboxOf(s);
  const i = items.findIndex((x) => x.id === itemId);
  if (i < 0) return null;
  const next = { ...items[i], ...patch };
  putInbox(s, items.map((x, k) => (k === i ? next : x)));
  return next;
}

/**
 * Mark every decided item settled and clear the decisions; returns what was
 * settled so the caller can compose the one submit prompt from it.
 */
export function settleInbox(id: string, note?: string): InboxItem[] {
  const s = getSession(id);
  if (!s) return [];
  const items = inboxOf(s);
  const decided = items.filter((i) => i.decision && !i.settled);
  if (!decided.length) return [];
  const at = new Date().toISOString();
  putInbox(
    s,
    items.map((i) =>
      i.decision && !i.settled
        ? { ...i, settled: { at, decision: i.decision, ...(note ? { note } : {}) }, decision: null }
        : i
    )
  );
  return decided;
}

export function clearInbox(id: string): Session | null {
  const s = getSession(id);
  if (!s) return null;
  putInbox(s, []);
  return s;
}

export function clearReview(id: string): Session | null {
  const s = getSession(id);
  if (!s) return null;
  s.review = { comments: [] };
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return s;
}

// Manual flat-mode rail order: stamp sortOrder by position. Sessions not named
// keep their existing sortOrder (new ones stay undefined → sorted last).
export function reorderSessions(orderedIds: string[]): void {
  orderedIds.forEach((id, i) => {
    const s = db.sessions.get(id);
    if (s) s.sortOrder = i;
  });
  persist();
  for (const id of orderedIds) {
    const s = db.sessions.get(id);
    if (s) broadcast({ type: 'session-updated', session: toWireSession(s) });
  }
}

export function deleteSession(id: string): boolean {
  try { auth.revokeSessionToken(id); } catch {}
  const s = getSession(id);
  if (!s) return false;
  db.sessions.delete(id);
  forgetFacts(id);
  // Listeners die with their session.
  for (const l of [...db.listeners.values()])
    if (l.sessionId === id) db.listeners.delete(l.id);
  // A dead controller demotes its project folder (children untouched).
  releaseControllerOf(id);
  persist();
  forgetChatIndex(id);
  broadcast({ type: 'session-deleted', id });
  // A deleted helper leaves its session's list. The helpers of a deleted session come back to the list, so none is lost.
  const master = masterOf(s, exists);
  const p = master ? db.sessions.get(master) : null;
  if (p) busBroadcast({ type: 'session-updated', session: toWireSession(p) });
  for (const c of db.sessions.values()) if (c.metadata?.master === id && HELPER_KINDS.has(String(c.metadata?.kind))) busBroadcast({ type: 'session-updated', session: toWireSession(c) });
  return true;
}

/** The engine's own helpers of a session (lib/subagents.ts), written by the engine drivers only: no PATCH reaches them. */
export function setSubagents(id: string, fn: (list: Subagent[]) => Subagent[]): void {
  const s = getSession(id);
  if (!s) return;
  const next = fn(s.engineHelpers || []);
  if (next === s.engineHelpers) return;
  s.engineHelpers = next;
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
}

// ---- Folders ----------------------------------------------------------------
// Rail folders. Membership = session.folderId; the folder record is thin (see
// the Folder interface). Deleting a folder NEVER deletes sessions here — the
// purge flow (kill children too) lives in the API layer, which owns process
// teardown; state-level delete only ungroups.

export function listFolders(): Folder[] {
  return [...db.folders.values()];
}

export function getFolder(id: string): Folder | null {
  return db.folders.get(id) || null;
}

export function folderChildren(id: string, { archived = false } = {}): Session[] {
  return [...db.sessions.values()]
    .filter((s) => s.folderId === id && (archived || !s.archived))
    .sort((a, b) => (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9));
}

// Synchronous lookup/create keeps concurrent launches from duplicating a name.
// An explicit id wins (including the legacy unknown-id → root behavior).
export function resolveSessionFolder({ folderId, folderName }: {
  folderId?: string | null;
  folderName?: string | null;
} = {}): string | null {
  if (folderId) return db.folders.has(folderId) ? folderId : null;
  const name = typeof folderName === 'string' ? folderName.trim() : '';
  if (!name) return null;
  return findFolderByName(name)?.id ?? createFolder({ name }).id;
}

// Folder (= project) names are unique — compared trimmed, whitespace-collapsed and
// case-insensitively, so "CR", " cr " and "Cr" are the same folder.
export const folderNameKey = (name: string): string => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();

export function findFolderByName(name: string, exceptId?: string | null): Folder | null {
  const key = folderNameKey(name);
  if (!key) return null;
  return [...db.folders.values()].find((f) => f.id !== exceptId && folderNameKey(f.name) === key) ?? null;
}

export class FolderNameTakenError extends Error {
  existingId: string;
  constructor(name: string, existingId: string) {
    super(`A folder named "${name}" already exists`);
    this.name = 'FolderNameTakenError';
    this.existingId = existingId;
  }
}

// For names the host makes up itself (a project controller's folder): never collide — "X", "X (2)", …
export function uniqueFolderName(base: string): string {
  const b = String(base || '').trim() || 'New folder';
  if (!findFolderByName(b)) return b;
  for (let n = 2; ; n++) {
    const cand = `${b} (${n})`;
    if (!findFolderByName(cand)) return cand;
  }
}

export function createFolder({
  name,
  sortOrder,
  sectionId,
}: { name?: string; sortOrder?: number; sectionId?: string | null } = {}): Folder {
  const now = new Date().toISOString();
  const wanted = (name || '').trim() || 'New folder';
  const clash = findFolderByName(wanted);
  if (clash) throw new FolderNameTakenError(wanted, clash.id);
  const folder: Folder = {
    id: 'fld_' + nano(),
    name: wanted,
    collapsed: false,
    ...(sortOrder != null ? { sortOrder } : {}),
    ...(sections.asSectionId(sectionId) ? { sectionId: sections.asSectionId(sectionId) } : {}),
    controllerSessionId: null,
    createdAt: now,
    updatedAt: now,
  };
  db.folders.set(folder.id, folder);
  persist();
  broadcast({ type: 'folder-created', folder });
  return folder;
}

const FOLDER_PATCHABLE = new Set(['name', 'collapsed', 'sortOrder', 'controllerSessionId']);

export function patchFolder(
  id: string,
  patch: Partial<Folder> = {}
): Folder | null {
  const f = db.folders.get(id);
  if (!f) return null;
  if (typeof patch.name === 'string' && patch.name.trim()) {
    const clash = findFolderByName(patch.name, id);
    if (clash) throw new FolderNameTakenError(patch.name.trim(), clash.id);
  }
  for (const [k, v] of Object.entries(patch)) {
    if (FOLDER_PATCHABLE.has(k)) (f as any)[k] = v;
  }
  if (typeof f.name === 'string') f.name = f.name.trim() || f.name;
  f.updatedAt = new Date().toISOString();
  persist();
  broadcast({ type: 'folder-updated', folder: f });
  return f;
}

// Ungroup-and-remove: children return to the root at the folder's position
// (fractional sortOrder slots them between the folder's old neighbours).
export function deleteFolder(id: string): { folder: Folder; children: Session[] } | null {
  const f = db.folders.get(id);
  if (!f) return null;
  const children = folderChildren(id, { archived: true });
  const base = f.sortOrder ?? 1e9;
  children.forEach((s, i) => {
    s.folderId = null;
    s.sectionId = f.sectionId ?? null;
    s.sortOrder = base + (i + 1) / (children.length + 1);
  });
  db.folders.delete(id);
  persist();
  for (const s of children) broadcast({ type: 'session-updated', session: toWireSession(s) });
  broadcast({ type: 'folder-deleted', id });
  return { folder: f, children };
}

// A controller that's gone (deleted/archived) demotes its project folder back
// to a regular one — never leave a folder locked to a ghost session.
export function releaseControllerOf(sessionId: string): void {
  for (const f of db.folders.values()) {
    if (f.controllerSessionId === sessionId) {
      f.controllerSessionId = null;
      f.updatedAt = new Date().toISOString();
      persist();
      broadcast({ type: 'folder-updated', folder: f });
    }
  }
}

type RootItem = { type: 'session' | 'folder'; id: string };

/** The items of the root in the order the list shows them: by section, and inside one by sortOrder. */
function rootInOrder(): (Session | Folder)[] {
  const rank = new Map(sections.listSections().map((x) => [x.id, x.order]));
  const key = (x: Session | Folder) => rank.get(sections.sectionOf(x)) ?? 0;
  return [...db.folders.values(), ...[...db.sessions.values()].filter((s) => !s.archived && !(s.folderId && db.folders.has(s.folderId)))]
    .sort((a, b) => key(a) - key(b) || (a.sortOrder ?? 1e9) - (b.sortOrder ?? 1e9));
}

// Atomic drop application: membership moves + section contents + per-folder internal order + the order of the sections,
// in one call → one consistent broadcast burst (no window where a session is in a folder but not yet placed).
// `sections`: the full content of each section that changed. `root`: the older form, one list for the whole root, which
// says nothing about sections.
export function railReorder({
  root = [],
  sections: contents = {},
  sectionOrder,
  folders = {},
  moves = [],
}: {
  root?: RootItem[];
  sections?: Record<string, RootItem[]>;
  sectionOrder?: string[];
  folders?: Record<string, string[]>;
  moves?: { sessionId: string; folderId: string | null }[];
}): void {
  const now = new Date().toISOString();
  const place = (x: { folderId?: string | null; sectionId?: string | null; sortOrder?: number }) => `${x.folderId ?? ''} ${x.sectionId ?? ''} ${x.sortOrder ?? ''}`;
  const all = [...db.sessions.values(), ...db.folders.values()];
  const before = new Map(all.map((x) => [x.id, place(x)]));

  for (const mv of moves || []) {
    const s = db.sessions.get(String(mv.sessionId));
    if (!s) continue;
    const from = s.folderId ? db.folders.get(s.folderId) : null;
    s.folderId = mv.folderId && db.folders.has(mv.folderId) ? mv.folderId : null;
    if (from && !s.folderId) s.sectionId = from.sectionId ?? null;
  }
  const item = (e: RootItem | null | undefined) => (e?.type === 'folder' ? db.folders.get(String(e.id)) : e ? db.sessions.get(String(e.id)) : undefined);
  (root || []).forEach((e, i) => {
    const x = item(e);
    if (x) x.sortOrder = i;
  });
  for (const [fid, ids] of Object.entries(folders || {})) {
    (ids || []).forEach((sid, i) => {
      const s = db.sessions.get(String(sid));
      if (s && s.folderId === fid) s.sortOrder = i;
    });
  }
  const bySection = Object.entries(contents || {}).filter(([id]) => sections.asSectionId(id));
  for (const [id, items] of bySection) {
    (items || []).forEach((e, i) => {
      const x = item(e);
      if (!x || ('folderId' in x && x.folderId && db.folders.has(x.folderId))) return;
      x.sectionId = id;
      x.sortOrder = i;
    });
  }
  if (Array.isArray(sectionOrder)) broadcast({ type: 'sections-updated', sections: sections.orderSections(sectionOrder) });
  // One axis for the whole root, in the order of the screen: whoever sorts by sortOrder alone sees the same list.
  if (bySection.length || Array.isArray(sectionOrder)) rootInOrder().forEach((x, i) => { x.sortOrder = i; });

  const moved = all.filter((x) => before.get(x.id) !== place(x));
  for (const x of moved) if (db.folders.has(x.id)) x.updatedAt = now;
  persist();
  for (const x of moved) if (db.sessions.has(x.id)) broadcast({ type: 'session-updated', session: toWireSession(x as Session) });
  broadcast({ type: 'folders-updated', folders: listFolders() });
}

/** A section goes, and what was in it goes to the end of the first one. Returns what moved, in order, for an undo. */
export function deleteSection(id: string): RootItem[] | null {
  const content = rootInOrder().filter((x) => sections.sectionOf(x) === id).map((x) => ({ type: db.folders.has(x.id) ? 'folder' as const : 'session' as const, id: x.id }));
  if (!sections.removeSection(id)) return null;
  const first = sections.sectionOf({});
  const rest = rootInOrder().filter((x) => sections.sectionOf(x) === first && !content.some((c) => c.id === x.id)).map((x) => ({ type: db.folders.has(x.id) ? 'folder' as const : 'session' as const, id: x.id }));
  broadcast({ type: 'sections-updated', sections: sections.listSections() });
  railReorder({ sections: { [first]: [...rest, ...content] } });
  return content;
}

// ---- Listeners ----

export function listListeners(
  { sessionId }: { sessionId?: string } = {}
): Listener[] {
  const all = [...db.listeners.values()];
  return sessionId ? all.filter((l) => l.sessionId === sessionId) : all;
}

export function getListener(id: string): Listener | null {
  return db.listeners.get(id) || null;
}

export function addListener(
  l: Omit<
    Listener,
    'id' | 'createdAt' | 'status' | 'firedCount' | 'backoffLevel' | 'authFails'
  >
): Listener {
  const listener: Listener = {
    id: 'lsn_' + nano(),
    createdAt: new Date().toISOString(),
    status: 'watching',
    firedCount: 0,
    backoffLevel: 0,
    authFails: 0,
    ...l,
  };
  // A2: listeners carry the agent of the session that armed them.
  if (listener.agent === undefined) {
    const owner = (db.sessions.get(listener.sessionId)?.metadata as any)?.agent;
    if (typeof owner === 'string' && owner) listener.agent = owner;
  }
  db.listeners.set(listener.id, listener);
  persist();
  broadcast({ type: 'listener-updated', listener });
  return listener;
}

export function patchListener(
  id: string,
  patch: Partial<Listener>
): Listener | null {
  const l = db.listeners.get(id);
  if (!l) return null;
  Object.assign(l, patch);
  persist();
  broadcast({ type: 'listener-updated', listener: l });
  return l;
}

export function removeListener(id: string): boolean {
  const l = db.listeners.get(id);
  if (!l) return false;
  db.listeners.delete(id);
  persist();
  broadcast({ type: 'listener-deleted', id, sessionId: l.sessionId });
  return true;
}

// Stop (but keep) every listener for a session — used when it's archived.
export function stopListenersForSession(sessionId: string): void {
  for (const l of db.listeners.values())
    if (l.sessionId === sessionId && l.status !== 'stopped')
      patchListener(l.id, { status: 'stopped' });
}

// ---- Artifacts (A1) ----

export function upsertArtifact(id: string, art: Artifact): Artifact | null {
  const s = getSession(id);
  if (!s) return null;
  s.artifacts = s.artifacts || [];
  const i = s.artifacts.findIndex((a) => a.id === art.id);
  if (i >= 0) s.artifacts[i] = art;
  else s.artifacts.push(art);
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return art;
}

export function removeArtifact(id: string, aid: string): boolean {
  const s = getSession(id);
  if (!s?.artifacts) return false;
  const i = s.artifacts.findIndex((a) => a.id === aid);
  if (i < 0) return false;
  s.artifacts.splice(i, 1);
  touch(s);
  broadcast({ type: 'session-updated', session: toWireSession(s) });
  return true;
}

// Owner lookup for the static route: which session published <aid>?
export function findArtifact(aid: string): { session: Session; artifact: Artifact } | null {
  for (const s of db.sessions.values()) {
    const a = s.artifacts?.find((x) => x.id === aid);
    if (a) return { session: s, artifact: a };
  }
  return null;
}

// ---- Tabs ----

// A path on the host's own origin (/__ext/…, /__ticket/…). What its query
// carries — a link handed to an extension page — says nothing about where it lives.
function isHostPath(url: string): boolean {
  return /^\/(?!\/)/.test(url);
}

// Sites that refuse to be framed, by HOST: the same name in another site's path
// or query does not make that site unembeddable.
function isUnembeddable(url: string): boolean {
  try {
    const { hostname } = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
    return /(^|\.)(chromatic|github)\.com$/.test(hostname);
  } catch {
    return false;
  }
}

export function normalizeTabUrl(url: string | null | undefined): TabNormResult {
  const u = String(url || '');
  if (isHostPath(u)) return { url: u };
  let m = /linear\.app\/[^/]+\/issue\/([A-Za-z]+-\d+)/.exec(u);
  if (m) return { url: `/__ticket/${m[1].toUpperCase()}` };
  m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(u);
  if (m) return { url: `/__pr/${m[1]}/${m[2]}/${m[3]}`, badge: `#${m[3]}` };
  if (isUnembeddable(u)) return { url: u, external: true };
  return { url: u };
}

const isWebAddress = (u: string): boolean => {
  try {
    return /^https?:$/.test(new URL(u).protocol);
  } catch {
    return false;
  }
};

/** `{type:'ext', ext, tab, params}` → the url tab that actually gets stored. */
function resolveExtTab(ext: string, tabId: string, params?: Record<string, unknown>): { url: string; title: string; ext: string; tab: string } {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(ext)) throw new Error('tab type "ext" needs `ext` (the extension name)');
  let entry: { id: string; title: string; entry: string } | null = null;
  try {
    // Late require: state.ts is imported by the loader, so a static import here
    // would be a cycle. A missing loader simply means "no such extension".
    const mod = require('./extensions.js') as typeof import('./extensions.js');
    const e = mod.getExtension(ext);
    if (!e || e.state !== 'loaded') throw new Error(`extension "${ext}" is not loaded`);
    const tabs = e.manifest?.tabs || [];
    if (!tabs.length) throw new Error(`extension "${ext}" declares no tabs`);
    const t = tabId ? tabs.find((x) => x.id === tabId) : tabs[0];
    if (!t) throw new Error(`extension "${ext}" has no tab "${tabId}"`);
    entry = { id: t.id, title: t.title, entry: t.entry };
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
  // entry is `ui/index.html` in the manifest; the mount is rooted AT ui/.
  const rel = entry.entry.replace(/^ui\//, '');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) qs.set(k, String(v));
  const q = qs.toString();
  return { url: `/__ext/${ext}/${rel}${q ? `?${q}` : ''}`, title: entry.title, ext, tab: entry.id };
}

function tabAddress(url: string | undefined): ReturnType<typeof normalizeTabUrl> {
  const norm = normalizeTabUrl(url);
  if (url && !isHostPath(norm.url) && !isWebAddress(norm.url)) throw new Error(`not a web address: ${url} — give a full http(s) URL`);
  return norm;
}

export function addTab(
  id: string,
  {
    type,
    title,
    url,
    format,
    body,
    badge,
    color,
    ext,
    tab: extTabId,
    params,
    sub,
  }: {
    type?: string;
    title?: string;
    url?: string;
    format?: string;
    body?: string;
    badge?: string;
    color?: string;
    /** type 'ext': the extension name */
    ext?: string;
    /** type 'ext': which manifest tab (defaults to the first one) */
    tab?: string;
    /** type 'ext': query params handed to the page */
    params?: Record<string, unknown>;
    /** type 'subagent': the helper's id */
    sub?: string;
  } = {}
): Tab | null {
  const s = getSession(id);
  if (!s) return null;
  if (type === 'subagent') return addSubagentTab(s, String(sub || ''), title);
  // EXT: `type:'ext'` is sugar — it is normalised to a url tab pointing at the
  // /__ext mount, so nothing downstream (persistence, WS, the cockpit's url
  // renderer) needs to know a new tab kind exists.
  let extName = '';
  let extTabName = '';
  if (type === 'ext') {
    const r = resolveExtTab(String(ext || ''), extTabId ? String(extTabId) : '', params);
    type = 'url';
    url = r.url;
    if (!title) title = r.title;
    extName = r.ext;
    extTabName = r.tab;
  }
  if (type !== 'url' && type !== 'content')
    throw new Error('tab type must be "url", "content" or "ext"');

  const tab: Tab =
    type === 'content'
      ? {
          id: 'tab_' + nano(),
          type: 'content',
          title: title || 'Tab',
          format: format || 'markdown',
          body: body || '',
        }
      : {
          id: 'tab_' + nano(),
          type: 'url',
          title: title || url || 'Tab',
          url: '',
        };

  if (type === 'url') {
    const norm = tabAddress(url);
    const urlTab = tab as TabUrl;
    urlTab.url = norm.url;
    if (norm.external) urlTab.external = true;
    if (norm.badge && badge === undefined) urlTab.badge = norm.badge;
    if (color) urlTab.color = color;
    if (extName) { urlTab.ext = extName; urlTab.extTab = extTabName; }
  }

  if (badge !== undefined) tab.badge = badge;
  s.tabs.push(tab);
  s.activeTabId = tab.id;
  touch(s);
  broadcast({ type: 'tab-created', sessionId: id, tab, session: s });
  return tab;
}

/** A helper's tab is opened once: asking again shows the one that is there. */
function addSubagentTab(s: Session, sub: string, title?: string): Tab {
  const helper = subagentsOf(s).find((x) => x.id === sub);
  if (!helper) throw new Error(`no such sub-agent: ${sub || '(none)'}`);
  let tab = s.tabs.find((t): t is TabSubagent => t.type === 'subagent' && t.sub === sub);
  if (!tab) {
    tab = { id: 'tab_' + nano(), type: 'subagent', title: String(title || helper.title).slice(0, 120), sub };
    s.tabs.push(tab);
    touch(s);
    // The cockpit decides where it shows: beside the chat or as the open tab. So the active tab stays as it is.
    broadcast({ type: 'tab-created', sessionId: s.id, tab, session: { ...s, activeTabId: s.activeTabId } });
  }
  return tab;
}

export function patchTab(
  id: string,
  tabId: string,
  patch: Partial<Tab> = {}
): Tab | null {
  const s = getSession(id);
  const tab = s?.tabs.find((t) => t.id === tabId);
  if (!tab) return null;
  const norm = 'url' in patch ? tabAddress((patch as any).url) : null;
  for (const k of ['title', 'body', 'badge', 'color', 'format']) {
    if (k in patch) (tab as any)[k] = (patch as any)[k];
  }
  if (norm) {
    (tab as any).url = norm.url;
    if (norm.external) (tab as any).external = true;
    else delete (tab as any).external;
    if (norm.badge && !('badge' in patch) && !(tab as any).badge)
      (tab as any).badge = norm.badge;
  }
  touch(s!);
  broadcast({ type: 'tab-updated', sessionId: id, tab, session: s });
  return tab;
}

export function deleteTab(id: string, tabId: string): boolean {
  const s = getSession(id);
  if (!s) return false;
  const i = s.tabs.findIndex((t) => t.id === tabId);
  if (i < 0) return false;
  if (s.tabs[i].type === 'session')
    throw new Error('cannot close the session tab');
  s.tabs.splice(i, 1);
  if (s.activeTabId === tabId)
    s.activeTabId = s.tabs.length ? s.tabs[Math.max(0, i - 1)].id : '';
  touch(s);
  broadcast({ type: 'tab-deleted', sessionId: id, tabId, session: s });
  return true;
}

export function activateTab(id: string, tabId: string): Session | null {
  const s = getSession(id);
  if (!s || (tabId !== '__changes' && !s.tabs.some((t) => t.id === tabId)))
    return null;
  s.activeTabId = tabId;
  touch(s);
  broadcast({
    type: 'tab-updated',
    sessionId: id,
    tab: s.tabs.find((t) => t.id === tabId),
    session: s,
  });
  return s;
}
