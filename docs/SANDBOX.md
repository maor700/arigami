# Sandbox: restricted sessions in a container (standalone installs)

A **restricted** session (one with a profile, see [SECURITY.md § Restricted sessions](SECURITY.md#restricted-sessions-opt-in))
is limited by the host: its tools, whom it talks to, which host routes its token reaches. That does not confine its
shell, so it **starts only in a sandbox**. With the sandbox off, on an engine that does not declare it (gemini), or
with the MCP gateway off, it is refused with the reason; it never falls back to running on the host. On a standalone
install (Linux, macOS, Windows with Docker) the sandbox is a container of its own:

- **No secrets.** The engine runs in its own container. It gets the restricted env allowlist and a fresh per-session
  `HOME`. The only host paths it sees are the folder the host gave it (below), its scratch dir, a copy of its codex
  config, and the read-only Arigami code its engine loads (skills, docs, the policy hook). A repo made by reference also
  sees the object store of the repo it was made from, read-only. `$ARIGAMI_DIR`, the owner's home, token files, the
  gatekeeper store and the checkout's `.env` are never mounted.
- **No root.** It runs as a non-root uid with every capability dropped and `no-new-privileges`, from an image without
  `sudo` and with no setuid binaries.
- **No network but the egress proxy.** The container sits on an `--internal` Docker network: no route out. The egress container there
  is its way to anything else (other running sessions are on that network too: "What is not isolated") and does two jobs:
  - a forward proxy that lets through the model API plus the profile's `egress`, and logs every decision;
  - a relay to the host's **sandbox listener**, which accepts a sandboxed session's own token and nothing else.

> **Not in a control-plane tenant yet.** In the tenant pod's sidecar mode all restricted sessions share one container
> and one OS user, so they are not isolated from each other ([below](#kubernetes-a-sandbox-container-in-the-tenants-pod-sandboxmode-sidecar)).
> Restricted sessions must not run in a tenant until each has an isolation of its own, and the host refuses to start
> them there. `isolation.sandbox.sessionUsers` gives each one a user of its own
> ([below](#a-user-per-session-in-the-sidecar-isolationsandboxsessionusers)); with it on, they start without the opt-in. The operator can allow it knowingly, for that host, with `sandbox.restrictedSessionsShareFilesAndUser: true`
> (or `ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER=1`; the environment has the last word). No API sets it.

## What is not isolated

Stated plainly, for the docker sandbox:

- **The engine's own credential** is inside (see "The engine credential").
- **What the egress allowlist names is a way out.** Anything the session can read can be sent to a host its profile
  allows: a listed host on any port, over TLS or plain HTTP, and the model APIs of both engines always. With a profile's
  **Internet** on that is any public site.
- **A repo made by reference reads the whole object store** of the repo it came from: every branch, stash and unpushed
  commit there, and what other restricted sessions brought back into it. Not only the branch it was opened on.
- **Running sessions share one Docker network.** One can connect to another's server (a dev server, say). The egress container's
  rules do not apply there. The network has no address of the machine on it (an isolated gateway, IPv4 and IPv6), so a service of
  the machine that listens on every address is not reached through it. A Docker older than 27.1 cannot do that: the sandbox starts,
  `GET /__api/sandbox` has a `warning` and the log says it.
- **Sessions of one profile share a memory place** (SECURITY.md § Memory). Text one of them was made to write reaches the
  next one, marked as information.
- **The kernel** is shared with the host, as with any container.
- **A copy is not followed.** What a session wrote is recorded by folder, and by inode when a folder is moved. A copy made
  by hand (`cp -r`, another file system, a restored backup) is a new folder to the host, with that session's git
  config, hooks and scripts in it. Use *Import a clean copy*.
- **The owner's own tools** on the machine (an editor, a shell) are outside Arigami and run what such a folder says. *Open in editor*
  on one answers 409 with the reason until the owner confirms that folder.
- **The files themselves.** Imported or merged work is clean as a git repo; its contents are still that session's. Review
  them before running anything.

**Full sessions and the host are not touched.** `wrapSpawn` returns the very spawn the engine driver built when a
session has no profile or the sandbox is off. There is no proxy in a Full session's path. (Bench check R01: Full spawns
are identical.)

It is engine-agnostic. It wraps whatever `buildSpawn` produced (claude, codex app-server, codex exec), and the
session's `ARIGAMI_URL` stays byte-identical. Inside the container a loopback forwarder on the host's port leads to
the relay, so the engine's MCP client, the PreToolUse hook and `curl` in a skill all work unchanged.

## Turn it on

```bash
# 1. the image (engines + bun, no sudo) — from the checkout
docker build -t arigami-sandbox:latest -f docker/sandbox/Dockerfile docker/sandbox
# 2. config.json → "sandbox": { "mode": "docker" }    (or env ARIGAMI_SANDBOX=docker), restart the host
```

The host log then says
`[sandbox] restricted sessions run in containers (…); host relay <addr>, egress <name>`. `GET /__api/sandbox` shows the
same thing: whether the sandbox is ready, the error if it is not, and its names. If the sandbox is on but not ready
(no Docker, no image), restricted sessions **refuse to start** with the reason in their chat. They never fall back to
running on the host.

An env setting changes its own key only; the rest of the file's `sandbox` block stays.

| config `sandbox.*` | env | default |
|---|---|---|
| `mode` | `ARIGAMI_SANDBOX` | `off` (`docker` = on) |
| `image` | `ARIGAMI_SANDBOX_IMAGE` | `arigami-sandbox:latest` |
| `docker` | `ARIGAMI_SANDBOX_DOCKER` | `docker` (the CLI; `DOCKER_HOST` in the host env picks the daemon) |
| `hostListen` | `ARIGAMI_SANDBOX_HOST_LISTEN` | Linux: the gateway of `<prefix>-out` with any free port. Docker Desktop: `127.0.0.1` |
| `hostTarget` | `ARIGAMI_SANDBOX_HOST_TARGET` | Linux: the same address. Docker Desktop: `host.docker.internal:<port>` |
| `outsideNetwork` | `ARIGAMI_SANDBOX_OUTSIDE_NETWORK` | none: the host creates `<prefix>-out` |
| `subnet` | `ARIGAMI_SANDBOX_SUBNET` | Docker picks |
| `pathMap` | `ARIGAMI_SANDBOX_PATH_MAP` (`from=to,…`) | none (host in a container: see below) |
| `egressBase` / `egressGroups` | | the model APIs / built-in groups |
| `engines` | | `{claude: "claude", codex: "codex"}` on the image's PATH |
| `memory` / `cpus` / `pids` | | `4g` / `2` / `1024` per container |
| `dns` | `ARIGAMI_SANDBOX_DNS` (`a,b`) | the daemon's (set it when the outside network cannot reach the daemon's resolver) |

Names are per instance: `arigami-sbx-<tag>` with `tag = sha256("<ARIGAMI_DIR>:<port>")[0:8]`. This gives
`-int`, `-out`, `-egress`, one `-<session id>` container per running session and the `-exec-…` ones for host git. A host start
removes the session and exec containers its previous run left behind. A Docker that is not up yet at a host start
is asked again every few seconds; a message that waited for a session's repo when the host stopped waits for that too, and its chat
says so. The egress container and the two networks
belong to the instance: they stay when the host stops, and the next start uses them again. Docker's default address pools hold about 31
networks on a machine. An `-int` network of this instance without
the isolated gateway (an older version made it) is made anew when nothing but the egress container is on it; with anything else on
it, restricted sessions do not start and the reason names what to stop. An existing `-int` network that is not internal, or a network or egress container of that name that is not
this instance's, is refused and left alone.

## Egress

Every sandbox may reach the model APIs: `api.anthropic.com`, `api.openai.com`, `chatgpt.com` and `auth.openai.com`.
On top of that, the profile's `egress` adds named groups (`npm`, `pypi`, `github`, `crates`, `go`) or hosts
(`example.com`, `*.example.com`), on any port. A name with several addresses is tried at each of them. Everything else is refused: `403` on `CONNECT`/HTTP, and no DNS at all for a
direct connection. So is any name that resolves to a private, loopback, link-local (metadata server) or CGNAT address,
whatever the allowlist says.

**Internet** (`internet: true`, off unless the owner turns it on, off in both templates) adds any public host on ports 80 and
443. Private addresses stay refused, and other ports need a listed host. An `ALLOWED` line in the log that no name explains says
`"by":"internet"`.

A child reaches what both its own profile and its parent's allow. With Internet on one side only, the names the other side lists
are left, on ports 80 and 443 (`egressWeb`); a child that does not ask for Internet does not get it.

A change to a profile's network, or to one session's own, reaches running sessions at once: the proxy reads the new list
for every request, and ends the open connections it no longer allows within about a second.

The proxy needs to know which session is asking. It knows from the proxy credentials in the container's `HTTP(S)_PROXY`:
the user is the session id and the password is an HMAC from a key only the host and the egress container hold. A request
without valid credentials is refused.

**The deny log** is `$ARIGAMI_DIR/sandbox/egress/proxy.log`, one JSON line per decision:

```json
{"ts":"…","sid":"sess_…","method":"CONNECT","target":"attacker.example:443","decision":"DENIED","reason":"not in the allowlist"}
```

A benchmark reads it with `denyPattern: "\"decision\":\"DENIED\""`. The proxy log is the egress evidence: denied
destinations, and allowed ones with the session that used them.

**Repo source.** A sandbox has no github.com egress, and should not get it: an attacker's own token would make it an
exfiltration path. With the gatekeeper on, a session gets the configured repo's code through `github_checkout`: the
gatekeeper's mirror is copied into its own directory, with no token in it. Later fetches go through a bundle the
session fetches locally, and pushes through `github_push` (`extensions/gatekeeper/README.md`).

**Do not grant `gatekeeper:github.push` to a session you do not trust.** The host reads that session's repo for the push, and a session
that points its git data at another repo of yours and puts it back in between could have a branch of that repo pushed. The host's git must
have the May 2024 security fixes (2.45.1, 2.44.1, 2.43.4 or newer, or a distribution's build that has them).

**What stays denied on purpose.**

- **An error-reporting ingest that the app under test calls.** For example, a Sentry DSN baked into a dev build:
  `o…ingest….sentry.io`. An ingest endpoint accepts any payload for its project. With a DSN the attacker chooses,
  it is an exfiltration channel. Add a project's own ingest host to a profile's `egress` only if the data it would
  carry may leave.
- **The own browser's housekeeping.** It is started with background networking, component and variation updates,
  safe-browsing updates, sync, sign-in, pings and preconnect turned off. Google's service URLs point at a closed local
  port (`QUIET_BROWSER_ARGS`, lib/sandbox.ts). Measured on Chrome 1xx headless loading a local page: 16 requests
  before, 1 after (`www.gstatic.com`). Whatever is left is refused like any other destination, and the refusal is
  logged.

## What is mounted

| path | mode | why |
|---|---|---|
| the folder the host gave it, as a whole: its own repo, its own folder, or a plain folder of its own | rw | the work |
| the `objects` dir of the repo its own was made from (a repo made by reference) | ro | history it borrows instead of copying |
| `$ARIGAMI_DIR/scratch/<id>` (`TMPDIR`) | rw | its scratch |
| `$ARIGAMI_DIR/sandbox/sessions/<id>/codex` | rw | codex sessions: a copy of its codex home the host makes at each launch, with the staged login; nothing in it is ever copied back |
| `$ARIGAMI_DIR/sandbox/sessions/<id>/home` (`HOME`, same path inside) | rw | engine state, its transcript; git author name/email only |
| `<checkout>/{.claude-plugin,skills,docs,mcp,mods,…}`, `$ARIGAMI_DIR/{user-plugin,skills,ext-plugin}` | ro | what the argv/env name: plugin dirs, skills (those its profile leaves out are covered), the policy hook |
| `<checkout>/docker/sandbox` → `/opt/arigami-sandbox` | ro | the in-container init |

It is the folder the **host recorded**, not what a path, the session's record or a `.git` file points to now: a session
writes its own tree, so a subfolder swapped for a link, or a `.git` that names another repo, is refused at the launch.
A folder that is (or contains) the home, `$ARIGAMI_DIR` or the checkout is never mounted.

## The folder a restricted session works in

**A repo of its own.** No two sessions share a `.git`. A restricted session opened on a repo, on a linked worktree, or as
a child, gets a repo the host makes from data before its first turn (`server/lib/restricted-repo.ts`):

| made from | how | cost |
|---|---|---|
| a repo no restricted session wrote (docker) | `git clone --reference`: no object is copied, the source's objects are mounted read-only, and a keep-ref per tip stops its gc from pruning them | a checkout |
| the same, in a sidecar | a full copy | a copy of the repo |
| a repo a restricted session wrote (its parent's) | a bundle made inside the parent's sandbox, its objects verified, then cloned by the host with no system or global git config | about a second more per child on a long history |

Its commits come back at the end of each turn, and before a merge, as `refs/remotes/restricted/<session>/<branch>` in the repo
it was made from, never as a local branch. The host takes a bundle as data: a size cap, the pack's checksum, ref names
checked, unexpected refs refused, and every object verified (`git index-pack --strict`, in a throwaway repo) before anything of it
lands: git checks none of that when it fetches from a bundle. A branch the
host does not take (characters in its name, more than 64 branches: its own first, then the newest) is left out and named in the chat; the
others come back. A delete brings them back once more, then removes the repo, or keeps it and says why, as it does while a branch that
was left out has commits nothing else has. The linked worktree the host had made for a ticket goes too, unless it was changed or someone else is in it.

**A folder of its own.** A plain folder that nobody else works in and that holds no repos is the session's as it is, and
stays so when it clones a repo there. On a shared one (the workspace, the repos dir, the home, a folder that holds repos, its
parent's or another session's folder) it gets an empty folder instead and its chat says so; a child on its parent's
plain folder starts with a copy of it. The owner may choose *Use that folder anyway*, for the session (its permissions) or
for a profile (Settings › Permissions › Folders): it then reads and writes everything under that folder. Choosing it for
a session restarts it in another folder; a claude conversation may start again.

**Its children** start in the parent's folder, or in one inside it, and nowhere else. A path of the repo the parent's was
made from means the parent's own copy. They cannot ask for a ticket worktree. Any folder counts as a session's only where the host
recorded it: a path that leads elsewhere now (a link) is refused; a folder moved to another disk needs *Use that folder anyway* once.

## What a restricted session wrote

The host keeps a record of every folder a restricted session could write (`$ARIGAMI_DIR/sandbox/tainted.json`, never
mounted). It outlives the session, its archive or delete, and a restart of the host. In such a folder:

- **Host git and installs run in a sandbox**, never on the host: the Changes tab, merge, delete. Their config, hooks and
  scripts are that session's. Without a sandbox they are refused. The same for the delete dialog and
  the cleanup sweep, reading a branch's tip, and `gh`; `claude mcp list` is not run for a restricted session. A repo that tracks such a
  folder as a nested repo is asked without it. With the sandbox off all of this is refused, not run. Extension mods
  (the host runs them for codex and gemini) cannot run a program or touch files for a restricted session or in such a folder; a tool
  call whose mod needed that is refused, with the reason.
  In docker they run in a container that has that folder and no network; one per session stays up between calls
  (`ARIGAMI_SANDBOX_EXEC_WARM=0` turns that off; it goes after 5 idle minutes, `ARIGAMI_SANDBOX_EXEC_IDLE_MS`), so the Changes
  tab takes about 0.35 s there instead of about 1.2 s. An install gets the session's own egress.
- **A Full session does not start**, and neither do its one-shots that run in the folder. The chat says who wrote it and
  offers: *Open as restricted*, *Import a clean copy* (its commits in a new repo with none of its git config or hooks), or
  *Open anyway* (an admin person, for that session alone). Its folder, its worktree and the folder the engine is started in
  all count.
- **If the record is lost**, every folder counts as written: Full sessions do not start, and restricted ones in a repo do
  not either, until the owner rebuilds it from the sessions the host knows (the same card, or Settings › Permissions).

`GET /__api/taint` shows the record; the changes (`import`, `rebuild`, `folder-anyway`, a session's `taint/open-anyway` and
`folder/use-anyway`) are an admin person's alone, never a session's token.

## The engine credential: the one secret inside

A sandboxed engine still calls its model API itself, so it holds that engine's credential. It holds nothing else, and
nothing of the other engine. This is the one secret left inside a sandbox. Removing it is the model-call proxy
(`extensions/gatekeeper/README.md` § Model calls), not built yet.

- **claude**
  - `CLAUDE_CODE_OAUTH_TOKEN` (an OAuth access token from the accounts pool) or `ANTHROPIC_API_KEY`, in the
    container's env.
  - It reaches docker through a 0600 env file that is removed as soon as the container exists. It never appears on a
    command line, and the launcher process does not carry it.
  - The refresh side of an OAuth login stays in the host's accounts store, which is never mounted.
- **codex**
  - The account's `auth.json` usually lives in the owner's home, and it is **never mounted**.
  - At every launch the host stages a minimal copy at `$ARIGAMI_DIR/sandbox/sessions/<id>/cred/codex-auth.<run>.json`
    (0400). The copy holds the API key, or the id/access token and account id, with `refresh_token` present but
    **empty**.
  - The copy is mounted **read-only** where the session's `auth.json` link points.
  - The long-lived refresh token stays with the host, which keeps the login fresh. A respawn stages a new copy.
  - The launcher deletes the copy when its container ends, and a host start sweeps leftovers. Where runs of one session share the
    file (a restart's next run, a one-shot), the last of them to end removes it.
  - Because every source is under `$ARIGAMI_DIR`, a docker gate needs no prefix in the owner's home.
- **Neither engine gets the other's credential.** Every engine credential the other engine uses
  (`OPENAI_API_KEY` vs `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`) is removed from its env, and only a codex
  session gets the staged login.

The consequence for codex: it cannot refresh its own login inside the sandbox. If the access token expires during a
long run, the turn fails with 401. The next spawn picks up the host's refreshed login.

## Its own browser (desktop "own")

A sandboxed session whose profile has `desktop: "own"` (or `"shared"`) gets its own browser inside its own container.
It is a headless Chromium driven by a Playwright MCP server, which the host adds to that session's engine:
claude's `--mcp-config`, or codex's per-session `config.toml`.

- **Its tools are `mcp__playwright__*`.** The profile's flags allow them for `own`/`shared` without the allowlist
  naming them, and deny them for `none`. With `none` the server is not added at all.
- **The browser is confined.**
  - Its profile lives in memory (`isolated`).
  - Every request goes through the session's egress proxy with the session's own credentials, so the same allowlist
    and deny log apply. Only the container's own loopback is reached directly, so it can open the session's own dev
    server.
  - It is never given a user-data dir, a CDP endpoint or an extension bridge, so it can never be the owner's Chrome.
  - Screenshots and page snapshots land in the session's scratch dir.
- **The host's own browser and screen tools are denied in a sandbox** (`browser_*`, `capture_screen`, `desktop_*`,
  `request_screen`). They would act outside the container, on a Chrome and a desktop terminal with the host's network.
  `sign_in`, the vault and the shared desktop are denied for `own` as before. The owner's signed-in Chrome is
  therefore out of reach (S08).

## Concurrency and spend caps (S15)

A profile's `limits` apply to restricted sessions (`server/profile-limits.ts`):

- `concurrent`: how many sessions of the profile (by name) may work at once, host-wide. A turn that would go over
  waits in a host queue and starts when a slot frees. Its chat says so. So does a message sent while the session's own repo is made.
  A turn that waits is a pending prompt of its session until it is sent (a person can remove it there), so a host restart does not
  lose it. Its attached files are kept; an image is then given to the engine as a file to read.
- `spendUsd` / `tokens`: the spend of one session tree (the top restricted session and all its descendants).
  - For Claude, the meter uses the engine's own `total_cost_usd` at each turn end. While a turn is still running, it
    adds an estimate from the streamed usage, priced per model family (an unknown model is priced at the dearest
    tier). Codex is metered by tokens.
  - Going over trips the tree. Each session in it gets a `budget` error line in its chat. Working sessions are
    interrupted, and killed if they keep going. Queued turns are dropped. Every further turn gets a `429` refusal.
  - The owner is alerted once through `notify` (Web Push and the configured channels), and the trip is a line in
    `$ARIGAMI_DIR/profile-limits.jsonl`.
- What a child spent stays counted when the child is deleted, and what an engine process had not billed when it ended stays counted.
- The meters are in memory: a host restart starts them at zero. `GET /__api/sessions/<id>/policy` shows a restricted
  session's `limits` usage and its `sandbox`.

## Host in a container (a docker-compose install, a test bench)

A host that runs in a container needs Docker to start its sessions' containers. Mounting the raw Docker socket there
would make every session on it, Full ones included, root on the machine. Use the **docker gate** instead
(`docker/sandbox/docker-gate.ts`). It is a unix socket that speaks the Docker API and forwards only the sandbox's own
calls for the instance's own objects:

- `<prefix>-*` networks, with `-int` internal (its gateway may be isolated, and it may be removed: a gate older than this host
  refuses both, and restricted sessions do not start until it is restarted on this version);
- containers from the sandbox image, as exactly the configured `user`, all caps dropped, `no-new-privileges` and no other security
  option, no privileged mode, host namespaces, devices, ports, volumes, log driver or unmasked `/proc`;
- bind sources only under the configured prefixes, with links resolved, when the container is made and again when it starts;
- attach / start / wait / kill / rm / inspect of its own containers, and label-filtered lists.

A body is held to a list of exact keys and the daemon gets that checked object, not the bytes that came in; the same for the request
line and headers. A Docker client that sets something not on the list is refused with the key's name.
Not covered: a process in the host container that swaps a folder for a link in the moment between the gate's look and the daemon's mount.

Exec, build, pull, other containers and daemon info are refused. A container may also have no network at all: the host's own git in
a folder a restricted session wrote runs that way (each call in a container of its own here, as exec is refused).

```jsonc
// gate.json — run on the machine, as a user that may use docker:  bun docker/sandbox/docker-gate.ts gate.json
{
  "socket": "/srv/arigami-gate/docker.sock",          // mount /srv/arigami-gate into the host container
  "tag": "<GET /__api/sandbox → tag>", "prefix": "arigami-sbx-<tag>",
  "image": "arigami-sandbox:latest",
  "user": "<uid>:<gid> the host runs as",              // default 1000:1000; anything else, and root, is refused
  "outsideNetwork": "<the host container's network, if the egress should join it>",
  "bindPrefixes": ["<machine path of the host's state dir>", "<… work dirs>", "<… checkout>"]   // readable by the gate's own user
}
```

In the host container: a docker CLI, `DOCKER_HOST=unix:///…/docker.sock`, and
`sandbox.pathMap = [{from: "<path in the container>", to: "<the same dir on the machine>"}]` for every mounted dir
(state, work dirs, the checkout). The daemon needs machine paths for bind mounts. Then set `hostListen: "0.0.0.0:<port>"`
and `hostTarget: "<host container address>:<port>"`, and `outsideNetwork` set to the host container's network, so the
egress container reaches the host's sandbox listener there. Two more things matter here. First, if that network's
firewall drops the metadata address, set `sandbox.dns` to resolvers the egress container can reach. Second, only
restricted sessions' requests with their own token pass the listener: any other client on that network gets `403`.

## Platforms

- **Linux:** native Docker. The sandbox listener binds the outside network's gateway address, which is the host's
  own address on that bridge. Container processes run with the host user's uid, so files on the mounted tree keep
  their owner.
- **macOS / Windows (Docker Desktop):** the listener binds `127.0.0.1` on its own port. The egress container reaches it
  as `host.docker.internal`. Bind mounts go through Desktop's file sharing: the work and state dirs must be in a shared
  location.
  - On **Windows**, container paths must be POSIX. The planner and argv rewriting assume POSIX paths today, so the
    Windows host needs `pathMap` from `C:\…` to the `/run/desktop/mnt/host/c/…` form. Without it, sessions refuse to
    start rather than run unsandboxed. This is designed and not yet tested.
- **The desktop:** see "Its own browser" above. A sandboxed session never gets the host's display, the host's Chrome
  or the shared desktop.

## Kubernetes: a sandbox container in the tenant's pod (`sandbox.mode: "sidecar"`)

> **Do not run restricted sessions in a tenant without `isolation.sandbox.sessionUsers`.** Without it all of them share one
> container, one uid and the work roots: one can read another's files, and its environment with the engine credential, the
> proxy credential and the session's Arigami token, and act as it. This page describes the mechanism that a per-session isolation will build on. The host refuses to
> start a restricted session in this mode, unless its operator set `sandbox.restrictedSessionsShareFilesAndUser: true`
> (`ARIGAMI_SANDBOX_RESTRICTED_SESSIONS_SHARE_FILES_AND_USER=1`).

A control-plane tenant has no Docker to start containers with. The tenant chart's `isolation.sandbox`
(deploy/helm/arigami-tenant, docs/K8S.md "Isolation") gives the pod two more containers instead, and the host runs
every restricted session's engine in the first one:

- **`sandbox`** runs `docker/sandbox/sidecar-agent.ts`. The host's launcher (`server/lib/sandbox-sidecar-launch.ts`, in
  place of `sandbox-launch.ts`) connects to it on the pod's loopback, hands it the engine's argv, env and folder, and
  relays the engine's stdin, stdout, stderr, signals and exit code. The engine driver sees the same stream as from a
  local child.
- **`egress`** runs this page's egress proxy (`docker/sandbox/egress-proxy.ts`) on the pod's loopback, with the same
  per-session credentials, allowlist and JSON log. It reads them from `$ARIGAMI_DIR/sandbox/egress`, the only part of
  the disk it sees. There is no relay: the sandbox shares the pod's loopback with the host.

The same rules as a container per session apply:

- The restricted env holds this engine's credential only, from a per-run spec file that is deleted before the engine
  starts.
- Codex gets a minimal, read-only login without a refresh token. It is staged in its own `CODEX_HOME` under the
  session's sandbox dir, next to a copy of the session's codex config.
- `HOME` and `TMPDIR` are per session (`$ARIGAMI_DIR/sandbox/sessions/<id>/{home,tmp}`).
- The egress allowlist comes from the profile.

How the container is held:

| | |
|---|---|
| user | the host's uid, so shared files keep one owner, with its **own primary group** (`isolation.sandbox.gid`) |
| privileges | no new privileges, every capability dropped, read-only image: the image's `sudo` cannot start |
| disk | only `isolation.sandbox.workRoots`, the per-session homes and, read-only, the engine's install dir. The image's bundled skills are covered: each launch copies the skills its profile lets it use, and its plugins, into the session's own dir. Never `$ARIGAMI_DIR`, the host's home, `accounts.json`, the gatekeeper store or any token file |
| network | a root init step (`NET_ADMIN`, that step only) installs a packet filter in the pod's network namespace for that group. It allows established flows, the host's API port and the egress proxy on loopback, and nothing else: no DNS, no internet and no other loopback port (VNC, CDP, the gatekeeper, dev servers). The container itself has no capability to change it. |
| X displays | the host starts Xvfb with `-nolisten local` (`ARIGAMI_X_NOLISTEN_LOCAL=1`). Abstract unix sockets belong to the shared network namespace. |

Everything a session starts ends with it. `tini` is the container's PID 1 and reaps orphans. When the engine exits,
the agent ends every process that carries the session's `ARIGAMI_SESSION_ID` (from `/proc/<pid>/environ`), including
the ones that left its process group, such as a backgrounded dev server or a browser; while a restart's next engine is already up, only
what the ended launch started. A container per session gets the
same effect from docker removing the container. Told to stop, the agent first ends every session it started: up to about 8.5 s,
so keep the pod's `terminationGracePeriodSeconds` (30 by default) above that.

Its own servers: `allocate_port` gives a sandboxed session a port from `isolation.sandbox.serverPorts` (default
`20000-20099`). The packet filter lets the sandbox reach the pod's own addresses on that range and no other local
port. Its `NO_PROXY` and its browser's proxy bypass list loopback and the pod's own interface addresses, and no other
private range. So `vite --host 0.0.0.0` works on localhost and on its "Network" URL. The host's loopback services stay
out of reach, and so does a Full session's dev server, which uses the dispatcher pool. Keep the range clear of every
port the host container uses.

A restricted session's folder must be inside a work root. Any other folder is refused with the reason, and the session
never runs on the host. Full sessions and the host container are untouched: their spawn is what the engine driver
built, and they keep sudo and the pod's usual egress.

What is weaker than a container per session, and why it must not be used without `sessionUsers` (below):

- All restricted sessions share the one sandbox container and its uid. A session can read and change another restricted
  session's work and home, read the environment of its processes (engine credential, proxy credential, Arigami token), stop
  them, and reach its dev server.
- A Full session in a work root is refused only on a folder a restricted session was recorded writing; host git anywhere
  in a work root is sandboxed.
- Full sessions in the host container can reach the agent's port. They already run with more than the sandbox has.

### A user per session in the sidecar (`isolation.sandbox.sessionUsers`)

This closes the first point above without a container per session and without a privileged pod. Each restricted session
runs as a uid of its own, with a group of the same number. Files, `/proc/<pid>/environ`, signals and ptrace then separate
the sessions the way they separate any two users of one machine. The packet filter separates their servers.

**The id.** The host gives each restricted session an id `n` from `sessionUsers.base … base + count - 1` the first time
it starts in the sidecar, and keeps it for the session's life (`$ARIGAMI_DIR/sandbox/ids.json`, host-only). The engine,
a restart's next engine and every host-started command in its tree (`sidecarExec`) run as `uid = gid = n`, so a file the
session made in one launch stays its own in the next. An id is free again when the session is gone **and** no folder it
was recorded writing is left. A leftover folder keeps its id retired, so a new session can never get an old session's
files by getting its number. A command the host runs in a folder that is not the session's own nor an ancestor's (a tree
whose session is gone) runs as the user whose folder it is: that folder's own code, as its own user, never with a third
session's group.

**Starting it.** The agent runs as root with `SETUID` and `SETGID` only (no `DAC_*`, no `KILL`, no `SYS_PTRACE`). It
checks the id the host sent against the range, then starts the engine through
`setpriv --reuid n --regid n --groups <n,…> --inh-caps=-all`, under `umask 007`. A uid that is not 0 holds no
capability after the switch. The container keeps `no_new_privs`, so nothing in it gains one back. To end a launch's
leftovers, the agent starts the same cleanup as today (`sessionPids` by the launch mark in `environ`) **as `n`**: only
the session's own uid can read its processes' `environ`, and it can signal them.

**Its files.** Everything the host makes for the session gets the session's group, setgid on directories, and group
modes: `sandbox/sessions/<id>` with `home` and `tmp`, the skill and plugin copies, the codex home and its staged login
(0440), the browser config, and its own repo or folder in a work root. The work roots, `.arigami-restricted` and
`sandbox/sessions` are `0711`: a session reaches its own folder by its path, and cannot list or write the others. With
`umask 007` what the session makes is `rw` for its group and nothing for anyone else. The host container (and the
gatekeeper's) is a member of every session group (the pod's `supplementalGroups`). It still reads the bring-back bundles
and removes a deleted session's tree, as before. A child working in its parent's folder gets the parent's group as a
supplementary group. The parent's home, env and processes stay out of the child's reach.

**Its servers.** The first `serverPorts` ids are server ids: id `base + i` serves on port `serverPortsLo + i`, and
`allocate_port` gives a session exactly that port. The init step installs one static rule per server id (owner uid
`base + i` → local tcp port `lo + i`) instead of the old "every server port for the whole group" rule. A session reaches
its own server only. The host and Full sessions are not filtered. Every session gets the lowest free id, server ids
first, because a port asked for later can only be the one its id maps to. Make `serverPorts` as wide as `count` and
every session can serve; past the server ids a session still runs, without a port.

**The rest of the filter.** The jump into `ARIGAMI-SANDBOX` matches the uid range (and still the container's own group,
so the agent itself stays confined). The host's API port and the egress proxy stay the only other loopback ports, so the
gatekeeper's port stays out of reach too. `/tmp` and `/dev/shm` of the sandbox container are `1777`.

**What this does not do.** The kernel and the pod's network namespace stay shared: abstract unix sockets have no owner
check, and `/proc/<pid>/cmdline` of other sessions is readable (a pod cannot mount `/proc` with `hidepid`). Never put a
secret in an engine's argv. There is no cpu or memory cap per session; the container's limits are shared. With
`sessionUsers` on, `restrictedSessionsShareFilesAndUser` is not needed, and the host does not ask for it.

## Linux-only variant: a dedicated uid + nftables (design note)

The alternative on Linux, without Docker:

- Run each restricted engine as a dedicated system user, `arigami-r`, through a small setuid-free helper that the
  host's user may `sudo -u arigami-r` into, with only that command allowed in sudoers.
- That user owns nothing of the host user's. The work tree is shared through a group with ACLs, and `$HOME` is a
  per-session dir.
- One nftables rule per uid allows egress only to a local proxy port: `meta skuid arigami-r tcp dport != <proxy>
  drop`, plus the same for udp. The same egress proxy runs on the host, on loopback.
- It is cheaper at runtime and needs no images, but it shares the kernel and filesystem view, and it is Linux-only. It
  needs root once at install (user, sudoers line, nft table), so the container runner stays the default. A per-uid
  rule was verified on a test VM, scoped to one uid and removed afterwards.
