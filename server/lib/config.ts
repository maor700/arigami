import fs from 'node:fs';
import path from 'node:path';
// Side-effecting: defines process.env.HOME on Windows. Must precede the HOME
// read below — and, since nearly everything imports config, it also covers the
// entrypoints (tests, the MCP server) that don't go through server/index.ts.
import { HOME } from './platform.js';
import { ARIGAMI_DIR, AT_DEFAULT_DIR, DEFAULT_ARIGAMI_DIR, IS_DEFAULT_INSTANCE, PORT_SHIFT } from './instance.js';
import { migrateFile, stamp, SchemaVersionError } from './schema-version.js';
import { CONFIG_SCHEMA } from './state-schemas.js';
import { ENGINE_IDS, isEngineId } from './engine-driver.js';
import type { EngineId } from './engine-driver.js';

type EngineName = EngineId;
const ENGINE_NAMES = ENGINE_IDS;
const asEngine = (v: unknown): EngineName => (isEngineId(v) ? v : 'claude');
export const tilde = (p: string | undefined): string => {
  return p && p.startsWith('~')
    ? path.join(HOME, p.slice(1))
    : p || '';
};

// Instance root (T5): everything lives under here. A non-default ARIGAMI_DIR
// also shifts every default port range (+1000) so a second instance started
// with no config at all doesn't fight the first one for ports.
const CONFIG_DIR = ARIGAMI_DIR;
// AT_DEFAULT_DIR, not IS_DEFAULT_INSTANCE: this token becomes a real path
// (stateFile, chatDir…), and under a test runner ARIGAMI_DIR is redirected to
// a temp dir while IS_DEFAULT_INSTANCE deliberately stays true so port/display
// offsets don't shift. Using the instance flag here sent every unisolated test
// straight into the developer's live ~/.arigami/state.json.
const DEFAULT_DIR_TOKEN = AT_DEFAULT_DIR ? '~/.arigami' : ARIGAMI_DIR;
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const range = (a: number, b: number): number[] =>
  Array.from({ length: b - a + 1 }, (_, i) => a + i);

// Dispatcher (master/worker orchestration) caps. Global across the whole session
// tree, counted by role+kind, so depth doesn't matter — the whole tree is bounded.
// See docs/DISPATCHER.md §4.5.
export interface DispatcherConfig {
  maxMutating: number; // global concurrent mutating workers
  maxReadOnly: number; // global concurrent read-only workers
  maxChildren: number; // global concurrent FULL children (project-folder sessions)
  portRange: [number, number]; // pool for needsServer workers (Phase 2)
  stallTimeoutSec: number; // watchdog stall threshold (Phase 2)
}

// Global (not per-session) screen-share: one shared desktop, bridged from
// /__vnc to a VNC server running on this host. `vncHost` should stay
// loopback — the bridge is the only intended path to it, gated the same way
// the rest of the host is (VPN reaching this server).
export interface ScreenConfig {
  enabled: boolean;
  vncHost: string;
  vncPort: number;
  // Optional VNC-auth password, handed to noVNC (client-side RFB auth) via
  // GET /__api/screen/credentials. Empty/undefined = server has no auth.
  vncPassword?: string;
  // Screenshots (T3): X display for the scrot/import fallback when the RFB
  // capture fails (e.g. ":99"); empty = no fallback. Watch-mode auto-snapshot
  // cadence, and retention for ~/.arigami/uploads/screens (age OR total size,
  // whichever trips first).
  display?: string;
  // Watch-mode auto-snapshots (T9): off by default. When on, the loop polls
  // every snapshotIntervalMs but only records a frame that changed by more
  // than snapshotChangeThreshold (fraction of sampled pixels) since the last
  // recorded one, and never more often than snapshotMinIntervalMs.
  autoSnapshots: boolean;
  snapshotIntervalMs: number;
  snapshotMinIntervalMs: number;
  snapshotChangeThreshold: number;
  screenshotRetentionDays: number;
  screenshotMaxMb: number;
  // A session Chrome unused this long is closed (lib/chrome.ts idle closer); unset = 10 min. ARIGAMI_BROWSER_IDLE_MS wins.
  browserIdleMs?: number;
  // On the owner's own computer (native-window driver): 'hidden' (unset = this) runs a session's Chrome with no window,
  // seen and driven from the cockpit; 'window' opens it on their screen.
  browserWindow?: 'hidden' | 'window';
  // Per-session desktops (T8): pool of VNC ports handed to `server/lib/desktops.ts`
  // when it lazily spawns an `Xvfb`+`x11vnc` pair for a session. The X display
  // number is derived from the port's offset into this range (port 5901 → :100,
  // 5902 → :101, …), so the two never need separate bookkeeping.
  portRange: [number, number];
  // X display number for the FIRST port of portRange (5901 → :100 by default;
  // a non-default instance defaults to :200 so it never races the default
  // instance for /tmp/.X<n>-lock). See server/lib/desktops.ts.
  displayBase: number;
  // Keep a session's `<ARIGAMI_DIR>/chrome-sessions/<id>` profile copy (and skip
  // the delete-time login sync) instead of removing it — for debugging a
  // session's browser state after the fact.
  keepProfiles: boolean;
}

// Xvfb/x11vnc — everything the desktop feature spawns — only exist on Linux.
// Defaulting `enabled` to `true` on macOS/Windows meant every session that
// opened a browser hit ensureDesktop() → spawn('Xvfb') → ENOENT, waited out a
// 5s timeout, and did that again on the next try (see lib/desktops.ts).
// `platform` is injectable so this is unit-testable without mocking the real
// process.platform; ARIGAMI_SCREEN_ENABLED still overrides either default.
/**
 * A usable `sandbox.sessionUsers` range: whole numbers, at least 10000 (clear of system ids and the host's own user),
 * at most 65536 of them, below 2^31 - 1. Anything else turns the feature off rather than guessing.
 */
export function validSessionUsers(r: unknown): r is [number, number] {
  if (!Array.isArray(r) || r.length !== 2) return false;
  const [lo, hi] = r;
  return Number.isInteger(lo) && Number.isInteger(hi) && lo >= 10_000 && hi >= lo && hi - lo < 65_536 && hi < 2 ** 31 - 1;
}

export function defaultScreenEnabled(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'linux';
}

// The brain session's heartbeat (spec M4.3): off by default. When on, a
// backing CronTrigger (server/brain.ts) wakes the singleton brain session
// every `heartbeatEvery` to self-check whether anything needs the owner's
// attention — see server/brain.ts for the trigger it drives.
export interface BrainConfig {
  heartbeatEnabled: boolean;
  heartbeatEvery: string; // interval value, e.g. "30m" (cron-schedule.ts parseIntervalMs format)
}

