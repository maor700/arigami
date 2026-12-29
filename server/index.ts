// FIRST — defines process.env.HOME on Windows. Every `~` path below (config,
// state, chat, repos) is resolved at module-eval time, so this must land before
// any of them are imported.
import './lib/platform.js';
import http, { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { COMPRESS_MIN, compress, compressibleType, pickEncoding } from './lib/http-compress.js';
import { resourceRoot } from './lib/resource-root.js';
import { startChatIndex } from './chat-index.js';
import { cfg, CHAT_DIR, ensureConfigFile, flushState, listSessions, getSession, patchSession, moveSessionCwd, untildify, interruptedAtBoot } from './state.js';
import * as api from './api.js';
import * as bus from './bus.js';
import { trackSocket } from './org-access.js';
import * as vnc from './vnc.js';
import * as screencast from './screencast.js';
import { killAll, kickAutoPlayAll, restoreQueuedTurns, appendChat, isRunning, noteInterrupted } from './claude.js';
// Side-effect import: server/codex.ts calls registerEngine() at module load, the
// same way claude.js does at the bottom of its own file. It has to be imported
// from HERE and not from claude.js — codex.ts imports claude.js, so the reverse
// edge would be a cycle. Without this line pickEngine() throws "engine not
// implemented: codex" for every session that asked for it.
import './codex.js';
import './codex-app.js'; // re-registers 'codex' on app-server unless cfg.codexTransport is 'exec'
import './gemini-acp.js'; // registers 'gemini' (agy acp)
import { migrateLegacyMcpRegistration, autoStartBridge, stopBridge } from './whatsapp-bridge.js';
import { sweepOrphans, HOST_ID } from './lib/children.js';
import { claimHost, releaseHost } from './lib/hostlock.js';
import { ARIGAMI_DIR, IS_DEFAULT_INSTANCE } from './lib/instance.js';
import { flush as flushTriggers } from './triggers.js';
import * as artifacts from './artifacts.js';
import * as extServe from './ext-serve.js';
import { setDrainHandler, healthBody } from './host-control.js';
import { validateAuthBind } from './lib/config.js';
import { auth, requestPath } from './auth.js';
import * as sbx from './lib/sandbox.js';
import * as restrictedRepo from './lib/restricted-repo.js';
import { setRoute } from './lib/written-tree.js';
import { setSandboxRun as setGitRun } from './git.js';
import { setSandboxRun as setMergeRun } from './merge.js';
import { libraryOf } from './session-profile.js';
// K2: share-token gate for cookie-less artifact links (see auth.ts ShareGate).
auth.setShareGate(artifacts.shareGate);
// EXT3: the same gate for an extension tab's own assets — the sandboxed page
// has an opaque origin and cannot send the cookie (see server/ext-serve.ts).
auth.setExtGate(extServe.shareGate);

// Host-initiated git/install in a RESTRICTED session's tree must run in its sandbox, not on the host (its .git/config,
// hooks and package.json scripts would otherwise execute as the host). Wired
// before anything else runs, in EVERY mode (with the sandbox off, a tree a restricted session once wrote is refused), and
// not in a promise whose failure is only logged. A cwd no restricted session wrote returns null: the host, unchanged.
sbx.setSandboxRunDeps(() => listSessions() as unknown as import('./lib/sandbox.js').SessionLite[], (p) => untildify(p) ?? p,
  { running: isRunning, say: (id, text) => { try { appendChat(id, { kind: 'system', text }); } catch {} } });
setRoute((cwd, argv, opts) => sbx.routeRun(cwd, argv, opts));
setGitRun((cwd, argv, opts) => sbx.routeRun(cwd, argv, opts));
setMergeRun((cwd, argv, opts) => sbx.routeRun(cwd, argv, opts));
// a restricted session works in a repo or folder of its own, made before its first turn (lib/restricted-repo.ts)
restrictedRepo.wire({
  getSession: (id) => getSession(id) as unknown as import('./lib/restricted-repo.js').SessionLike | null,
  sessions: () => listSessions() as unknown as import('./lib/restricted-repo.js').SessionLike[],
  patchSession: (id, patch) => { patchSession(id, patch, { host: true }); },
  setCwd: (id, cwd) => { moveSessionCwd(id, cwd); },
  routeRun: (cwd, argv, opts) => sbx.routeRun(cwd, argv, opts),
  sidecar: cfg.sandbox?.mode === 'sidecar',
  workRoots: cfg.sandbox?.workRoots || [],
  untildify: (p) => untildify(p) ?? p,
  libraryOf,
  say: (id, text) => { try { appendChat(id, { kind: 'system', text }); } catch {} },
});

const ROOT = resourceRoot();
const WEB_DIST = path.join(ROOT, 'web', 'dist');
// EXT: the browser tab SDK, served from the repo (sdk/browser/ext-sdk.js) at a
// stable path every extension page can <script src> — see sdk/README.md.
const EXT_SDK_FILE = path.join(ROOT, 'sdk', 'browser', 'ext-sdk.js');

// Desktop packaging (bun build --compile): inside a compiled binary there is
// no `bun` on PATH, so server/lib/bun-exec.ts re-execs THIS SAME binary with
// `--mcp <kind>` instead of `bun mcp/<file>.js` to run one of the mcp/*.js
// helper scripts. Must be the very first thing checked — before config-dir
// creation, the host lock or the port bind below — because these subprocesses
// spawn once per Claude Code session/tool-call and must never touch host
// state or compete for the port. `await new Promise(() => {})` permanently
// parks this module's own evaluation right here (never falling through to
// the server bootstrap below) while the imported script's own listeners
// (stdio for host-mcp.js/ext-mcp.js; policy-hook.js calls process.exit
// itself) keep the process alive on their own.
{
  const mcpIdx = process.argv.indexOf('--mcp');
  if (mcpIdx !== -1) {
    const MCP_FILES: Record<string, string> = { host: 'host-mcp.js', policy: 'policy-hook.js', ext: 'ext-mcp.js' };
    const kind = process.argv[mcpIdx + 1];
    const file = MCP_FILES[kind];
    if (!file) {
      console.error(`[host] unknown --mcp kind: ${kind}`);
      process.exit(1);
    }
    // Rewrite argv so the target script sees the same relative layout it
    // would under `bun mcp/<file>.js [...args]` (ext-mcp.js reads its module
    // path from argv[2]).
    process.argv = [process.argv[0], path.join(ROOT, 'mcp', file), ...process.argv.slice(mcpIdx + 2)];
    await import(path.join(ROOT, 'mcp', file));
    await new Promise(() => {});
  }
}

try {
  ensureConfigFile?.();
  // S1 (minimal onboarding): the default cwd is an empty workspace under the
  // data dir so "Connect Claude → Start" works with zero repos configured.
  try { fs.mkdirSync(cfg.defaultCwd, { recursive: true }); } catch {}
  try { fs.mkdirSync(cfg.reposDir, { recursive: true }); } catch {} // the home chat of an agent opens here
} catch {}

// K8S-1 (PRD-ARIGAMI-K8S.md §2): a provisioner customises a fresh instance by
// setting ARIGAMI_BUNDLE=<source> in the pod env — no wizard, no host bearer
// to call POST /__api/profiles/apply with. Must land before the trigger
// scheduler starts below (so the bundle's own cron jobs are live from tick
// one) and before server.listen() (so a readiness probe never sees "up"
// before the tenant's harness is configured). Errors are logged, not thrown —
// same as every other bootstrap step here: a bad ARIGAMI_BUNDLE shouldn't
// brick the pod.
if (process.env.ARIGAMI_BUNDLE) {
  try {
    const pf = await import('./profiles.js');
    const tr = await import('./triggers.js');
    tr.load();
    const rep = await pf.applyBundleEnv();
    tr.flush();
    if (rep) console.log(`[host] ARIGAMI_BUNDLE applied: "${rep.name}"${rep.errors.length ? ` (${rep.errors.length} errors)` : ''}`);
  } catch (e) {
    console.error('[host] ARIGAMI_BUNDLE apply failed:', (e as Error)?.message);
  }
}

// Populated once the loader has been imported (below); the /__ext resolver
// needs a synchronous handle and the route must 404 before that, not await.
let extensionsMod: typeof import('./extensions.js') | null = null;

interface ProxyModule {
  createProxy: (opts: any) => any;
  hasTarget?: (req: IncomingMessage) => boolean;
}

interface PagesModule {
  handlePage: (req: IncomingMessage, res: ServerResponse) => boolean;
}

interface Proxy {
  handle?: (req: IncomingMessage, res: ServerResponse) => void;
  handleUpgrade?: (req: IncomingMessage, socket: any, head: Buffer) => void;
  hasTarget?: (req: IncomingMessage) => boolean;
}

let proxy: Proxy | null = null;
let hasTarget: (req: IncomingMessage) => boolean = (): boolean => false;

try {
  const mod = (await import('./proxy.js')) as ProxyModule;
  // proxy.sites: the sibling origins extensions declare for a proxied site (docs/EXTENSIONS.md)
  const extMod = await import('./extensions.js');
  proxy = mod.createProxy({ cfg, sites: () => extMod.proxySites() } as any);
  if (typeof mod.hasTarget === 'function')
    hasTarget = (req: IncomingMessage) => mod.hasTarget!(req);
  else if (typeof proxy?.hasTarget === 'function')
    hasTarget = (req: IncomingMessage) => proxy!.hasTarget!(req);
} catch (e) {
  const error = e instanceof Error ? e : new Error(String(e));
  console.error('[host] proxy.ts unavailable — proxying disabled:', error.message);
}

let handlePage: (req: IncomingMessage, res: ServerResponse) => boolean =
  (): boolean => false;
try {
  const mod = (await import('./pages.js')) as PagesModule & {
    setLiveTicketFetcher?: (fn: (id: string) => Promise<unknown>) => void;
  };
  handlePage = mod.handlePage;
  // Back the /__ticket page (pending-task preview, Linear session tab) with the
  // SAME Linear MCP OAuth credential the launcher uses, so an uncached ticket
  // still loads when connected to Linear (pages.js can't import linear-mcp).
  mod.setLiveTicketFetcher?.(async (id: string) => {
    const mcp = (await import('./linear-mcp.js')) as any;
    if (!mcp.status().connected) return null;
    // get_issue carries no comments: fetch them alongside (a failure there still shows the ticket)
    const [issue, comments] = await Promise.all([mcp.getIssue(id), mcp.listComments(id).catch(() => [])]);
    return issue && typeof issue === 'object' ? { ...issue, comments } : issue;
  });
} catch (e) {
  const error = e instanceof Error ? e : new Error(String(e));
  console.error('[host] pages.js unavailable — host pages disabled:', error.message);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

// EXT3: teach ext-serve.ts which extensions may be served — loaded, enabled
// and actually declaring a tab, a card or a status; everything else is a 404, so a stray directory
// under user/extensions is never publicly readable and an asset token stops
// working the moment its extension is disabled. Null until the loader is
// imported below (the route 404s in that window, as it did before).
extServe.setResolver((name) => {
  const ext = extensionsMod?.getExtension(name);
  if (!ext || ext.state !== 'loaded' || !(ext.manifest?.tabs?.length || ext.manifest?.cards?.length || ext.manifest?.statuses?.length)) return null;
  return path.join(ext.dir, 'ui');
});
// …and which of them the human granted the TRUSTED tier (manifest asked AND
// extensions.json agreed). False until the loader is imported, on a disable, and
// on anything unknown — the sandbox is what you fall back to.
extServe.setTrustResolver((name) => extensionsMod?.getExtension(name)?.trusted === true);

function serveHost(pathname: string, res: ServerResponse): void {
  let rel = pathname.replace(/^\/__host\/?/, '') || 'index.html';
  let file = path.normalize(path.join(WEB_DIST, rel));
  // Prefix check needs a separator boundary, else a sibling like
  // `web/dist-secrets` (reachable via `/__host/../dist-secrets/x`) would pass.
  if (file !== WEB_DIST && !file.startsWith(WEB_DIST + path.sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(WEB_DIST, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><title>Arigami</title><body style="font-family:system-ui;padding:40px"><h1>Arigami</h1><p>UI not built yet — run <code>bun run build:web</code>. The API is live at <a href="/__api/sessions">/__api/sessions</a>.</p>'
    );
    return;
  }
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  // RESUME: the bundle is ~2.5MB of JS — on a phone link that is the cold load.
  // Text assets go out gzip/br (packed once per file version, kept in memory).
  const enc = compressibleType(type) ? pickEncoding((res as any).req?.headers?.['accept-encoding']) : null;
  const packed = enc ? packedAsset(file, enc) : null;
  if (packed) {
    res.writeHead(200, { 'content-type': type, 'content-encoding': enc!, 'content-length': packed.length, vary: 'Accept-Encoding' });
    res.end(packed);
    return;
  }
  res.writeHead(200, { 'content-type': type, ...(compressibleType(type) ? { vary: 'Accept-Encoding' } : {}) });
  fs.createReadStream(file).pipe(res);
}

const assetCache = new Map<string, { key: string; body: Buffer | null }>();
function packedAsset(file: string, enc: 'br' | 'gzip'): Buffer | null {
  try {
    const st = fs.statSync(file);
    if (st.size < COMPRESS_MIN || st.size > 20e6) return null;
    const key = `${st.mtimeMs}:${st.size}`;
    const id = `${enc}:${file}`;
    const hit = assetCache.get(id);
    if (hit && hit.key === key) return hit.body;
    const body = compress(fs.readFileSync(file), enc, 'max');
    if (assetCache.size > 400) assetCache.clear();
    assetCache.set(id, { key, body });
    return body;
  } catch {
    return null;
  }
}

const server = http.createServer(
  (req: IncomingMessage, res: ServerResponse) => {
    // Baseline hardening headers on every response of this origin (artifacts add their own CSP on top).
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    const pathname = requestPath(req.url).path;
    // C1: auth gate before ANY routing. Sets req.auth (the principal) and
    // answers 401/302 itself for everything outside the small public allowlist
    // (auth.ts isPublicPath). The proxy, host pages and /__artifacts (A1/K2)
    // are all behind it — one origin, one cookie.
    if (auth.gate(req, res)) return;
    if (pathname === '/__health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      // K8S-3: loopback callers also get busySessions (host-control.healthBody)
      // — the tenant-upgrade idle gate; never exposed through the ingress.
      res.end(JSON.stringify(healthBody(req.socket.remoteAddress)));
      return;
    }
    if (pathname.startsWith('/__api/') || pathname.startsWith('/__mcp/')) {
      api.handle(req, res);
      return;
    }
    if (pathname === '/__host' || pathname.startsWith('/__host/')) {
      serveHost(pathname, res);
      return;
    }
    // Published artifacts (A1) — static snapshots, sandboxed CSP, traversal-
    // guarded. Must precede handlePage/proxy so a pinned SW target can't
    // swallow it (also listed in the SW SKIP list, proxy.ts).
    // K2: a valid `?t=` share token passed auth.gate via artifacts.shareGate
    // and left `req.share` — artifacts.serve pins that grant to one artifact
    // and one version.
    if (pathname === '/__artifacts' || pathname.startsWith('/__artifacts/')) {
      try {
        if (artifacts.serve(req, res)) return;
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('artifact error: ' + (e as Error).message);
        return;
      }
    }
    // EXT: the tab SDK and the extension UI mounts. Both must sit BEFORE
    // handlePage/proxy — a pinned proxy target would otherwise swallow them.
    if (pathname === '/__ext-sdk.js') {
      try {
        const st = fs.statSync(EXT_SDK_FILE);
        res.writeHead(200, {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          etag: `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`,
        });
        fs.createReadStream(EXT_SDK_FILE).pipe(res);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (pathname === '/__ext' || pathname.startsWith('/__ext/')) {
      try {
        if (extServe.serve(req, res)) return;
      } catch (e) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('extension error: ' + (e as Error).message);
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }
    if (pathname === '/') {
      let pinned = false;
      try {
        pinned = !!hasTarget(req);
      } catch {}
      // `/` is public so a fresh visitor reaches the login. A pinned proxy target (?__target= / X-Poc-Target) makes the
      // host fetch an arbitrary URL for the caller — that is for a signed-in user only, never anonymous (SSRF).
      if (pinned && !(req as any).auth) {
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'unauthorized', login: '/__host/' }));
        return;
      }
      if (!pinned) {
        res.writeHead(302, { location: '/__host/' });
        res.end();
        return;
      }
    }
    // Past this point is the dev-server proxy / host pages: never for an anonymous caller (the only public path
    // that may reach here is the service-worker script itself).
    if (!(req as any).auth && pathname !== '/__poc-sw.js') {
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'unauthorized', login: '/__host/' }));
      return;
    }
    try {
      if (handlePage(req, res)) return;
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('host page error: ' + error.message);
      return;
    }
    if (proxy?.handle) {
      try {
        proxy.handle(req, res);
      } catch (e) {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('proxy error: ' + (e as Error).message);
      }
      return;
    }
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('arigami: proxy not available');
  }
);

