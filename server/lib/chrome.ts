// Per-session Chrome (T8 §3-4): every session that opens a browser gets its
// own `--user-data-dir`, cloned from `<ARIGAMI_DIR>/chrome-base/` on first use —
// a shared profile can't work (Chrome locks it), but a shared LOGIN STATE
// should. So each session works on its own copy, and cookies/saved
// logins/local storage sync back to the base copy (a) right after a
// request_screen resolves with takenOver:true, and (b) at session delete —
// so the NEXT session's clone starts already logged in. Last-writer-wins,
// under a lock (see withLock) so two sessions closing at once can't
// interleave writes into chrome-base.
//
// Never `pkill chrome` — every session runs its own instance on its own
// X display; killing one by pid (closeChrome) never touches another
// session's or the global desktop's browser.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ARIGAMI_DIR } from './instance.js';
import { cfg } from './config.js';
import { supervise, killTree } from './children.js';
import * as state from '../state.js';
import { pickDriver } from './screen-driver.js';
import { chromeCandidates, findChromeBin } from './platform.js';

export const CHROME_BASE_DIR = path.join(ARIGAMI_DIR, 'chrome-base');
export const CHROME_SESSIONS_DIR = path.join(ARIGAMI_DIR, 'chrome-sessions');

export function chromeSessionDir(sessionId: string): string {
  return path.join(CHROME_SESSIONS_DIR, sessionId);
}

// A2: an agent (Team section) owns a persistent profile of its own —
// $ARIGAMI_DIR/agents/<slug>/browser/. Sessions born from the agent clone THAT
// (not chrome-base) on first open, and sync their logins back into it, so the
// agent keeps its own identity across sessions. Slug shape = agents.ts SLUG_RE
// (kept inline: agents.ts pulls in skills/bus, which chrome.ts must not).
const AGENT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export function agentBrowserDir(slug: string): string {
  if (!AGENT_SLUG_RE.test(slug)) throw new Error(`invalid agent slug: ${slug}`);
  return path.join(ARIGAMI_DIR, 'agents', slug, 'browser');
}

/** The agent slug a session was born from (metadata.agent), or null. */
export function agentOfSession(sessionId: string): string | null {
  const a = (state.getSession(sessionId)?.metadata as any)?.agent;
  return typeof a === 'string' && AGENT_SLUG_RE.test(a) ? a : null;
}

/** Where a session's profile copy is seeded from / synced to: the agent's profile, else chrome-base. */
export function profileSeedFor(sessionId: string): { dir: string; owner: string } {
  const slug = agentOfSession(sessionId);
  return slug ? { dir: agentBrowserDir(slug), owner: `agent:${slug}` } : { dir: CHROME_BASE_DIR, owner: 'global' };
}

function ensureBase(dir = CHROME_BASE_DIR): void {
  fs.mkdirSync(dir, { recursive: true });
}

// First open only — an existing profile is left alone so a session's own
// in-progress browsing (open tabs, a login mid-flow) survives a restart.
//
// A plain session's browser starts EMPTY. It used to start as a full copy of
// chrome-base, which handed every agent every login the owner had, with no
// say in it; logins now arrive one site at a time, only when the owner
// approves (login-vault.ts, request_login). A session born from an AGENT still
// starts from that agent's own profile — that is the agent's identity, which
// the owner set up for it deliberately.
export function ensureSessionProfile(sessionId: string): string {
  const dir = chromeSessionDir(sessionId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(CHROME_SESSIONS_DIR, { recursive: true });
    const seed = profileSeedFor(sessionId);
    if (seed.owner !== 'global') {
      ensureBase(seed.dir); // an agent's first-ever profile starts empty and is created here
      cloneProfile(seed.dir, dir);
    } else {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return dir;
}

/**
 * VAULT1: a session's Chrome never offers to save a password. A password the sign-in card filled would otherwise land
 * in the profile's `Login Data`, which `--password-store=basic` barely protects — and the profile is copied around
 * (agent seeds, My browser). Written before every launch (Chrome rewrites Preferences while it runs).
 */
export function disablePasswordSaving(profileDir: string): void {
  const file = path.join(profileDir, 'Default', 'Preferences');
  let prefs: Record<string, any> = {};
  try { prefs = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* a new profile */ }
  if (prefs.credentials_enable_service === false && prefs.profile?.password_manager_enabled === false) return;
  prefs.credentials_enable_service = false;
  prefs.credentials_enable_autosignin = false;
  prefs.profile = { ...(prefs.profile || {}), password_manager_enabled: false };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(prefs));
  } catch { /* best-effort: a read-only profile still launches */ }
}