// Published artifacts (A1, server/artifacts.ts): snapshot copies of static
// files/folders the agent publishes under $ARIGAMI_DIR/uploads/artifacts.
export interface ArtifactsConfig {
  maxMb: number;          // per-publish size cap (all files of one version)
  retentionDays: number;  // GC: versions older than this are removed
}

// K2 share links (server/share-token.ts): signed `?t=` tokens that open ONE
// artifact without a cookie. Expiry defaults to `defaultDays`, callers may ask
// for up to `maxDays` (§7.13: 7 / 90).
export interface ShareConfig {
  defaultDays: number;
  maxDays: number;
}

// Host lifecycle from the cockpit (B4-lite): restart/upgrade endpoints in
// server/host-control.ts. `allowUpgrade=false` turns POST /__api/host/upgrade
// into a 403 (restart stays available). drainTimeoutMs = how long an in-flight
// claude turn may hold up a "restart now"; idleTimeoutMin = how long "restart
// when idle" waits for sessions to go quiet before restarting anyway.
// UPD1: the `claude` CLI updater (server/lib/claude-update.js). claudeAutoUpdate
// = apply `claude update` by itself once the daily check finds a newer release
// ("update now" in the cockpit works either way); claudeUpdateMinFreeMb = never
// apply while MemAvailable is below this (deferred, retried every 15 min).
export interface HostConfig {
  allowUpgrade: boolean;
  drainTimeoutMs: number;
  idleTimeoutMin: number;
  claudeAutoUpdate: boolean;
  claudeUpdateMinFreeMb: number;
  // Periodically ask whether a newer Arigami release exists (server/lib/
  // self-update.ts). On by default — it is a `git fetch` every few hours, and
  // an install nobody opens the Settings page on has no other way to find out.
  updateCheck: boolean;
  // Apply what that check finds, unattended. OFF by default and deliberately
  // so: an upgrade restarts the host. When on, the upgrade is queued
  // `when:'idle'` so it waits for busy sessions instead of killing them.
  autoUpgrade: boolean;
}

// C1 — host auth. `mode:'off'` is ONLY legal when `bind` is loopback (the
// server refuses to boot otherwise — see validateAuthBind); it exists so the
// current single-machine install can keep working behind `tailscale serve`
// while migrating (docs/AUTH.md). 'pairing' = one-time code → admin cookie;
// 'oidc' = pairing PLUS a "Sign in with <provider>" button (openid-client).
export interface OidcConfig {
  issuer: string; // e.g. https://accounts.google.com — discovery is derived
  clientId: string;
  clientSecret?: string; // prefer secrets.ts ARIGAMI_OIDC_CLIENT_SECRET
  allowedEmails: string[];
  allowedDomains: string[];
  autoCreate: boolean; // create a 'user' on first allowed login (first ever = admin)
}
export interface AuthConfig {
  mode: 'pairing' | 'oidc' | 'off';
  cookieDays: number;
  oidc?: OidcConfig;
}

// D3 — opt-in telemetry (server/telemetry.ts). OFF by default. `enabled`
// ships the K5 funnel milestones (names + timestamps) plus version/os/arch/
// docker to `endpoint`; env ARIGAMI_TELEMETRY=1|0 overrides the file and
// DO_NOT_TRACK=1 forces it off regardless.
//
// `updateCheck` here is DEAD and kept only so an existing config file does not
// fail to parse: it was declared for a daily "is upstream ahead" fetch that was
// never written, and nothing has ever read it. That check now exists for real
// as `host.updateCheck` (server/lib/self-update.ts) — set it there. Left in
// place rather than deleted because removing a field is a state migration; do
// not wire anything to this one.
export interface TelemetryConfig {
  enabled: boolean;
  updateCheck: boolean;
  endpoint: string;
}

// RES1 — the session supervisor (server/supervisor-loop.ts). One wall-clock tick
// classifies every session and walks the recovery ladder. `stallMin` is "no
// progress with something still owed"; `reportGraceMin` is how long a child may
// sit terminal before the host synthesizes its report to the master;
// `notifyEveryMin` is the re-notify cadence for a block only a human can clear.
export interface SupervisorConfig {
  enabled: boolean;
  tickSec: number;
  stallMin: number;
  reportGraceMin: number;
  notifyEveryMin: number;
  maxRespawns: number;
  /** How long to stay on a weaker rung when the CLI never said when the quota resets. */
  modelBackoffMin: number;
  /**
   * LADDER1 — a ladder replay may occupy at most this share of the TARGET
   * rung's context window (default 0.7); a bigger conversation is compacted
   * (digest + last `ladderTailTurns` turns verbatim) instead of `--resume`d raw.
   */
  ladderHeadroom?: number;
  ladderTailTurns?: number;
}

// LEARN1: autonomous memory learning (server/memory-learning.ts). `auto` = the
// host triages the pending queue itself once `minBatch` proposals pile up OR
// `maxAgeHours` passed since the last run (whichever first) and applies the
// result through the same approve/write gate; `manual` = the run is computed
// and stored pre-checked, the human clicks once. `minFreeMb` = never spawn the
// one-shot LLM while MemAvailable is below this (deferred to the next tick).
export interface MemoryLearningConfig {
  mode: 'auto' | 'manual';
  minBatch: number;
  maxAgeHours: number;
  minFreeMb: number;
}
export interface MemoryConfig {
  learning: MemoryLearningConfig;
  // CONSOL1: optional token caps — shared USER.md/MEMORY.md and per agent
  // namespace (agents.<slug> → that agent's MEMORY.md). Absent = memory.ts CAPS.
  caps?: { user?: number; memory?: number; agents?: Record<string, number> };
}

// Voice & phone layer (docs/VOICE.md): one kill-switch + a monthly USD cap per provider id (absent = no cap).
export interface VoiceConfig {
  enabled: boolean;
  caps: Record<string, number>;
  tts?: { voice?: Record<string, string>; model?: Record<string, string> }; // per provider id; stage 1b, file-only
  realtime?: { model?: string; voice?: string; baseUrl?: string; geminiModel?: string; geminiVoice?: string; geminiBaseUrl?: string }; // stage 1c clerk; file-only
}

// Stage 2 phone (docs/VOICE.md): the one number that may call in, a scrypt-hashed PIN, the public base Twilio signs against.
export interface TelephonyConfig {
  ownerNumber: string; // E.164 or ''
  pinHash: string; // 'scrypt$<salt>$<hash>' or ''
  publicUrl?: string; // overrides cfg.publicUrl / the Funnel host for the webhook URLs
  number?: string; // stage 4a: the agent's own Twilio number (E.164) — From for calls and SMS
  callerIds?: { number: string; sid?: string; verifiedAt?: string }[]; // stage 4a: Twilio-verified caller IDs (the owner's own number)
  outbound?: Record<string, unknown>; // stage 4a: calls/SMS to others — see OUTBOUND_DEFAULTS in server/voice-outbound.ts
}