server.on(
  'upgrade',
  (req: IncomingMessage, socket: any, head: Buffer) => {
    // A throw in this handler is an uncaught exception on the 'upgrade' event
    // and kills the process (with it, every running Claude session). Guard it.
    try {
      const pathname = requestPath(req.url).path;
      // Stage 2 phone: Twilio's media stream carries no cookie; its `start` must present the one-time token (voice-phone-bridge.ts).
      if (api.phoneStreamUpgrade(req, socket, head)) return;
      // C1: /__ws, /__vnc, /__screencast and the SW proxy's websockets all
      // need the cookie (or an internal bearer) — an anonymous upgrade is
      // answered 401 + closed.
      if (auth.gateUpgrade(req, socket)) return;
      // Shared workspaces: remember whose socket this is, so revoking a member closes it (server/org-access.ts).
      const who = (req as any).auth;
      if (who?.kind === 'user' && who.user?.id) trackSocket(who.user.id, socket);
      if (pathname === '/__ws') return bus.handleUpgrade(req, socket, head);
      if (pathname === '/__vnc') return vnc.handleUpgrade(req, socket, head);
      // native-window's live view (no VNC server to bridge to there) — see screencast.ts.
      if (pathname === '/__screencast') return screencast.handleUpgrade(req, socket, head);
      if (proxy?.handleUpgrade) return proxy.handleUpgrade(req, socket, head);
      socket.destroy();
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      console.error('[host] upgrade handler error:', error.message);
      try {
        socket.destroy();
      } catch {}
    }
  }
);

