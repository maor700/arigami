# Security model (technical)

Companion to [AUTH.md](AUTH.md). This describes what the host protects, what it
trusts, and what it deliberately does not.

## Assets

- The cockpit: every session's chat, terminal, files, screenshots, the shared
  desktop (`/__vnc`) and the reverse proxy to dev servers on the box.
- `$ARIGAMI_DIR`: Claude OAuth tokens (`accounts.json`), integration
  credentials, memory, users/sessions.
- The MCP surface: any caller of `/__api` can create sessions that run
  `claude --permission-mode bypassPermissions` as the host's user. **`/__api`
  access is shell access.**

## Trust boundaries

| Boundary | Mechanism |
|---|---|
| Network → host | Bind `127.0.0.1` by default. Non-loopback bind requires auth on (boot refuses otherwise). TLS is the fronting proxy's job (`tailscale serve`, Caddy). |
| Browser → host | `arigami_sid` cookie (HttpOnly, SameSite=Lax, Secure on https). Minted only by pairing (one-time code on the host's filesystem) or OIDC with an allow-list. Unauthenticated: `/__api`/`/__mcp` → 401 JSON; navigations → 302 `/__host/`; upgrades → 401 + close. |
| Spawned `claude` → host | Per-session bearer token in the child's env; valid while the session exists; not persisted. Host one-shots get no token; a session's own (explain, review, summary, inbox drafts) get the session's. |
| CLI → host | `arigami_pat_…` tokens; sha256 at rest; admin creates/revokes. |
| Upstream (proxied dev server) → browser | `Set-Cookie` from upstream is rewritten and may never set `arigami_sid` / `arigami_oidc`. |

Public paths (no credential): `/__api/auth/*`, reduced `/__api/config`,
`/__host/*` (static SPA), `/`, `/__health`, `/__poc-sw.js`,
`/__api/webhooks/{sms,slack,github,custom/<id>}` (C3 — each authenticates
itself, see below). The legacy unauthenticated `/__api/sms/inbound` is **no longer public** (it needs a normal
credential; use the signed `/__api/webhooks/sms` route).

**One reading of the path.** The gate and the router must agree on what a request path means. A path whose meaning
depends on normalisation — dot segments in any encoding (`..`, `%2e%2e`), a backslash, an encoded slash or backslash,
control characters, an absolute-form target — is refused with `400` before anything else (`server/auth.ts`
`pathIsAmbiguous`; regression tests in `test/security-gate.test.ts`). Before this, `/__api/auth/../sessions` was a
public path to the gate and `/__api/sessions` to the router. A pinned dev-server proxy target (`?__target=` /
`X-Poc-Target`) on the public `/` also needs a signed-in user: it makes the host fetch a URL on the caller's behalf.

## Share links (K2)

`/__artifacts/<id>/?t=<token>` is the main cookie-less path into the host by
design (EXT3 adds a second one of exactly the same shape,
`/__ext/<name>/~t/<token>/…`, below). What the bearer of a link gets: **one artifact, one version** (pinned
in the signed payload), read-only static files under the artifact's own
sandboxed CSP. What they do not get: any other artifact or version, `/__api`,
WebSockets, host pages, the proxy — the gate never sets a principal for a
token, only `req.share`. Tokens are HMAC-SHA256 over a per-instance random
secret (`$ARIGAMI_DIR/share-secret`, 0600), verified with `timingSafeEqual`
before the payload is parsed, expire (7 days default, 90 max), and are
revocable by nonce (`share-revoked.json`) or all at once (secret rotation).
A leaked link = a leaked artifact, deliberately; the token also appears in
sub-resource paths (`/~t/<token>/`) so a shared page can load its assets —
`Referrer-Policy: no-referrer` keeps it out of third-party referers, but the
viewer's browser history holds it like any capability URL.

### Extension tab assets (EXT3)

An extension tab is served under the same CSP `sandbox` (opaque origin), so its
sub-resources carry no cookie either. The entry HTML — served **only** to a real
principal — gets a `<base href="/__ext/<name>/~t/<token>/">`. That token is the
same HMAC primitive with `kind:'extension'`, `scope:'assets'` and a 24h life;
it is host-minted, never user-shareable, hidden from the share lists, and bound
to one extension name. It opens that extension's `ui/` and nothing else: not
another extension, not `/__api`, not a directory under `user/extensions` that
declares no tab, and not an extension that has since been disabled or removed
(the resolver is consulted on every verify). `/__ext-sdk.js` is a public path —
a static script with no secrets, and the one sub-resource a sandboxed page must
load before the postMessage bridge can exist.

## Webhooks (C3)

`/__api/webhooks/<kind>` is the second cookie-less door. The auth gate lets
exactly four route shapes through with no principal — `sms`, `slack`,
`github`, `custom/<id>` — and `server/webhooks.ts` authenticates each request
itself. Nothing else under `/__api/webhooks/` (token, config, events) is
public; `/__api/sessions` & co. stay 401 for the same caller.

| kind | credential | replay guard |
|---|---|---|
| `twilio/voice`, `twilio/status` | `X-Twilio-Signature` = base64 HMAC-SHA1(Twilio Auth Token, public URL + sorted form params); the media-stream WebSocket under the same prefix is authenticated by a one-time token minted after the caller's PIN (server/voice-phone.ts). | status: 5-min signature seen-set; voice: inert by state machine |
| `sms` | share-token `{kind:'webhook', id:'sms'}` in `?t=` or `X-Arigami-Token` (K2 module, same secret file). Long-lived (1 year), rotated/revoked from Settings → Webhooks; only the *current* token is accepted. | none possible (the phone app cannot sign) — mitigated by rotation + revocation; a replay only re-delivers an SMS the owner already received |
| `slack` | Slack v0: `X-Slack-Signature` = `v0=HMAC(secret, "v0:<ts>:<body>")`, `X-Slack-Request-Timestamp` within ±5 min | signature seen-set, 5 min |
| `github` | `X-Hub-Signature-256` = `sha256=HMAC(secret, body)` | `X-GitHub-Delivery` seen-set, 5 min |
| `custom/<id>` | `X-Arigami-Signature` = `sha256=HMAC(secret, "<ts>.<nonce>.<body>")`, `X-Arigami-Timestamp` (unix s, ±5 min), `X-Arigami-Nonce` | nonce seen-set, 5 min |

Every compare is `timingSafeEqual` (length mismatch still runs one full
compare); every failure is a bare `401 {"error":"unauthorized"}` — the reason
goes to the host log only, never to the wire, and tokens are never logged.
Bodies over 256 KB → 413 before any verification; 120 requests/min per kind →
429, with `X-RateLimit-*` hints on every answer. Secrets live in
`$ARIGAMI_DIR/webhooks.json` (0600) or in the environment / `secrets.env`
(`SLACK_SIGNING_SECRET`, `ARIGAMI_GITHUB_WEBHOOK_SECRET`,
`ARIGAMI_WEBHOOK_SECRET_<ID>`; env wins). A missing secret means the kind is
closed, never open. Verified payloads are appended to `webhooks.jsonl`
(64 KB per event) and are readable by any signed-in principal at
`GET /__api/webhooks/events`.

**Funnel (§7.8).** Settings → Webhooks can turn on `tailscale funnel
--set-path /__api/webhooks` — the *only* path ever exposed to the public
internet; the host verifies the mount by probing its own sms route through
the funnel and expects its 401. Off by default.

## What is *not* protected (known, by design or pending)

- **`/__api/sms/inbound`** — the pre-C3 phone webhook was unauthenticated; it is now an ordinary gated route (no
  credential → 401). Point the phone at the signed `/__api/webhooks/sms` URL (Settings → Webhooks).
- **Authorization is coarse for Full sessions.** A Full (default) session's token can call any `/__api` route, not
  only its own session's; API tokens inherit their owner's role; the only admin-only surface is `/__api/auth/*`
  administration. A *restricted* session's token is scoped (below).
- **Pairing = admin.** The code lives on the host's disk (`run/pairing-code`,
  mode 0600); whoever can read it can become admin. That is equivalent to
  local user access, which already owns everything.