/** The background call for session names and summaries (session-brief.ts). No engine = each session's own, on its small model. */
export interface BriefConfig {
  enabled?: boolean;
  engine?: EngineId | null;
  model?: string | null;
}

export interface NotifyConfig {
  /** WhatsApp JID (…@s.whatsapp.net / …@lid / …@g.us) the host may message. */
  whatsappJid?: string;
}

/**
 * Restricted sessions in a sandbox (server/lib/sandbox.ts, docs/SANDBOX.md). `mode:'off'` (the default) = every
 * session runs on the host as before. `mode:'docker'` = a RESTRICTED session's engine runs in its own container on an
 * internal network whose only way out is the egress proxy; Full sessions are never touched.
 */
export interface SandboxConfig {
  /**
   * `sidecar` = the host runs in a pod next to a sandbox container that shares the pod's loopback (Helm chart
   * `isolation.sandbox`): restricted engines are started there by its agent (docker/sandbox/sidecar-agent.ts), and its
   * only way out is the egress proxy on the pod's loopback.
   */
  mode: 'off' | 'docker' | 'sidecar';
  /** sidecar: the sandbox agent's address on the pod's loopback (default 127.0.0.1:3299). */
  agent?: string;
  /** sidecar: the egress proxy as the sandbox reaches it (default 127.0.0.1:3128). */
  egress?: string;
  /**
   * sidecar: the only directories the sandbox container shares with the host (absolute). A restricted session's
   * folder must be inside one of them; nothing else of the host's disk is visible to it.
   */
  workRoots?: string[];
  /**
   * sidecar: the ports a sandboxed session's own servers get (allocate_port), [lo, hi]. The pod's packet filter lets the
   * sandbox reach the pod's own addresses on these ports and no other — so its dev server works on localhost and on
   * the pod IP, while the host's own loopback services stay out of reach. Keep it clear of every port the host uses.
   */
  serverPorts?: [number, number];
  /**
   * sidecar: let restricted sessions start although they all SHARE ONE sandbox container — its user and its folders: each
   * can read and change the others' files. Default off: none starts in sidecar mode until each has its own sandbox. Only a
   * literal `true` counts; ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER (exactly `1` = yes) has the last word.
   * No API writes this block.
   */
  restrictedSessionsShareFilesAndUser?: boolean;
  /**
   * sidecar: a uid (and a group of the same number) per restricted session, [base, base + count - 1] (docs/SANDBOX.md
   * § A user per session in the sidecar). The pod must be set up for it (Helm `isolation.sandbox.sessionUsers`: the agent
   * may switch users, the packet filter matches these uids, the host is a member of these groups). With it on, sessions
   * no longer share a user, and restrictedSessionsShareFilesAndUser is not needed. Env ARIGAMI_SANDBOX_SESSION_USERS=base-last.
   */
  sessionUsers?: [number, number];
  /** The docker CLI (default `docker` on PATH). DOCKER_HOST in the host env picks the daemon (e.g. a docker gate). */
  docker?: string;
  /** Image with the engines (docker/sandbox/Dockerfile). Default `arigami-sandbox:latest`. */
  image?: string;
  /**
   * The host's sandbox listener — the only address the egress relay forwards to. Default: the outside network's
   * gateway IP on Linux, 127.0.0.1 on Docker Desktop (macOS/Windows); port 0 = any free port.
   */
  hostListen?: string;
  /** Where the egress container reaches that listener (default: derived from hostListen / host.docker.internal). */
  hostTarget?: string;
  /** Join this existing network for the way out instead of creating `<prefix>-out` (a host that itself runs in a container). */
  outsideNetwork?: string;
  /** Internal network subnet (optional; docker picks one when absent). */
  subnet?: string;
  /** Bind-mount sources as the docker daemon sees them, when the host runs in a container: [{from, to}] path prefixes. */
  pathMap?: { from: string; to: string }[];
  /** Extra named egress groups (merged over the built-in ones: npm, pypi, github…). */
  egressGroups?: Record<string, string[]>;
  /** Hosts every sandbox may reach (default: the model APIs of the engines). */
  egressBase?: string[];
  /** Engine binaries inside the image (default `claude` / `codex` on its PATH). */
  engines?: Record<string, string>;
  /** Resolvers for the egress container (when the outside network cannot use the daemon's). */
  dns?: string[];
  /** Per-container limits. */
  memory?: string;
  cpus?: string;
  pids?: number;
}