// Caches and Chrome's own downloads are what make a profile hundreds of MB;
// none of them is identity, and Chrome rebuilds each on demand. What a login
// lives in — Cookies, Local Storage, Session Storage, IndexedDB, Login Data,
// Web Data, Preferences — is always copied.
export const CLONE_EXCLUDE = new Set([
  // HTTP / JS / GPU caches (per profile, under Default/)
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'GraphiteDawnCache', 'ShaderCache',
  // service-worker scripts and their CacheStorage; sites re-register them
  'Service Worker', 'CacheStorage', 'blob_storage',
  // component-updater downloads and on-device models (user-data-dir level)
  'optimization_guide_model_store', 'component_crx_cache', 'extensions_crx_cache', 'WasmTtsEngine', 'OnDeviceHeadSuggestModel', 'Safe Browsing',
  // crash dumps, metrics spill files, the profile lock of a running Chrome
  'Crashpad', 'BrowserMetrics', 'BrowserMetrics-spare.pma', 'SingletonLock', 'SingletonSocket', 'SingletonCookie',
]);

/** Copy a Chrome profile without what Chrome can rebuild (CLONE_EXCLUDE). Never writes `src`. */
export function cloneProfile(src: string, dest: string): void {
  fs.cpSync(src, dest, { recursive: true, filter: (p) => !CLONE_EXCLUDE.has(path.basename(p)) });
}

const running = new Map<string, ChildProcess>();

// ---- is it open, and can it be seen --------------------------------------------

/**
 * What the cockpit shows about a session's browser. `hidden` = it has no window (screen-driver-native.ts); `windowed` =
 * its window is on the owner's own screen. Neither = it is on the session's own virtual desktop.
 */
export type BrowserState = { open: boolean; hidden: boolean; windowed: boolean; at: number };
const launched = new Map<string, { hidden: boolean; windowed: boolean; at: number }>();
const wantsWindow = new Set<string>();
let onChange: (sessionId: string, st: BrowserState) => void = () => {};

/** Called on each start and end of a session's browser. */
export function onBrowserChange(fn: typeof onChange): void {
  onChange = fn;
}
export function browserState(sessionId: string): BrowserState {
  const l = launched.get(sessionId);
  return { open: isChromeRunning(sessionId), hidden: !!l?.hidden, windowed: !!l?.windowed, at: l?.at || 0 };
}
/** From its next start on, this session's browser is a real window (or hidden again). */
export function setWantsWindow(sessionId: string, on: boolean): void {
  if (on) wantsWindow.add(sessionId);
  else wantsWindow.delete(sessionId);
}

// B2/§7.4: the browser binary is abstracted behind CHROME_BIN — google-chrome
// on amd64, chromium on arm64 (the Docker image and install.sh both set it).
// Off Linux (or when nothing on PATH matches), lib/platform.ts's
// findChromeBin() also tries the macOS/Windows well-known install paths — see
// its comment for why a missing binary throws here instead of returning a
// name that only fails once spawn() gets it (silently: supervise() swallows
// the child's 'error' event, so openChrome() would otherwise report success).
export function chromeBin(): string {
  const found = findChromeBin();
  if (found) return found;
  throw new Error(
    `Chrome/Chromium not found — looked for: ${chromeCandidates().join(', ')}. Set CHROME_BIN to its full path.`
  );
}

// Inside a container the host runs as an unprivileged user without user
// namespaces, so Chrome's sandbox cannot start; `--no-sandbox` is the
// documented answer (compose gives it a 1g /dev/shm instead of SYS_ADMIN).
// Detected via /.dockerenv, a Kubernetes pod (KUBERNETES_SERVICE_HOST — containerd pods have no /.dockerenv, which
// is how every browser launch in a tenant pod used to die in Chrome's zygote), or an explicit CHROME_NO_SANDBOX=1 —
// never on a native host. CHROME_NO_SANDBOX=0 forces the sandbox on.
export function chromeExtraFlags(env: NodeJS.ProcessEnv = process.env, dockerenv: boolean = fs.existsSync('/.dockerenv')): string[] {
  if (env.CHROME_NO_SANDBOX === '0') return [];
  const inContainer = env.CHROME_NO_SANDBOX === '1' || dockerenv || !!env.KUBERNETES_SERVICE_HOST;
  return inContainer ? ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] : [];
}