- **No CSRF token.** `SameSite=Lax` blocks cross-site POST/WS with the cookie;
  the API is JSON-only and never form-encoded. Cross-site *top-level GET*
  navigations carry the cookie, but no GET is state-changing.
- **`auth.mode: off`** exists for loopback-only installs. Combined with
  `tailscale serve` it re-opens the host to the tailnet — documented in
  AUTH.md, warned at boot.
- In-process rate limiting exists only for pairing (5 tries / 60 s lock).
  Brute-forcing a 32-byte session token is not practical. Per-IP limits on
  `/__api/auth/*`, `/__api/webhooks/*`, `/__artifacts/*` and TLS come from the
  Caddy edge (`deploy/caddy/`, C2, docs/TLS.md) — they only exist when Caddy
  is in front.
- **`X-Forwarded-Proto` / `-Host` are trusted only from loopback peers** and
  only when `trustProxy` is on (default: on iff `bind` is loopback). With
  `ARIGAMI_BIND=0.0.0.0` the headers are ignored unless `ARIGAMI_TRUST_PROXY=1`
  — and even then only for loopback peers, so a remote client can never forge
  an https origin (server/lib/proxy-headers.ts).

## Restricted sessions (opt-in)

A session with no profile is **Full** and behaves exactly as described above. A session can instead run under a
**profile** (`server/session-profile.ts`), chosen per session (`POST /__api/sessions {profile}`), per project folder, per
agent or per cron trigger (`$ARIGAMI_DIR/session-profiles.json`, admin-only `PUT /__api/session-profiles`). The effective
profile is stored on the session record by the host and no PATCH can change it: it follows the owner's edits of the profile, and
only an admin person can change it for one session or pick another (below). A Full session stays Full. A save changes what it names and
keeps the rest (bindings included). While that file cannot be read, what may be bound in it is refused with the reason, and nothing
is written over it. It carries:

| field | effect |
|---|---|
| `tools` / `hostTools` | an A3-style allowlist, enforced by the same layers as an agent's (`--disallowedTools`, the PreToolUse hook, the host MCP's hidden set, the MCP gateway) for claude and codex alike |
| `desktop` | `none`; `own` — its own display and Chrome, never the shared desktop (no fallback); `shared` — the owner's desktop too, but only for 30 minutes after a person presses *Allow* on a card |
| `talkTo` | `parent` / `children`: the only sessions `send_message`, `task_session` and `report_to_master` reach; `from` is always the caller |
| `maySpawn` | may create sessions — always its own children, which inherit its profile |
| `triggers` | may create cron triggers (only its own, delivering to itself or its family; their runs inherit its profile, bound before the trigger is armed; without that binding it does not run) and listeners |
| `hostRoutes` | host route groups beyond its own session: `memory`, `skills`, `setup`, `agents`, `host-resources` |
| `internet` | any public host on ports 80 and 443; absent = off |
| `egress` | with the sandbox on: what its egress proxy lets through besides the model API and its own host — groups (`npm`, `pypi`, `github`, `crates`, `go`) or hosts (`example.com`, `*.example.com`); absent = nothing more |
| `limits` | host-side caps: `concurrent` (sessions of the profile working at once — more wait in a queue), `spendUsd` / `tokens` (one session tree; over it the tree is stopped, turns are refused and the owner is alerted) — `server/profile-limits.ts` |

**Inheritance only narrows.** A child's profile is its parent's narrowed by the folder's, the agent's, the trigger's
and any explicit pick: tool allowlists stack as layers that must all allow, the desktop mode takes the lower one,
`talkTo` / `hostRoutes` intersect, flags AND. Every create path goes through `state.createSession`, which applies it.