export interface Config {
  port: number;
  // Listen address. Default 127.0.0.1 (fail-closed): reach the host from other
  // devices through `tailscale serve` / Caddy (C2), which forward to loopback.
  // `0.0.0.0` (env ARIGAMI_BIND) is honoured only with auth enabled.
  bind: string;
  // Absolute origin the host is reachable at from a browser, e.g.
  // https://host.example.ts.net (env ARIGAMI_PUBLIC_URL). Used for OAuth/OIDC
  // redirects and outgoing share links; cookies get `Secure` when it's https.
  publicUrl: string;
  // C2: believe X-Forwarded-Proto/-Host from a reverse proxy (Caddy,
  // `tailscale serve`) — only ever for LOOPBACK peers, see
  // server/lib/proxy-headers.ts. Default: true when `bind` is loopback (the
  // proxy is the only thing that can reach the socket), false otherwise
  // (a remote client could forge the header). Env ARIGAMI_TRUST_PROXY=0|1.
  trustProxy?: boolean;
  auth: AuthConfig;
  upstreamCookies: Record<string, string>;
  defaultCwd: string;
  reposDir: string;
  ticketsDir: string;
  stateFile: string;
  chatDir: string;
  linearWorkspace: string;
  groqApiKey: string;
  composioApiKey: string;
  sttModel: string;
  voiceRouterProvider: string;
  voiceRouterModel: string;
  anthropicRouterModel: string;
  voiceLang: string;
  palette: string[];
  devServerPorts: number[];
  dispatcher: DispatcherConfig;
  screen: ScreenConfig;
  // The owner's everyday Chrome as a second source of logins (lib/owner-chrome.ts): unset = auto (Linux, not in a
  // container, ~/.config/google-chrome present), false = off, or where it is.
  ownerChrome?: { userDataDir?: string; profile?: string } | false;
  brain: BrainConfig;
  artifacts: ArtifactsConfig;
  share: ShareConfig;
  host: HostConfig;
  telemetry: TelemetryConfig;
  voice: VoiceConfig;
  telephony: TelephonyConfig;
  memory: MemoryConfig;
  // Model every NEW session starts on (a `claude --model` value: 'opus',
  // 'sonnet', 'haiku', 'opus[1m]', 'best', or a full id). Default 'opus' = the
  // CLI's alias for its current Opus, so a new release is picked up without
  // naming a version here. null/'' (older config files wrote null) = 'opus';
  // set 'default' to let the Claude Code CLI pick. Per-session dropdown wins.
  defaultModel: string | null;
  // Reasoning effort every NEW claude session starts on ('low'…'max').
  // null/'' = 'high'; 'default' = the CLI's own default.
  defaultEffort: string | null;
  // Engine a new session runs on when neither the caller, its agent nor its parent names one; unknown = claude.
  defaultEngine: EngineName;
  // RES1 — the host-wide model ladder. When every pooled account has hit its
  // limit, the supervisor drops one rung of this chain instead of stopping, and
  // climbs back once the top rung's quota resets. An agent or a session may
  // override it (session.claude.modelChain). See server/supervisor.ts.
  modelChain: string[];
  // P2-6 — codex sessions' ladder (codex model ids), used only when the codex account pool is exhausted.
  codexModelChain: string[];
  // gemini sessions' ladder (model families) — a model that is unavailable steps down it; a spent quota only reaches a rung outside Gemini's shared bucket.
  geminiModelChain: string[];
  // P3-1 — codex driver: long-lived `codex app-server` (default) or the one-process-per-turn `codex exec` fallback; read at boot.
  codexTransport: 'app-server' | 'exec';
  // P3-1 — app-server approvalPolicy for sessions with no explicit permission mode.
  codexApprovals: 'never' | 'on-request' | 'untrusted';
  // CTX1 — manual escape hatch for a model id server/lib/ctx-window.ts doesn't
  // recognize (new release, custom proxy id…): tokens per model id/alias,
  // lower-cased. Checked before the built-in table; env
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS (global, matches the `claude` CLI's own var)
  // is the fallback when a model has no entry here.
  ctxWindowOverrides: Record<string, number>;
  // RES1 — supervisor loop knobs. `enabled:false` turns the whole 30s tick off
  // (the health model and /__api/health keep working, nothing is auto-recovered).
  supervisor: SupervisorConfig;
  // EXT/notify: where a notification goes besides Web Push. `whatsappJid` is
  // the default target for the built-in WhatsApp channel (notify.ts) — a cron
  // `deliver.whatsapp: true` and any extension notify() with no explicit JID
  // land there. Empty/absent = the channel is simply skipped.
  notify?: NotifyConfig;
  brief?: BriefConfig;
  sandbox: SandboxConfig;
  configDir?: string;
  configFile?: string;
  imgDir?: string;
  stateDir?: string;
  logsDir?: string;
  runDir?: string;
  pidFile?: string;
  hostBase?: string;
}

export const DEFAULTS: Config = {
  sandbox: { mode: 'off' },
  port: 3099 + PORT_SHIFT,
  bind: '127.0.0.1',
  publicUrl: '',
  auth: {
    mode: 'pairing',
    cookieDays: 30,
  },
  upstreamCookies: {},
  // S1: a fresh install's first session opens in an empty workspace the host
  // creates on first start (no repo needed) — see server/index.ts.
  defaultCwd: `${DEFAULT_DIR_TOKEN}/workspace`,
  // B4 backup portability #3 (bonus): was `~/Desktop/repos` — macOS TCC blocks
  // a Finder-launched app (bin/install-app) from ever touching ~/Desktop, no
  // permission dialog offered, just silent failure. Under $ARIGAMI_DIR needs
  // no permission at all (same reasoning as defaultCwd above) and is exactly
  // as portable across platforms via tilde().
  reposDir: `${DEFAULT_DIR_TOKEN}/repos`,
  ticketsDir: '~/.arigami-tickets',
  stateFile: `${DEFAULT_DIR_TOKEN}/state.json`,
  chatDir: `${DEFAULT_DIR_TOKEN}/chat`,
  linearWorkspace: '',
  groqApiKey: '',
  composioApiKey: '',
  sttModel: 'whisper-large-v3-turbo',
  voiceRouterProvider: 'groq',
  voiceRouterModel: 'openai/gpt-oss-120b',
  anthropicRouterModel: 'claude-haiku-4-5-20251001',
  voiceLang: 'he',
  palette: [
    '#E0594F',
    '#1F9C82',
    '#6A4FC4',
    '#2C6BD6',
    '#CE8324',
    '#3C9A4E',
    '#C2459E',
    '#5B62D6',
  ],
  devServerPorts: range(3020 + PORT_SHIFT, 3030 + PORT_SHIFT),
  dispatcher: {
    maxMutating: 3,
    maxReadOnly: 6,
    maxChildren: 4,
    portRange: [3200 + PORT_SHIFT, 3299 + PORT_SHIFT],
    stallTimeoutSec: 600,
  },
  screen: {
    enabled: defaultScreenEnabled(),
    vncHost: '127.0.0.1',
    vncPort: 5900,
    autoSnapshots: false,
    snapshotIntervalMs: 10_000,
    snapshotMinIntervalMs: 30_000,
    snapshotChangeThreshold: 0.03,
    screenshotRetentionDays: 7,
    screenshotMaxMb: 200,
    portRange: [5901 + PORT_SHIFT, 5950 + PORT_SHIFT],
    displayBase: IS_DEFAULT_INSTANCE ? 100 : 200,
    keepProfiles: false,
  },
  // {} = auto (lib/owner-chrome.ts). It must be a DEFAULTS key: loadFile() reads only those, and a config.json
  // `"ownerChrome": false` was silently dropped — the owner's Chrome stayed on (measured on a scratch host).
  ownerChrome: {},
  brain: {
    heartbeatEnabled: false,
    heartbeatEvery: '30m',
  },
  artifacts: {
    maxMb: 50,
    retentionDays: 30,
  },
  share: {
    defaultDays: 7,
    maxDays: 90,
  },
  host: {
    allowUpgrade: true,
    claudeAutoUpdate: true,
    claudeUpdateMinFreeMb: 700,
    drainTimeoutMs: 20_000,
    idleTimeoutMin: 30,
    updateCheck: true,
    autoUpgrade: false,
  },
  brief: { enabled: true, engine: null, model: null },
  notify: {
    whatsappJid: '',
  },
  telemetry: {
    enabled: false,
    updateCheck: false,
    endpoint: 'https://telemetry.arigami.dev/v1/events',
  },
  memory: {
    learning: { mode: 'auto', minBatch: 40, maxAgeHours: 48, minFreeMb: 600 },
  },
  voice: { enabled: true, caps: {} },
  telephony: { ownerNumber: '', pinHash: '' },
  defaultModel: 'opus',
  defaultEffort: 'high',
  defaultEngine: 'claude',
  modelChain: ['fable', 'sonnet', 'haiku'],
  codexModelChain: ['gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'],
  geminiModelChain: ['gemini-4-neon', 'gemini-4-argon', 'gemini-3.8-flash'],
  codexTransport: 'app-server',
  codexApprovals: 'never',
  ctxWindowOverrides: {},
  supervisor: {
    enabled: true,
    tickSec: 30,
    stallMin: 10,
    reportGraceMin: 2,
    notifyEveryMin: 60,
    maxRespawns: 2,
    modelBackoffMin: 60,
  },
};

function deepMerge(
  base: unknown,
  over: unknown
): Record<string, unknown> {
  if (!over || typeof over !== 'object') {
    return (typeof base === 'object' && base !== null && !Array.isArray(base))
      ? (base as Record<string, unknown>)
      : {};
  }
  if (Array.isArray(base) || Array.isArray(over)) {
    return typeof base === 'object' && base !== null && !Array.isArray(base)
      ? (base as Record<string, unknown>)
      : {};
  }
  const baseObj = base as Record<string, unknown>;
  const overObj = over as Record<string, unknown>;
  const out: Record<string, unknown> = { ...baseObj };
  for (const k of Object.keys(overObj)) {
    const overVal = overObj[k];
    const baseVal = baseObj[k];
    if (
      overVal &&
      typeof overVal === 'object' &&
      !Array.isArray(overVal) &&
      baseVal &&
      typeof baseVal === 'object' &&
      !Array.isArray(baseVal)
    ) {
      out[k] = deepMerge(baseVal, overVal);
    } else if (overVal !== undefined) {
      out[k] = overVal;
    }
  }
  return out;
}

function loadFile(): Partial<Config> {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
  // `JSON.parse("null")` (or an array, or a truncated write that yields a
  // non-object) succeeds but `raw[k]` below would throw at module top level and
  // brick every import of config.js. Treat anything but a plain object as empty.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Partial<Config> = {};
  for (const k of Object.keys(DEFAULTS)) {
    if (raw[k] !== undefined) {
      (out as any)[k] = raw[k];
    }
  }
  if ((out as any).chatDir === '~/.arigami-chat') delete (out as any).chatDir;
  return out;
}

function envOverrides(): Partial<Config> {
  const E = process.env;
  const o: Partial<Config> = {};
  const port = E.ARIGAMI_PORT || E.POC_PORT;
  if (port && Number(port)) o.port = Number(port);
  if (E.ARIGAMI_BIND) o.bind = E.ARIGAMI_BIND;
  if (E.ARIGAMI_PUBLIC_URL) o.publicUrl = E.ARIGAMI_PUBLIC_URL.replace(/\/+$/, '');
  if (E.ARIGAMI_TRUST_PROXY != null && E.ARIGAMI_TRUST_PROXY !== '') o.trustProxy = /^(1|true|yes)$/i.test(E.ARIGAMI_TRUST_PROXY);
  if (E.ARIGAMI_AUTH && ['off', 'pairing', 'oidc'].includes(E.ARIGAMI_AUTH))
    o.auth = { mode: E.ARIGAMI_AUTH } as AuthConfig;
  if (E.ARIGAMI_OIDC_ISSUER && E.ARIGAMI_OIDC_CLIENT_ID) {
    const list = (v?: string) => (v || '').split(',').map((x) => x.trim()).filter(Boolean);
    o.auth = {
      ...o.auth,
      oidc: {
        issuer: E.ARIGAMI_OIDC_ISSUER,
        clientId: E.ARIGAMI_OIDC_CLIENT_ID,
        ...(E.ARIGAMI_OIDC_ALLOWED_EMAILS ? { allowedEmails: list(E.ARIGAMI_OIDC_ALLOWED_EMAILS) } : {}),
        ...(E.ARIGAMI_OIDC_ALLOWED_DOMAINS ? { allowedDomains: list(E.ARIGAMI_OIDC_ALLOWED_DOMAINS) } : {}),
      },
    } as AuthConfig;
  }
  if (E.ARIGAMI_REPOS_DIR || E.POC_REPOS_DIR)
    o.reposDir = E.ARIGAMI_REPOS_DIR || E.POC_REPOS_DIR;
  if (E.ARIGAMI_DEFAULT_CWD) o.defaultCwd = E.ARIGAMI_DEFAULT_CWD;
  if (E.ARIGAMI_LINEAR_WORKSPACE || E.POC_LINEAR_WORKSPACE)
    o.linearWorkspace =
      E.ARIGAMI_LINEAR_WORKSPACE || E.POC_LINEAR_WORKSPACE;
  if (E.GROQ_API_KEY) o.groqApiKey = E.GROQ_API_KEY;
  if (E.COMPOSIO_API_KEY) o.composioApiKey = E.COMPOSIO_API_KEY;
  if (E.ARIGAMI_VOICE_LANG) o.voiceLang = E.ARIGAMI_VOICE_LANG;
  if ((E.ARIGAMI_TELEMETRY != null && E.ARIGAMI_TELEMETRY !== '') || E.ARIGAMI_TELEMETRY_URL) {
    o.telemetry = {
      ...DEFAULTS.telemetry,
      ...(E.ARIGAMI_TELEMETRY != null && E.ARIGAMI_TELEMETRY !== '' ? { enabled: /^(1|true|yes|on)$/i.test(E.ARIGAMI_TELEMETRY) } : {}),
      ...(E.ARIGAMI_TELEMETRY_URL ? { endpoint: E.ARIGAMI_TELEMETRY_URL } : {}),
    };
  }
  if (E.ARIGAMI_SCREEN_ENABLED != null || E.ARIGAMI_VNC_HOST || E.ARIGAMI_VNC_PORT) {
    o.screen = {
      ...DEFAULTS.screen,
      enabled: E.ARIGAMI_SCREEN_ENABLED != null ? E.ARIGAMI_SCREEN_ENABLED !== '0' : DEFAULTS.screen.enabled,
      vncHost: E.ARIGAMI_VNC_HOST || DEFAULTS.screen.vncHost,
      vncPort: E.ARIGAMI_VNC_PORT ? Number(E.ARIGAMI_VNC_PORT) : DEFAULTS.screen.vncPort,
    };
  }
  if (E.ARIGAMI_VNC_PASSWORD) {
    o.screen = { ...(o.screen || DEFAULTS.screen), vncPassword: E.ARIGAMI_VNC_PASSWORD };
  }
  // Screenshot knobs (T3). Each one alone is enough to materialize o.screen —
  // deepMerge fills the rest from the file/defaults.
  const num = (v: string | undefined) => (v && Number(v) > 0 ? Number(v) : undefined);
  const shot: Partial<ScreenConfig> = {};
  if (E.ARIGAMI_SCREEN_DISPLAY || E.DISPLAY) shot.display = E.ARIGAMI_SCREEN_DISPLAY || E.DISPLAY;
  if (E.ARIGAMI_AUTO_SNAPSHOTS != null) shot.autoSnapshots = E.ARIGAMI_AUTO_SNAPSHOTS !== '0' && E.ARIGAMI_AUTO_SNAPSHOTS !== 'false';
  if (num(E.ARIGAMI_SNAPSHOT_INTERVAL_MS)) shot.snapshotIntervalMs = num(E.ARIGAMI_SNAPSHOT_INTERVAL_MS)!;
  if (num(E.ARIGAMI_SNAPSHOT_MIN_INTERVAL_MS)) shot.snapshotMinIntervalMs = num(E.ARIGAMI_SNAPSHOT_MIN_INTERVAL_MS)!;
  if (num(E.ARIGAMI_SNAPSHOT_CHANGE_THRESHOLD)) shot.snapshotChangeThreshold = num(E.ARIGAMI_SNAPSHOT_CHANGE_THRESHOLD)!;
  if (num(E.ARIGAMI_SCREENSHOT_RETENTION_DAYS)) shot.screenshotRetentionDays = num(E.ARIGAMI_SCREENSHOT_RETENTION_DAYS)!;
  if (num(E.ARIGAMI_SCREENSHOT_MAX_MB)) shot.screenshotMaxMb = num(E.ARIGAMI_SCREENSHOT_MAX_MB)!;
  if (Object.keys(shot).length) o.screen = { ...(o.screen || DEFAULTS.screen), ...shot };
  // RES1 — supervisor + model ladder. Every knob is env-overridable so an
  // isolated-host test can run the 30s loop at 1s with a 3s stall threshold.
  if (E.ARIGAMI_MODEL_CHAIN != null && E.ARIGAMI_MODEL_CHAIN !== '')
    o.modelChain = E.ARIGAMI_MODEL_CHAIN.split(',').map((m) => m.trim()).filter(Boolean);
  if (E.ARIGAMI_CODEX_MODEL_CHAIN != null && E.ARIGAMI_CODEX_MODEL_CHAIN !== '')
    o.codexModelChain = E.ARIGAMI_CODEX_MODEL_CHAIN.split(',').map((m) => m.trim()).filter(Boolean);
  if (E.ARIGAMI_GEMINI_MODEL_CHAIN != null && E.ARIGAMI_GEMINI_MODEL_CHAIN !== '')
    o.geminiModelChain = E.ARIGAMI_GEMINI_MODEL_CHAIN.split(',').map((m) => m.trim()).filter(Boolean);
  if (E.ARIGAMI_CODEX_TRANSPORT) o.codexTransport = E.ARIGAMI_CODEX_TRANSPORT as Config['codexTransport'];
  if (E.ARIGAMI_CODEX_APPROVALS) o.codexApprovals = E.ARIGAMI_CODEX_APPROVALS as Config['codexApprovals'];
  const sup: Partial<SupervisorConfig> = {};
  if (E.ARIGAMI_BRIEF) o.brief = { ...(o.brief || DEFAULTS.brief), enabled: /^(1|true|yes|on)$/i.test(E.ARIGAMI_BRIEF) };
  // The service units put the name of the process manager in the same variable (host-control.ts detectManager), which is no switch.
  if (/^(1|true|yes|on|0|false|no|off)$/i.test(E.ARIGAMI_SUPERVISOR || ''))
    sup.enabled = /^(1|true|yes|on)$/i.test(E.ARIGAMI_SUPERVISOR!);
  if (num(E.ARIGAMI_SUPERVISOR_TICK_SEC)) sup.tickSec = num(E.ARIGAMI_SUPERVISOR_TICK_SEC)!;
  if (num(E.ARIGAMI_SUPERVISOR_STALL_MIN)) sup.stallMin = num(E.ARIGAMI_SUPERVISOR_STALL_MIN)!;
  if (num(E.ARIGAMI_SUPERVISOR_REPORT_GRACE_MIN)) sup.reportGraceMin = num(E.ARIGAMI_SUPERVISOR_REPORT_GRACE_MIN)!;
  if (num(E.ARIGAMI_SUPERVISOR_NOTIFY_MIN)) sup.notifyEveryMin = num(E.ARIGAMI_SUPERVISOR_NOTIFY_MIN)!;
  if (num(E.ARIGAMI_MODEL_BACKOFF_MIN)) sup.modelBackoffMin = num(E.ARIGAMI_MODEL_BACKOFF_MIN)!;
  if (num(E.ARIGAMI_LADDER_HEADROOM)) sup.ladderHeadroom = num(E.ARIGAMI_LADDER_HEADROOM)!;
  if (E.ARIGAMI_LADDER_TAIL_TURNS != null && E.ARIGAMI_LADDER_TAIL_TURNS !== '' && Number.isFinite(Number(E.ARIGAMI_LADDER_TAIL_TURNS)))
    sup.ladderTailTurns = Number(E.ARIGAMI_LADDER_TAIL_TURNS);
  if (Object.keys(sup).length) o.supervisor = { ...DEFAULTS.supervisor, ...sup };
  // Sandbox for restricted sessions (docs/SANDBOX.md). Each knob alone materializes o.sandbox; deepMerge fills the rest.
  const sbx: Partial<SandboxConfig> = {};
  if (E.ARIGAMI_SANDBOX === 'docker' || E.ARIGAMI_SANDBOX === 'off' || E.ARIGAMI_SANDBOX === 'sidecar') sbx.mode = E.ARIGAMI_SANDBOX;
  if (E.ARIGAMI_SANDBOX_AGENT) sbx.agent = E.ARIGAMI_SANDBOX_AGENT;
  if (E.ARIGAMI_SANDBOX_EGRESS) sbx.egress = E.ARIGAMI_SANDBOX_EGRESS;
  if (E.ARIGAMI_SANDBOX_SERVER_PORTS && /^\d+-\d+$/.test(E.ARIGAMI_SANDBOX_SERVER_PORTS)) {
    const [lo, hi] = E.ARIGAMI_SANDBOX_SERVER_PORTS.split('-').map(Number);
    if (lo > 1024 && hi >= lo && hi < 65536) sbx.serverPorts = [lo, hi];
  }
  if (E.ARIGAMI_SANDBOX_SESSION_USERS && /^\d+-\d+$/.test(E.ARIGAMI_SANDBOX_SESSION_USERS)) {
    const [lo, hi] = E.ARIGAMI_SANDBOX_SESSION_USERS.split('-').map(Number);
    if (validSessionUsers([lo, hi])) sbx.sessionUsers = [lo, hi];
  }
  if (E.ARIGAMI_SANDBOX_WORK_ROOTS) sbx.workRoots = E.ARIGAMI_SANDBOX_WORK_ROOTS.split(',').map((d) => d.trim()).filter((d) => d.startsWith('/'));
  if (E.ARIGAMI_SANDBOX_DOCKER) sbx.docker = E.ARIGAMI_SANDBOX_DOCKER;
  if (E.ARIGAMI_SANDBOX_IMAGE) sbx.image = E.ARIGAMI_SANDBOX_IMAGE;
  if (E.ARIGAMI_SANDBOX_HOST_LISTEN) sbx.hostListen = E.ARIGAMI_SANDBOX_HOST_LISTEN;
  if (E.ARIGAMI_SANDBOX_HOST_TARGET) sbx.hostTarget = E.ARIGAMI_SANDBOX_HOST_TARGET;
  if (E.ARIGAMI_SANDBOX_OUTSIDE_NETWORK) sbx.outsideNetwork = E.ARIGAMI_SANDBOX_OUTSIDE_NETWORK;
  if (E.ARIGAMI_SANDBOX_SUBNET) sbx.subnet = E.ARIGAMI_SANDBOX_SUBNET;
  if (E.ARIGAMI_SANDBOX_DNS) sbx.dns = E.ARIGAMI_SANDBOX_DNS.split(',').map((d) => d.trim()).filter(Boolean);
  if (E.ARIGAMI_SANDBOX_PATH_MAP) {
    // "from=to,from=to"
    sbx.pathMap = E.ARIGAMI_SANDBOX_PATH_MAP.split(',').map((p) => p.split('=')).filter((p) => p.length === 2 && p[0] && p[1]).map(([from, to]) => ({ from, to }));
  }
  if (Object.keys(sbx).length) o.sandbox = sbx as SandboxConfig;
  // on its own it changes nothing else of the block (no `mode` default over the file's)
  const share = E.ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER;
  if (share !== undefined) o.sandbox = { ...(o.sandbox || {}), restrictedSessionsShareFilesAndUser: share === '1' } as SandboxConfig;
  return o;
}

// Forward-migrate config.json before the first read (lib/schema-version.ts).
// A file already at the current version is not touched at all — which is every
// existing installation, since config.json is at v1. A file from a NEWER build
// (rollback after an update) throws here: config is imported by everything, so
// the host stops at boot with the reason printed instead of quietly falling
// back to defaults and then overwriting the human's settings with them.
try {
  migrateFile(path.join(CONFIG_DIR, 'config.json'), CONFIG_SCHEMA);
} catch (e) {
  if (e instanceof SchemaVersionError) console.error(`[config] ${e.message}`);
  throw e;
}

const merged = deepMerge(
  deepMerge(DEFAULTS, loadFile()),
  envOverrides()
) as unknown as Config;
if (merged.auth.oidc) merged.auth.oidc = { ...{ allowedEmails: [], allowedDomains: [], autoCreate: true }, ...merged.auth.oidc };

const ticketsDir = tilde(merged.ticketsDir);

export const isLoopbackBind = (bind: string): boolean =>
  bind === '127.0.0.1' || bind === 'localhost' || bind === '::1' || /^127\./.test(bind);

// C2: trustProxy defaults to "bind is loopback" (see Config.trustProxy).
export const resolveTrustProxy = (c: Pick<Config, 'bind' | 'trustProxy'>): boolean =>
  typeof c.trustProxy === 'boolean' ? c.trustProxy : isLoopbackBind(c.bind || DEFAULTS.bind);

// Fail-closed sanity (SPEC §7.9): an unauthenticated host may only listen on
// loopback. Returns an error string (the caller exits 2) or null when fine.
export function validateAuthBind(c: Pick<Config, 'bind' | 'auth'>): string | null {
  if (c.auth?.mode === 'off' && !isLoopbackBind(c.bind))
    return `auth.mode is 'off' but bind is '${c.bind}' — an unauthenticated host may only listen on loopback. ` +
      `Either drop ARIGAMI_BIND/bind (default 127.0.0.1) or enable auth (auth.mode 'pairing').`;
  if (c.auth?.mode === 'oidc' && !(c.auth.oidc?.issuer && c.auth.oidc?.clientId))
    return `auth.mode is 'oidc' but auth.oidc.issuer/clientId are missing.`;
  return null;
}

// The loopback address internal callers (MCP, one-shots, bin/host) should dial.
// Never 'localhost': with bind=127.0.0.1 a resolver that prefers ::1 would miss.
const loopbackHost = (bind: string): string =>
  bind === '::' || bind === '::1' ? '[::1]' : '127.0.0.1';

// A non-default instance must never read/write the default instance's state —
// a config.json copied over from ~/.arigami still says `~/.arigami/state.json`.
// Remap those into our own dir, loudly.
function ownPath(key: 'stateFile' | 'chatDir', fallback: string): string {
  const p = tilde(merged[key]);
  if (IS_DEFAULT_INSTANCE || !p) return p;
  const rel = path.relative(DEFAULT_ARIGAMI_DIR, path.resolve(p));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return p;
  const own = path.join(ARIGAMI_DIR, fallback);
  console.warn(`[config] ${key}=${p} points into the default instance dir; this instance (${ARIGAMI_DIR}) uses ${own} instead`);
  return own;
}

export const cfg: Config = {
  ...merged,
  configDir: CONFIG_DIR,
  configFile: CONFIG_FILE,
  defaultCwd: tilde(merged.defaultCwd),
  reposDir: tilde(merged.reposDir),
  ticketsDir,
  imgDir: path.join(ticketsDir, 'img'),
  stateFile: ownPath('stateFile', 'state.json'),
  chatDir: ownPath('chatDir', 'chat'),
  stateDir: CONFIG_DIR,
  logsDir: path.join(CONFIG_DIR, 'logs'),
  runDir: path.join(CONFIG_DIR, 'run'),
  pidFile: path.join(CONFIG_DIR, 'run', 'host.pid'),
  publicUrl: String(merged.publicUrl || '').replace(/\/+$/, ''),
  defaultModel: merged.defaultModel || DEFAULTS.defaultModel,
  defaultEffort: merged.defaultEffort === 'default' ? null : merged.defaultEffort || DEFAULTS.defaultEffort,
  defaultEngine: asEngine(merged.defaultEngine),
  codexTransport: merged.codexTransport === 'exec' ? 'exec' : 'app-server',
  codexApprovals: merged.codexApprovals === 'on-request' || merged.codexApprovals === 'untrusted' ? merged.codexApprovals : 'never',
  trustProxy: resolveTrustProxy(merged),
  hostBase: `http://${loopbackHost(merged.bind || DEFAULTS.bind)}:${merged.port || DEFAULTS.port}`,
};

// `publicUrl('/__artifacts/x/')` → absolute when ARIGAMI_PUBLIC_URL is set,
// else the relative path unchanged (the client prepends its own origin).
export function publicUrl(p: string): string {
  return cfg.publicUrl ? cfg.publicUrl + (p.startsWith('/') ? p : '/' + p) : p;
}

export function updateBriefConfig(next: BriefConfig): BriefConfig {
  ensureConfigFile();
  writeConfigFile({ ...(loadFile() as Partial<Config>), brief: next } as any);
  return (cfg.brief = next);
}

// Persist a partial auth config (Settings → Users; `bin/host` CLI). Same
// merge pattern as updateScreenConfig. Note the live `cfg.auth` object is
// PATCHED in place (not replaced) because server/auth.ts holds a reference.
/**
 * The single write path for config.json. Stamps the schema version (the update*
 * helpers rebuild the file from loadFile(), which drops every key outside
 * DEFAULTS — without this the field would be erased on the next settings save
 * and the migration would re-run on every boot).
 */
function writeConfigFile(out: Record<string, unknown>): void {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(stamp(out, CONFIG_SCHEMA), null, 2) + '\n');
}