// Chrome makes its singleton socket at $TMPDIR/.com.google.Chrome.XXXXXX/SingletonSocket, and a unix socket path is
// limited to 108 bytes. Measured with Chrome 153: a TMPDIR of 66 bytes starts, 67 aborts at once ("FATAL … Socket
// path too long") — and whoever waits for its DevTools port waits out the whole timeout. An Arigami session's own
// scratch TMPDIR is already ~62 bytes, so a host or a test started from a session lost every Chrome it launched.
export const CHROME_TMPDIR_MAX = 66;

/** The environment to start Chrome with: the same, with a short TMPDIR when the one given is too long for it. Pure. */
export function chromeEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const t = env.TMPDIR || '';
  if (platform === 'win32' || t.length <= CHROME_TMPDIR_MAX) return env;
  return { ...env, TMPDIR: '/tmp' };
}

export function isChromeRunning(sessionId: string): boolean {
  const p = running.get(sessionId);
  return !!(p && p.exitCode === null && !p.killed);
}

// Chrome downloads ~130 MB of on-device models and components into EVERY new
// profile within minutes of first launch — optimization_guide_model_store
// (history-embedding and page-hint models, ~46 MB), component_crx_cache,
// WasmTtsEngine, OnDeviceHeadSuggestModel — measured on a fresh temp profile.
// An agent's browser uses none of these features. Chrome reads only the LAST
// --disable-features switch, so this must stay the only one passed.
export const LEAN_PROFILE_FEATURES_OFF = [
  'OptimizationTargetPrediction',
  'OptimizationHintsFetching',
  'OptimizationHints',
  'OptimizationGuideOnDeviceModel',
  'HistoryEmbeddings',
  'PassageEmbeddings',
  'SegmentationPlatform',
];

/** Command line of a session's Chrome (before driver / sandbox flags). */
export function sessionChromeArgs(profileDir: string, url?: string): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    // Window sizing/positioning is driver-specific (see browserLaunch below):
    // x11's virtual screen wants --start-maximized, a native-window desktop
    // must NOT get it (it would take over the user's real monitor).
    // F8: loopback DevTools port (Chrome writes it to <profile>/DevToolsActivePort)
    // so the host can read the take-over browser's tabs / type into it — see chrome-cdp.ts.
    '--remote-debugging-port=0',
    // Reopened after an idle close (below) with the tabs it had.
    '--restore-last-session',
    // A long-lived session profile otherwise grows its cache without bound.
    '--disk-cache-size=52428800',
    `--disable-features=${LEAN_PROFILE_FEATURES_OFF.join(',')}`,
    ...(url ? [url] : []),
  ];
}