// Fail-closed (SPEC §7.9): auth off + non-loopback bind is refused outright.
{
  const bad = validateAuthBind(cfg);
  if (bad) {
    console.error('[host] refusing to start: ' + bad);
    process.exit(2);
  }
}

// FIRST, before anything destructive: refuse to boot if this identity
// (ARIGAMI_DIR + port) is already being served. A second copy of a live host
// must never reach sweepOrphans() — that sweep kills every session of the
// running host (T5). Nothing below runs unless we own this identity.
try {
  await claimHost(cfg.port);
  console.log(`[host] instance ${HOST_ID}${IS_DEFAULT_INSTANCE ? ' (default)' : ' (isolated: ' + ARIGAMI_DIR + ')'}`);
} catch (e) {
  console.error('[host] refusing to start: ' + ((e as Error)?.message || e));
  process.exit(2);
}

// BEFORE listen: a child left over from a previous run may still hold the
// listening socket it inherited from us (Windows), which keeps the port bound to
// a pid that no longer exists — every subsequent start would fail to bind until
// a reboot. Sweeping first turns that into a self-healing restart. Only records
// carrying OUR hostId are candidates (see lib/children.ts planSweep).
try {
  const swept = sweepOrphans();
  if (swept) console.log(`[host] swept ${swept} orphaned process tree(s) from a previous run`);
} catch (e) {
  console.error('[host] orphan sweep failed:', (e as Error)?.message);
}