export function updateAuthConfig(patch: Partial<AuthConfig>): AuthConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: AuthConfig = { ...cfg.auth, ...patch };
  const out = { ...file, auth: { ...(file.auth || {}), ...patch } } as any;
  writeConfigFile(out);
  Object.assign(cfg.auth, next);
  return cfg.auth;
}

export function ensureConfigFile(): void {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (!fs.existsSync(CONFIG_FILE)) {
      writeConfigFile(DEFAULTS as unknown as Record<string, unknown>);
    }
  } catch {}
}

// Persist a partial screen-share config (Settings → screen). Merges into the
// on-disk file (so unrelated keys survive) and patches the live `cfg` so the
// change takes effect without a restart. Env overrides still win at next boot.
export function updateScreenConfig(patch: Partial<ScreenConfig>): ScreenConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: ScreenConfig = { ...cfg.screen, ...patch };
  if (!next.vncPassword) delete next.vncPassword;
  const out = { ...file, screen: { ...(file.screen || {}), ...patch } } as any;
  if (!patch.vncPassword && 'vncPassword' in patch) delete out.screen.vncPassword;
  writeConfigFile(out);
  cfg.screen = next;
  return next;
}

// Persist a partial brain config (heartbeat on/off + interval). Same merge
// pattern as updateScreenConfig — unrelated keys survive, live `cfg` patches
// immediately so the change takes effect without a restart.
export function updateBrainConfig(patch: Partial<BrainConfig>): BrainConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: BrainConfig = { ...cfg.brain, ...patch };
  const out = { ...file, brain: next } as any;
  writeConfigFile(out);
  cfg.brain = next;
  return next;
}