/** Open (or report already-open) this session's Chrome, on its own desktop and profile copy. */
export async function openChrome(sessionId: string, url?: string): Promise<{ display: string; pid: number; alreadyRunning: boolean }> {
  const s = state.getSession(sessionId);
  if (!s) throw new Error(`unknown session: ${sessionId}`);
  const driver = pickDriver();
  const handle = await driver.ensure(sessionId);
  const display = String(handle.display);
  const existing = running.get(sessionId);
  if (existing && isChromeRunning(sessionId)) return { display, pid: existing.pid!, alreadyRunning: true };

  const profileDir = ensureSessionProfile(sessionId);
  // A Chrome that died a moment ago may not have had its exit event yet: settle it first, so the log and the
  // reopen reason stay in order and its port file is gone before the new one is written.
  if (existing) onChromeExit(sessionId, existing, profileDir, existing.exitCode, existing.signalCode);
  try { fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true }); } catch {}
  disablePasswordSaving(profileDir);
  const args = sessionChromeArgs(profileDir, url);
  const { env, extraArgs, hidden } = await driver.browserLaunch(sessionId, { window: wantsWindow.has(sessionId) });
  const child = spawn(chromeBin(), chromeExtraFlags().concat(extraArgs, args), {
    env: chromeEnv(env),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  supervise(child, `browser:${sessionId}`);
  child.on('exit', (code, signal) => onChromeExit(sessionId, child, profileDir, code, signal));
  running.set(sessionId, child);
  launched.set(sessionId, { hidden: !!hidden, windowed: !hidden && driver.id !== 'x11', at: Date.now() });
  touch(sessionId);
  const prev = lastStop.get(sessionId);
  chromeLog(`[chrome] started the browser of ${sessionId} (pid ${child.pid}) — ${prev ? `reopened after: ${prev}` : 'first open'}${hidden ? ' (hidden)' : ''}`);
  onChange(sessionId, browserState(sessionId));
  return { display, pid: child.pid!, alreadyRunning: false };
}

// ---- stop/restart log -------------------------------------------------------------
//
// Every start, stop and unexpected exit of a session Chrome is logged with its
// reason, to the host's stdout and to <ARIGAMI_DIR>/logs/chrome.log (readable
// without access to the service journal).

const CHROME_LOG = path.join(ARIGAMI_DIR, 'logs', 'chrome.log');
const CHROME_LOG_MAX = 1024 * 1024;
const stopReason = new Map<ChildProcess, string>();
const lastStop = new Map<string, string>();

export function chromeLog(line: string): void {
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(CHROME_LOG), { recursive: true });
    if ((fs.statSync(CHROME_LOG, { throwIfNoEntry: false })?.size ?? 0) > CHROME_LOG_MAX) fs.renameSync(CHROME_LOG, `${CHROME_LOG}.1`);
    fs.appendFileSync(CHROME_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

/** Mark the stop as the host's own, with why, before signalling the process. */
function markStop(sessionId: string, child: ChildProcess, reason: string): void {
  stopReason.set(child, reason);
  lastStop.set(sessionId, reason);
  chromeLog(`[chrome] stopping the browser of ${sessionId} (pid ${child.pid}) — ${reason}`);
}

const settled = new WeakSet<ChildProcess>();

function onChromeExit(sessionId: string, child: ChildProcess, profileDir: string, code: number | null, signal: NodeJS.Signals | null): void {
  if (settled.has(child)) return;
  settled.add(child);
  const asked = stopReason.get(child);
  stopReason.delete(child);
  if (!asked) {
    const why = `exited on its own (code ${code}, signal ${signal})`;
    lastStop.set(sessionId, why);
    chromeLog(`[chrome] the browser of ${sessionId} (pid ${child.pid}) ${why}`);
  }
  if (running.get(sessionId) !== child && running.has(sessionId)) return; // a newer Chrome already owns the profile
  running.delete(sessionId);
  onChange(sessionId, { ...browserState(sessionId), open: false });
  // A dead port in DevToolsActivePort reads as ECONNREFUSED; no file reads as "call browser_open".
  try { fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true }); } catch {}
}

// ---- idle close -----------------------------------------------------------------
//
// A session's Chrome costs 650 MB-1.1 GB and mostly sits idle between the
// agent's browser steps. Close it after IDLE_MS without use; the next browser
// step reopens it (browser-actions.ts) with the same profile and its tabs, so
// logins and open pages survive. Never while a human may be looking at it: an
// open take-over request, or a take-over that ended recently, keeps it up.
// "Use" is not only the host's browser_* steps: an agent script driving the
// browser straight over CDP (Playwright connectOverCDP on DevToolsActivePort)
// never passes through the host, so before closing, the closer asks Chrome
// itself — a page with a DevTools client attached, or tabs that changed since
// the last look, counts as use.

const lastUse = new Map<string, number>();
export const IDLE_MS = Number(process.env.ARIGAMI_BROWSER_IDLE_MS) || Number(cfg.screen?.browserIdleMs) || 10 * 60_000;

/** Record that this session's browser was just used (every browser_* step calls it). */
export function touch(sessionId: string): void {
  lastUse.set(sessionId, Date.now());
}

/**
 * Stop Chrome cleanly: Browser.close over DevTools lets it flush cookies and
 * storage and write its session (for --restore-last-session); SIGTERM/SIGKILL
 * only if it does not go.
 */
export async function closeChromeGracefully(sessionId: string, port: number | null, reason: string): Promise<void> {
  const child = running.get(sessionId);
  if (!child) return;
  markStop(sessionId, child, reason);
  if (port) {
    try {
      const v = (await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).json()) as any;
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise<void>((res) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
          setTimeout(res, 200);
        };
        ws.onerror = () => res();
      });
      const t0 = Date.now();
      while (child.exitCode === null && Date.now() - t0 < 6000) await new Promise((r) => setTimeout(r, 100));
    } catch {
      /* fall through to the signal */
    }
  }
  if (child.exitCode === null) killTree(child.pid);
  if (running.get(sessionId) === child) running.delete(sessionId); // never a Chrome started while this one was closing
}