// The recurring half of teardown: whatever a deleted session left behind —
// processes still carrying its marker, its scratch dir, browser profile and
// transcript — is removed on a timer by the host, never by an agent deciding
// what counts as leftovers (see reap.ts).
(await import('./reap.js')).startSweeper((m) => console.log(m));
// A grant the host holds must not keep a same-named twin in Claude Code's own
// config (it stops the host's entry from connecting) — clear any left over.
setTimeout(() => void import('./api.js').then((a: any) => a.sweepCliTwins()).catch(() => {}), 5_000).unref?.();

// A session's idle Chrome closes after screen.browserIdleMs / ARIGAMI_BROWSER_IDLE_MS (10 min) and
// reopens on its next browser step — unless a human may be looking at it or a DevTools client drives it.
{
  const chromeMod = await import('./lib/chrome.js');
  const cdpMod = await import('./lib/chrome-cdp.js');
  const apiMod = await import('./api.js');
  chromeMod.startIdleCloser((id) => apiMod.hasOpenScreenRequest(id), (id) => cdpMod.cdpPort(id));
}

// A bind failure is the single most confusing way for the host to die — say what
// it actually means, including the "owner is already dead" case.
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e?.code === 'EADDRINUSE' || e?.code === 'EACCES') {
    console.error(
      `[host] cannot bind :${cfg.port} (${e.code}). Something already holds it — ` +
        `if the owning pid no longer exists, an orphaned child is still holding the ` +
        `socket it inherited: run \`bin/host.ps1 stop\` (Windows) or \`bin/host stop\` to sweep, ` +
        `or set a different port in ${cfg.configFile}.`
    );
    process.exit(1);
  }
  console.error('[host] server error:', e?.message || e);
});