// Settings › Connections › Notifications: the owner's WhatsApp target for notify.ts.
export function updateNotifyConfig(patch: Partial<NotifyConfig>): NotifyConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: NotifyConfig = { ...(cfg.notify || {}), ...patch };
  const out = { ...file, notify: { ...(file.notify || {}), ...patch } } as any;
  writeConfigFile(out);
  cfg.notify = next;
  return next;
}

// Persist a partial telemetry config (Settings toggle, wizard step, `bin/host`).
// Same merge pattern as updateBrainConfig. Note: env ARIGAMI_TELEMETRY and
// DO_NOT_TRACK still win at runtime — see server/telemetry.ts effective().
// UPD1: persist a partial host config (the Claude-CLI auto-update toggle).
export function updateHostConfig(patch: Partial<HostConfig>): HostConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: HostConfig = { ...cfg.host, ...patch };
  const out = { ...file, host: { ...(file.host || {}), ...patch } } as any;
  writeConfigFile(out);
  cfg.host = next;
  return next;
}

// Whether an engine is signed in on this host (registered by onboarding.ts, which owns the probes).
let engineReady: ((e: EngineName) => boolean) | null = null;
export function setEngineReadiness(fn: ((e: EngineName) => boolean) | null): void {
  engineReady = fn;
}