/** Sessions whose browser should close now. Pure — the caller supplies what a human is doing. */
export function idleCandidates(now: number, humanBusy: (sessionId: string) => boolean): string[] {
  const out: string[] = [];
  for (const id of running.keys()) {
    if (!isChromeRunning(id)) continue;
    const last = lastUse.get(id) ?? 0;
    if (now - last < IDLE_MS) continue;
    if (humanBusy(id)) continue;
    out.push(id);
  }
  return out;
}

/** What Chrome itself says about its use: pages with a DevTools client attached, and a fingerprint of its tabs. */
export type CdpActivity = { attached: number; tabs: string };

/** Ask a Chrome over its browser endpoint (which attaches to no page itself); null when it does not answer. */
export async function cdpActivity(port: number, timeoutMs = 2000): Promise<CdpActivity | null> {
  try {
    const v = (await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })).json()) as any;
    const infos = await new Promise<any[]>((resolve, reject) => {
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('timeout')); }, timeoutMs);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
      ws.onerror = () => { clearTimeout(t); reject(new Error('socket error')); };
      ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.id !== 1) return;
        clearTimeout(t);
        ws.close();
        resolve(m.result?.targetInfos || []);
      };
    });
    const pages = infos.filter((t) => t.type === 'page');
    return { attached: pages.filter((t) => t.attached).length, tabs: pages.map((t) => `${t.targetId} ${t.url} ${t.title}`).sort().join('\n') };
  } catch {
    return null;
  }
}

/** Why an idle candidate must stay up after all, or null to close it. Pure. */
export function keepForActivity(now: CdpActivity | null, before: CdpActivity | undefined): string | null {
  if (!now) return null;
  if (now.attached > 0) return `${now.attached} page(s) have a DevTools client attached`;
  if (before && before.tabs !== now.tabs) return 'its tabs changed since the last check';
  return null;
}

/**
 * A DevTools client of the HOST's own (the cockpit's live view, the dialog watcher). It says nothing about use, but
 * Chrome counts it like any other, so it lets go of the page while the idle closer asks.
 */
export interface HostClient { pause(): void; resume(): void }
const hostClients = new Map<string, Set<HostClient>>();
export function addHostClient(sessionId: string, client: HostClient): () => void {
  const set = hostClients.get(sessionId) || new Set<HostClient>();
  hostClients.set(sessionId, set.add(client));
  return () => {
    set.delete(client);
    if (!set.size && hostClients.get(sessionId) === set) hostClients.delete(sessionId);
  };
}
async function withoutHostClients<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const mine = [...(hostClients.get(sessionId) || [])];
  if (!mine.length) return fn();
  for (const c of mine) c.pause();
  await new Promise((r) => setTimeout(r, 200)); // Chrome notices a closed socket a moment later
  try {
    return await fn();
  } finally {
    for (const c of mine) c.resume();
  }
}

export function startIdleCloser(
  humanBusy: (sessionId: string) => boolean,
  portOf: (sessionId: string) => number | null,
  probe: (port: number) => Promise<CdpActivity | null> = cdpActivity,
  intervalMs = 60_000,
): () => void {
  const seen = new Map<string, CdpActivity>();
  let busy = false; // a graceful close can outlast the interval; a second tick would close the same Chrome again
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const id of seen.keys()) if (!running.has(id)) seen.delete(id);
      for (const id of [...running.keys()]) {
        // Used lately: it stays up whatever Chrome says, so the host's own clients are not disturbed to ask.
        if (hostClients.has(id) && Date.now() - (lastUse.get(id) ?? 0) < IDLE_MS) continue;
        const port = portOf(id);
        const now = port ? await withoutHostClients(id, () => probe(port)) : null;
        if (keepForActivity(now, seen.get(id))) touch(id);
        if (now) seen.set(id, now);
      }
      for (const id of idleCandidates(Date.now(), humanBusy)) {
        await closeChromeGracefully(id, portOf(id), `idle close: no browser step, DevTools client or tab change for ${IDLE_MS >= 60_000 ? `${Math.round(IDLE_MS / 60_000)} min` : `${Math.round(IDLE_MS / 1000)} s`}; it reopens on the next browser step`).catch(() => {});
        seen.delete(id);
      }
    } finally {
      busy = false;
    }
  };
  const t = setInterval(() => void tick(), intervalMs);
  t.unref?.();
  return () => clearInterval(t);
}