**Per-session API scope.** The auth gate refuses (403) any request a restricted session's token makes outside its own
session's routes, its parent's `send`, its children's lifecycle and `task`/`send`, and the host routes its profile
maps to; it never gets a WebSocket, the dev-server proxy or artifacts. Blocking `/__mcp/*` calls must name its own
session. Its own PATCH is limited to cockpit fields and cannot touch the metadata the host reads as authority or as a place: who
it is (`master`, `agent`, `screen`, cron pointers…), where it works (`worktree`, `fork`, `ownFolder`…), what Approve and Merge
act on (`branch`, `base`, `pr`, `prNumber`, `review`…), the host's own notes. The list is `PROTECTED_METADATA`
(`server/session-profile.ts`) and holds for a child it creates too.
`fork`, `ownFolder`, `forkPending` and `boundTo` are written by the host alone, whatever the token (`state.HOST_METADATA`), and a path
in them counts only if the host recorded that very folder for that session.
A restricted caller cannot pass `agent`, a foreign `master`, a project folder or a ticket worktree, and a child's `cwd` must be
its own folder or one inside it.

**Limits.** Enforcement is host-side and engine-agnostic. A profile does not confine a shell, so a restricted session
starts only in the sandbox ([SANDBOX.md](SANDBOX.md)): its own container with no host secrets, no root and no network except
an egress proxy with an allowlist. What that does **not** isolate is listed there, § What is not isolated. With
`auth.mode: off` a local caller without any token is the admin, so a restricted session's host-route limits hold only with
auth on (the host logs a warning when one is created with auth off). Moving a session into a project folder later does not give
it that folder's profile.