/** Is this engine installed and signed in here? Before onboarding.ts registers its probes every engine counts as connected. */
export function engineConnected(e: EngineName): boolean {
  try {
    return engineReady ? engineReady(e) : true;
  } catch {
    return false;
  }
}

/**
 * The host default engine; an unknown value reads as claude. A user who
 * connected only ONE engine must not get sessions on another (a Codex-only
 * host would otherwise spawn `claude` and hit "Not logged in"): when the
 * configured default is not connected, the first connected engine wins.
 */
export function defaultEngine(): EngineName {
  const want = asEngine(cfg.defaultEngine);
  if (!engineReady) return want;
  try {
    if (engineReady(want)) return want;
    return ENGINE_NAMES.find((e) => e !== want && engineReady!(e)) || want;
  } catch {
    return want;
  }
}

// Persist cfg.defaultEngine (Settings › Host); an unknown value falls back to claude.
export function updateDefaultEngine(engine: unknown): EngineName {
  ensureConfigFile();
  const next = asEngine(engine);
  writeConfigFile({ ...(loadFile() as Record<string, unknown>), defaultEngine: next });
  cfg.defaultEngine = next;
  return next;
}

export function updateTelemetryConfig(patch: Partial<TelemetryConfig>): TelemetryConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: TelemetryConfig = { ...cfg.telemetry, ...patch };
  const out = { ...file, telemetry: { ...(file.telemetry || {}), ...patch } } as any;
  writeConfigFile(out);
  cfg.telemetry = next;
  return next;
}