// Restricted sessions in containers (lib/sandbox.ts, docs/SANDBOX.md) — only with sandbox.mode 'docker'; nothing of
// it exists otherwise. Their way back to this host is a second listener that takes a sandboxed session's own token
// and nothing else, then hands the request to the very same handler as the main server.
if (cfg.sandbox?.mode === 'sidecar') {
  // The sandbox is a container of this host's own pod (Helm chart `isolation.sandbox`): no listener, no docker.
  void import('./lib/sandbox.js').then((sbx) => sbx.startSidecar()).catch((e) => console.error('[sandbox] start failed:', (e as Error)?.message || e));
} else if (cfg.sandbox?.mode === 'docker') {
  void (async () => {
    const sbx = await import('./lib/sandbox.js');
    const st = await import('./state.js');
    await sbx.startSandbox({
      sessionOf: (req) => auth.sessionFromBearer(req),
      getSession: (id) => st.getSession(id) as any,
      handle: (req, res) => server.emit('request', req, res),
    });
  })().catch((e) => console.error('[sandbox] start failed:', (e as Error)?.message || e));
}

server.listen(cfg.port, cfg.bind, () => {
  console.log(
    `[host] arigami up on http://${cfg.bind}:${cfg.port} (pid ${process.pid}, auth: ${cfg.auth.mode}${cfg.publicUrl ? ', public: ' + cfg.publicUrl : ''})`
  );
  if (cfg.auth.mode === 'off')
    console.warn('[host] auth is OFF — anyone who can reach this loopback port (incl. tailscale serve / any local proxy) has full control. See docs/AUTH.md');
  try {
    auth.announcePairing();
  } catch (e) {
    console.error('[host] pairing code failed:', (e as Error)?.message);
  }
  // BUGS1/B20: the host owns the ONE WhatsApp process. Retire the legacy
  // per-session `mcpServers.whatsapp` from ~/.claude.json BEFORE any session's
  // claude can spawn (idempotent, backed up), then bring the bridge up when a
  // pairing exists — with the per-session trees gone nothing else would.
  try {
    const r = migrateLegacyMcpRegistration();
    if (r.error) console.error(`[host] whatsapp legacy-mcp migration skipped: ${r.error}`);
  } catch (e) {
    console.error('[host] whatsapp legacy-mcp migration failed:', (e as Error)?.message);
  }
  import('./listeners.js')
    .then((m: any) => autoStartBridge(m.enqueueWake))
    .then((r) => { if (r.started || r.reason !== 'not paired') console.log(`[host] whatsapp bridge ${r.started ? 'up' : 'not started'} (${r.reason})`); })
    .catch((e: any) => console.error('[host] whatsapp bridge autostart failed:', e?.message));
  import('./accounts.js')
    .then((m: any) => {
      m.initAccounts(); // seed from keychain + any inherited .env token
      // B3: `install.sh --unattended` → pre-complete every skippable wizard step
      // so the wizard is done the moment pairing lands (no UI on a headless box).
      import('./onboarding.js').then((ob) => { try { ob.registerEngineReadiness(); ob.unattendedPrecomplete(); } catch {} }).catch(() => {});
      // K5/D3: `install` = the first boot of this data dir; then arm the
      // opt-in telemetry shipper (a no-op timer until someone opts in).
      import('./funnel.js').then((f) => { try { f.firstTime('install'); } catch {} }).catch(() => {});
      import('./telemetry.js').then((tm) => { try { tm.start(); } catch {} }).catch(() => {});
      // Keep OAuth-login accounts' 8h access tokens renewed from their refresh tokens.
      import('./oauth-login.js').then((o: any) => o.startTokenRefresher()).catch(() => {});
      return import('./usage.js').then((u: any) => u.startUsagePolling());
    })
    .catch((e: any) => console.error('[host] accounts/usage init failed:', e?.message));
  // Pre-warm the MCP server list (slow `claude mcp list` health check) so the
  // /mcp panel is instant when first opened.
  import('./mcp-auth.js')
    .then((m: any) => m.listServers(true))
    .catch(() => {});
  // CPU% is a DELTA between two samples of os.cpus(), so the very first caller
  // after boot would otherwise get null — blind on the primary cross-platform
  // signal, at exactly the moment a session is most likely to ask "is this
  // machine free?". Take the baseline now so the first real question has an
  // answer. See server/lib/resources.ts.
  import('./lib/resources.js')
    .then((m) => m.primeCpu())
    .catch(() => {});
  // One line a minute of the host's own RSS/heap/fds and what it holds per session — logs/host-health.log.
  Promise.all([import('./lib/host-health.js'), import('./claude.js'), import('./state.js'), import('./lib/desktops.js'), import('./lib/mcp-validator.js')])
    .then(([h, cl, st, dk, mv]) =>
      h.startHealthLog(() => ({
        sessions: st.listSessions({ archived: true }).length,
        claudeProcs: cl.procCount(),
        desktops: dk.aliveCount(),
        chatTails: cl.chatTailCount(),
        mcpSchemas: mv.compiledSchemas(),
      }))
    )
    .catch((e: any) => console.error('[host] health log failed to start:', e?.message));
  startChatIndex({
    chatDir: CHAT_DIR,
    sessions: () => listSessions({ archived: true }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((s) => s.id),
  });
  // EXT: load the installed extensions BEFORE the listener scheduler, so an
  // extension's listener type is registered by the time the first tick polls a
  // listener rehydrated from state.json.
  import('./extensions.js')
    .then(async (m) => {
      extensionsMod = m;
      await m.start();
    })
    .catch((e: any) => console.error('[host] extension loader failed to start:', e?.message))
    .finally(() => {
      import('./listeners.js')
        .then((m: any) => m.startListenerScheduler())
        .catch((e: any) => console.error('[host] listener scheduler failed to start:', e?.message));
    });
  import('./session-activity.js')
    .then((m) => m.startActivity())
    .catch((e: any) => console.error('[host] session activity failed to start:', e?.message));
  import('./pr-status.js')
    .then((m) => m.startPrStatus())
    .catch((e: any) => console.error('[host] pull request status failed to start:', e?.message));
  import('./triggers.js')
    .then((m: any) => m.startTriggerScheduler())
    .catch((e: any) => console.error('[host] trigger scheduler failed to start:', e?.message));
  // RES1: the session supervisor — one tick classifies every session and walks
  // the recovery ladder (server/supervisor.ts is the pure decision).
  try { noteInterrupted(interruptedAtBoot); } catch (e: any) { console.error('[host] interrupted turns were not marked:', e?.message); }
  import('./supervisor-loop.js')
    .then((m: any) => m.startSupervisor())
    .catch((e: any) => console.error('[host] supervisor failed to start:', e?.message));
  // UPD1: daily `claude` CLI update check (+ auto-apply unless cfg.host.claudeAutoUpdate=false).
  import('./lib/claude-update.js')
    .then((m: any) => m.startClaudeUpdater())
    .catch((e: any) => console.error('[host] claude updater failed to start:', e?.message));
  // P4-6: can codex's own sandbox start here? Cached for Settings › Host; spawn flags unchanged.
  import('./lib/codex-sandbox.js')
    .then((m: any) => m.probeCodexSandbox())
    .catch((e: any) => console.error('[host] codex sandbox probe failed:', e?.message));
  // The same idea for Arigami itself: notice a new release without anyone
  // opening Settings. Checks every few hours (cfg.host.updateCheck), announces
  // once per version, and only applies it when cfg.host.autoUpgrade is on.
  import('./lib/self-update.js')
    .then((m: any) => m.startSelfUpdater())
    .catch((e: any) => console.error('[host] self updater failed to start:', e?.message));
  // LEARN1: autonomous memory learning — triages the pending queue when enough
  // proposals piled up / 48h passed (cfg.memory.learning), never under memory pressure.
  import('./memory-learning.js')
    .then((m: any) => m.startLearningScheduler())
    .catch((e: any) => console.error('[host] memory learning scheduler failed to start:', e?.message));
  // A queue that was waiting for a turn-end the restart cancelled would sit
  // there forever otherwise — sessions come back idle, and nothing else kicks.
  // Once the sandbox is ready: a turn needs its session's own repo, and making one fails without it. Until then they are on disk.
  const restoreTurns = () => {
    try {
      const n = restoreQueuedTurns();
      if (n) console.log(`[host] ${n} queued turn(s) of restricted sessions wait again`);
    } catch (e) {
      console.error('[host] queued turns not restored:', (e as Error)?.message);
    }
  };
  const ready = () => !sbx.enabled() || sbx.sandboxStatus().ready;
  if (ready()) restoreTurns();
  else {
    let said = false;
    const t = setInterval(() => {
      if (ready()) { clearInterval(t); restoreTurns(); return; }
      const why = sbx.sandboxStatus().error;
      if (said || !why) return;
      said = true;
      for (const s of listSessions({ archived: false })) if ((s.pendingPrompts || []).some((p: any) => p.turn)) try { appendChat(s.id, { kind: 'system', text: `[host] the message sent before the restart waits until the sandbox is ready: ${why}` }); } catch {}
    }, 500);
    t.unref?.();
  }
  try {
    const n = kickAutoPlayAll();
    if (n) console.log(`[host] auto-play: kicked ${n} session(s) with a waiting prompt queue`);
  } catch (e) {
    console.error('[host] auto-play boot kick failed:', (e as Error)?.message);
  }
  // The last turns that ended before a background call read them get their answer (session-brief.ts). It waits until
  // the start of the host is over, so that these calls do not slow it.
  setTimeout(() => {
    import('./session-brief.js')
      .then((m) => m.catchUp())
      .then((n) => { if (n) console.log(`[host] ${n} session(s): the chat of the last turn was read`); })
      .catch((e: any) => console.error('[host] the chats of the last turns were not read:', e?.message));
  }, 30_000).unref?.();
  import('./api.js')
    .then((m: any) => m.reportInterruptedBatches())
    .catch((e: any) => console.error('[host] interrupted outbound batches:', e?.message));
  // Shared :99 desktop (spec §7.3): default instance only, no-op when the
  // display is already up (legacy unit) or Xvfb/x11vnc are missing.
  import('./lib/desktops.js')
    .then((m: any) => { m.startShmSweeper(); return m.ensureGlobalDesktop(); })
    .then((r: any) => console.log(r?.started ? `[host] global desktop up on ${r.display} (vnc :${r.vncPort})` : `[host] global desktop not started: ${r?.reason}`))
    .then(() => seedOwnerChrome())
    .catch((e: any) => console.error('[host] global desktop failed:', e?.message));
});

// Restart-from-cockpit (host-control.ts): once a restart is draining, stop
// taking new connections so clients see "offline" and reconnect to the fresh
// process instead of racing our shutdown. Existing keep-alive sockets stay
// usable for the in-flight response.
setDrainHandler(() => { try { server.close(); } catch {} });

// MEM1: one `[mem]` line every 30 min (and one at boot) — rss/heap of THIS
// process plus what the chat tails hold — so a slow leak is visible in the
// journal before the OOM killer sees it. process.memoryUsage() only: the
// heap census is a full walk and stays behind GET /__api/host/mem?heap=1.
{
  const MEM_LOG_MS = Number(process.env.ARIGAMI_MEM_LOG_MS) || 30 * 60_000;
  const logMem = async () => {
    try {
      const mem = await import('./lib/mem.js');
      const { tailStats } = await import('./claude.js');
      const t = tailStats();
      console.log(mem.formatSample(mem.sample(), { tails: t.sessions, tailBytes: t.bytes, ws: bus.clientCount() }));
    } catch {}
  };
  setTimeout(logMem, 15_000).unref?.();
  setInterval(logMem, MEM_LOG_MS).unref?.();
}

function shutdown(): void {
  flushState();
  try {
    flushTriggers();
  } catch {}
  killAll();
  try { stopBridge(); } catch {} // B20: the WhatsApp process is ours — never leave it orphaned
  releaseHost();
  try { server.close(); } catch {}
  process.exit(0);
}

process.on('exit', () => { try { releaseHost(); } catch {} });
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// Windows delivers SIGBREAK (Ctrl+Break / taskkill without /F) rather than
// SIGTERM; SIGHUP is the console-closed case. Neither fires on `taskkill /F` —
// that's what the job object in lib/children.ts is for.
process.on('SIGBREAK', shutdown);
process.on('SIGHUP', shutdown);

// Desktop shell (decision #3): the shell owns this process, and a shell that
// dies without getting to run its cleanup — Force Quit, SIGKILL, a crash —
// leaves us running, reparented to launchd/init, still holding the port. That
// then trips the shell's own port guard on the next launch, so the app cannot
// start until someone finds and kills us by hand. Observed three times on
// macOS. Nothing on the shell's side can cover SIGKILL, so watch from here:
// ppid changing (to 1, or to anything else) means the parent is gone.
//
// Unix only. Windows has no reparent-to-1 convention; there the answer is the
// job object in lib/children.ts, and it is not applied to the shell yet (see
// docs/DESKTOP.md, "Windows quit is a real gap").
// `bornUnder === 1` means there is no parent to lose — we were started
// detached, or adopted before this line ran. Reparenting is the only signal
// available here, so with nothing to reparent FROM the watch cannot tell
// anything and must not arm: it would shut the host down on its first tick.
// Found immediately, by starting a test host from a detached subshell.
if (process.env.ARIGAMI_SUPERVISOR === 'self' && process.platform !== 'win32' && process.ppid !== 1) {
  const bornUnder = process.ppid;
  const watch = setInterval(() => {
    const now = process.ppid;
    if (now === bornUnder) return;
    console.error(`[host] the desktop shell (pid ${bornUnder}) is gone — shutting down rather than orphaning`);
    clearInterval(watch);
    shutdown();
  }, 2000);
  // Never hold the process open on our own account.
  (watch as unknown as { unref?: () => void }).unref?.();
}

/**
 * sign_in signs new sites in to the owner's everyday Chrome on the shared desktop (docs/LOGIN.md). A fresh install has
 * Chrome and the display but no profile until someone opens it: open it once, as a person would (no DevTools port), so
 * the profile exists and Chrome stays there on the screen. Only on the instance the shared desktop belongs to (the
 * default one, or a container's own via ARIGAMI_GLOBAL_DESKTOP=1 — its ARIGAMI_DIR makes it non-default), and only
 * when nothing is there yet.
 */
async function seedOwnerChrome(): Promise<void> {
  const { IS_DEFAULT_INSTANCE } = await import('./lib/instance.js');
  const oc = await import('./lib/owner-chrome.js');
  if (!oc.ownsSharedDesktop(IS_DEFAULT_INSTANCE, process.env)) return;
  const si = await import('./lib/sign-in.js');
  const os = await import('node:os');
  const fs = await import('node:fs');
  const display = String(cfg.screen?.display || ':99');
  const n = Number(display.replace(/^:/, ''));
  const userDataDir = (await import('node:path')).join(os.homedir(), '.config', 'google-chrome');
  const d = oc.shouldSeedOwnerChrome({
    platform: process.platform, inContainer: oc.ownerChromeInContainer(), desktop: oc.ownerChromeDesktopHere(), config: (cfg as any).ownerChrome ?? null, env: process.env,
    hasProfile: !!oc.ownerProfile(), displayUp: Number.isFinite(n) && fs.existsSync(`/tmp/.X11-unix/X${n}`), chromeRunning: si.ownerChromePids(userDataDir).length > 0,
  });
  if (!d.seed) return;
  const chrome = await import('./lib/chrome.js');
  const { spawn } = await import('node:child_process');
  const p = spawn(chrome.chromeBin(), oc.ownerChromeLaunchFlags(), { env: chrome.chromeEnv({ ...process.env, DISPLAY: display }), detached: true, stdio: 'ignore' });
  p.unref();
  console.log(`[host] opened the owner's everyday Chrome on ${display} once, so sign_in has a profile to sign sites in to (pid ${p.pid})`);
}