**Not in a tenant.** In a control-plane tenant restricted sessions would share one container and one OS user, and could read
and act as each other. They must not run there until each is isolated on its own; the host refuses to start them.
Only the host's operator can allow it, knowingly: `sandbox.restrictedSessionsShareFilesAndUser: true` (`ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER=1`).
Or the pod gives each restricted session a user of its own (Helm `isolation.sandbox.sessionUsers`, `sandbox.sessionUsers`):
its uid and group, files, processes and server port are its own, and they start without that opt-in. What stays shared
(the kernel, the network namespace, other sessions' command lines in `/proc`) is listed in
[SANDBOX.md](SANDBOX.md#a-user-per-session-in-the-sidecar-isolationsandboxsessionusers).

**Folders.** A restricted session works in a repo or a folder of its own; its commits come back as verified refs, never as
local branches. What it could write is recorded on the host for good: host git there runs in a sandbox, and a Full session does not
start there: the folder can be opened as restricted, and an admin person can import a clean copy or open it anyway
([SANDBOX.md](SANDBOX.md) § The folder a restricted session works in, § What a restricted session wrote).
Not covered: a Full session already running on a plain folder where a restricted one is then opened (it is stopped at its next start, not
before), and what SANDBOX.md lists.

**Grants and the gatekeeper.** A profile may also carry `grants` (`<ext>:<action>`), narrowed by intersection like
`hostRoutes`. The host only stores them; an extension that acts for restricted sessions reads them from the caller facts
the MCP gateway attaches to each call. This is optional: the usual way to let a session act is a connection in its profile (below), allowed or
blocked at once. The bundled `gatekeeper` extension (off by default, `extensions/gatekeeper/`) is for acting as a bot identity: it holds the bot identities (a GitHub App narrowed to one repo, a Slack bot without
`chat:write.public`/`im:write`, Linear, Sentry without alert-rule write) in its own 0600 store, never in a session's
env or files, and performs only the granted actions in its configured scope. Merge, revert and alert-rule changes run
only on an operator's word in the session's own thread — the verb said plainly, not taken back later, good for one action —
verified by the message author's Slack user id in its code, or
— for a merge — under the auto-rule (every check and status green + an approving review on the head commit). Every decision is audit-logged
(`$ARIGAMI_DIR/gatekeeper/audit.log`). Its store is never mounted into a sandbox.

**Wake-ups.** `triggers` is `false`, `"own-origin"` or `true` (narrowing takes the lower; `"own-thread"` is the
earlier spelling of `"own-origin"`). `"own-origin"` allows only a listener on the session's own recorded origin
(`metadata.origin`, an opaque `{kind, target}` — host-protected; set by the session's creator, or recorded once by an
extension holding the `session:origin` permission through the MCP gateway), on itself: the listener's type must be the
origin's kind, and its target — as that listener type names it (`listeners-registry.ts`, `origin`) — the origin's.
Cron and any other listener are refused with the reason. Listeners end with their session (archive or delete).

**Engine-native scheduling.** Every restricted profile denies the engines' own scheduling / remote-execution tools —
Claude Code's `RemoteTrigger` (cloud routines), `CronCreate`/`CronDelete`/`CronList` and `ScheduleWakeup` — whatever
`triggers` says (`ENGINE_NATIVE_SCHEDULING`, an explicit list): hidden at spawn (`--disallowedTools`) and refused by the
hook for both engines. Codex ships no such tool. Not covered here: a CLI run from Bash with the engine's own credential
(e.g. `claude` / `codex cloud`) — that is the model-call proxy and isolation work.

**Connections.** A named profile lists the MCP connections that are on (`connections`, Settings › Permissions); one not
listed (nor named in `tools`) is off, so a connection added later starts off. One that is on is open, unless narrowed: the
read and write groups, per-tool allow / block, the owner's read/write override (else the server's `readOnlyHint`, else
write), rules on arguments (`eq`, `in`, `not`, `glob`, `regex`), one script per tool, and "don't ask again" — without it a
tool that sends to a person is blocked, never left on a card (it counts in a named profile only: an inline or empty one carries none). `server/connection-policy.ts`, enforced in the MCP gateway
where a call is forwarded: it answers allow or block at once, for every engine and for a caller that skips the hook. Every
layer must allow, so children only narrow; edits are live, except that a session its owner changed keeps its own; blocked
calls are recorded without their arguments, and stay listed when the session is gone. What an edit adds reaches a running
session at its next restart, which the owner may ask for at once or at its next idle moment. A new profile starts open
(what is connected now; `noAsk` is never set for the owner) or from "Untrusted input". Scripts and
regexes run in QuickJS (WebAssembly) in a process of their own, with no host objects; an error, a timeout or the memory cap
blocks. The WebAssembly is the npm package's, byte for byte what `scripts/quickjs-wasm.sh` builds from pinned source in a pinned
compiler image; a test holds it to the recorded checksums. Only an admin person writes a policy or activates a script; a Full session may hand in a draft.

**One session's own.** The owner may change a restricted session for it alone (its badge): it then runs under a copy of its
profile that only it owns (`sessions` in the store, named `@<session id>`), checked and narrowed like any profile, under its
parent's. An edit of the profile does not touch it; it is marked, and the owner adopts the new version or keeps the copy. The
copy lives as long as the session, or anything that still runs under it. Admin person only.

**Memory.** A restricted session is given the owner's shared memory (unless its profile has `readMemory: false`), and writes to
its profile's own place, `memory/profiles/<profile>/`, whatever its call names: notes, journal, episodes, and the facts
proposed from them. A child uses the place of the profile its family runs under, a changed session its source profile's, one
narrowed inline a place of its own. Sessions under that profile read it, marked as information; a Full session's snapshot and
search and the memory learning do not. An admin person sees the places on the Memory page and moves entries to the shared
memory one by one. It is part of a full backup, not of an exported bundle.

**Starting.** A restricted session starts only in a sandbox, on an engine that declares it (claude, codex). Its one-shot runs
and the host's summaries of it run in that sandbox too; a summary gets no tools, no MCP and no token. Skills a profile leaves out are refused and not
there: covered in docker, and in a sidecar a session has copies of its own skills only.

## Reporting

Open a private security advisory on the repository, or contact the maintainer
listed in the project README. Please don't file public issues for
vulnerabilities.