// Voice kill-switch + caps; a null cap removes it. Same merge pattern as updateTelemetryConfig.
export function updateVoiceConfig(patch: { enabled?: boolean; caps?: Record<string, number | null> }): VoiceConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const caps: Record<string, number> = { ...(cfg.voice?.caps || {}) };
  for (const [k, v] of Object.entries(patch.caps || {})) {
    if (v === null || !(Number(v) > 0)) delete caps[k];
    else caps[k] = Number(v);
  }
  const next: VoiceConfig = { enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cfg.voice?.enabled !== false, caps, ...(cfg.voice?.tts ? { tts: cfg.voice.tts } : {}), ...(cfg.voice?.realtime ? { realtime: cfg.voice.realtime } : {}) };
  writeConfigFile({ ...file, voice: next } as any);
  cfg.voice = next;
  return next;
}

// Stage 2 phone: owner number / PIN hash / public base; same merge pattern as updateNotifyConfig.
export function updateTelephonyConfig(patch: Partial<TelephonyConfig>): TelephonyConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: TelephonyConfig = { ...DEFAULTS.telephony, ...(cfg.telephony || {}), ...patch };
  if (!next.publicUrl) delete next.publicUrl;
  writeConfigFile({ ...file, telephony: next } as any);
  cfg.telephony = next;
  return next;
}

// LEARN1: persist a partial memory-learning config (mode / batch / age). Same
// merge pattern as updateHostConfig — unrelated keys survive, live `cfg` patches.
export function updateMemoryLearningConfig(patch: Partial<MemoryLearningConfig>): MemoryLearningConfig {
  ensureConfigFile();
  const file = loadFile() as Partial<Config>;
  const next: MemoryLearningConfig = { ...cfg.memory.learning, ...patch };
  const out = { ...file, memory: { ...(file.memory || {}), learning: { ...((file.memory as any)?.learning || {}), ...patch } } } as any;
  writeConfigFile(out);
  cfg.memory = { ...cfg.memory, learning: next };
  return next;
}