/** Kill THIS session's Chrome, if running — never touches any other process. */
export function closeChrome(sessionId: string, reason: string): void {
  const child = running.get(sessionId);
  if (!child) return;
  markStop(sessionId, child, reason);
  killTree(child.pid);
  if (running.get(sessionId) === child) running.delete(sessionId);
}

// ---- Sync back to chrome-base (T8 §4) ---------------------------------------

const SYNC_PATHS = ['Default/Cookies', 'Default/Login Data', 'Default/Local Storage'];
const LOCK_STALE_MS = 10_000;

// Directory-create-as-mutex: mkdir is atomic, so the first caller to succeed
// holds the lock; everyone else retries (non-blocking — a setTimeout wait,
// not a busy loop, so it never stalls the server's event loop) until it's
// free or a stuck holder's lock is old enough to be considered crashed.
async function withLock<T>(target: string, fn: () => T, timeoutMs = 5000): Promise<T> {
  ensureBase(target);
  const LOCK_DIR = path.join(target, '.sync.lock');
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      break;
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(LOCK_DIR);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); continue; }
      } catch { continue; }
      if (Date.now() - start > timeoutMs) throw new Error('chrome-base sync lock timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(LOCK_DIR, { recursive: true, force: true }); } catch {}
  }
}

function copySyncPaths(src: string, target: string, sessionId: string): string[] {
  const synced: string[] = [];
  for (const rel of SYNC_PATHS) {
    const from = path.join(src, rel);
    const to = path.join(target, rel);
    if (!fs.existsSync(from)) continue;
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true });
      synced.push(rel);
    } catch (e) {
      console.error(`[chrome] sync ${rel} for ${sessionId} failed:`, (e as Error).message);
    }
  }
  return synced;
}

/**
 * Copy cookies/saved logins/local storage from an AGENT session's profile back
 * into the agent's own browser/ (A2) — the agent's identity. Last-writer-wins
 * under a per-target lock. No-op if the session never opened a browser.
 *
 * It never writes chrome-base, the owner's own profile: that used to be the
 * default for plain sessions and an opt-in (`shared`) for agents, and it is how
 * logins overwrote each other. A login reaches the owner's browser only through
 * login-vault.ts's saveToVault — one site, after the owner approved it.
 */
export async function syncProfileToBase(sessionId: string): Promise<{ ok: boolean; synced: string[]; targets: string[] }> {
  const src = chromeSessionDir(sessionId);
  if (!fs.existsSync(src)) return { ok: false, synced: [], targets: [] };
  const seed = profileSeedFor(sessionId);
  if (seed.owner === 'global') return { ok: false, synced: [], targets: [] };
  const targets = [seed];
  let synced: string[] = [];
  for (const t of targets) synced = await withLock(t.dir, () => copySyncPaths(src, t.dir, sessionId));
  return { ok: true, synced, targets: targets.map((t) => t.owner) };
}

/**
 * F6: the Google account signed in on a Chrome profile, read from the
 * profile's Preferences (`account_info[].email` — Chrome records the web
 * sign-in there; no cookies or secrets are touched). Looks at the session's
 * own copy first, then chrome-base (the take-over sync just wrote it there).
 * null = no Google web session found.
 */
export function googleAccountEmail(sessionId?: string | null): string | null {
  // A2: a session born from an agent falls back to the AGENT's profile, never chrome-base
  // (the agent's identity is its own; the shared one must not leak in).
  const agent = sessionId ? agentOfSession(sessionId) : null;
  const dirs = [sessionId ? chromeSessionDir(sessionId) : null, agent ? agentBrowserDir(agent) : CHROME_BASE_DIR].filter(Boolean) as string[];
  for (const d of dirs) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(d, 'Default', 'Preferences'), 'utf8'));
      const infos: any[] = Array.isArray(j?.account_info) ? j.account_info : [];
      const email = infos.map((a) => String(a?.email || '').trim().toLowerCase()).find((e) => /^[^\s@]+@[^\s@]+$/.test(e));
      if (email) return email;
    } catch {
      /* no profile / malformed */
    }
  }
  return null;
}

export function removeSessionProfile(sessionId: string): void {
  try { fs.rmSync(chromeSessionDir(sessionId), { recursive: true, force: true }); } catch {}
}
