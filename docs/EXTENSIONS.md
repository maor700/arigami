# Extensions

An **extension** adds tools, documentation, listener types, hooks, notification
channels and tabs to a running Arigami host — **at runtime**. No core build, no
`git pull` inside `/opt/arigami`, no restart.

That last point is the whole reason this exists. Editing the core repo is a
dead end: `git pull --ff-only` refuses to run once a tracked file is modified
(`server/host-control.ts`, `DIRTY_ERROR`), so a single local change costs you
every upstream update from then on. An extension lives in a **second repo you
own**, and the only interface between the two is `manifest.json` plus the
`@arigami/sdk` types.

The full contract — every field, every type, the tab protocol — is
[`sdk/README.md`](../sdk/README.md). This document is the operator's view: where
things live, what each contribution kind turns into, what reloads and what does
not, and what you are trusting when you install one.

---

## 1. Build one from the chat

You do not have to write any of this by hand. **Ask the session for it** — "build
me a tab with a form that returns a prompt", "watch X's RSS feed and notify me",
"give me a tool that reads from the Notion DB", "run typecheck before every
merge" — and the built-in skill
[`skills/build-extension`](../skills/build-extension/SKILL.md) (`/extend`) takes it
from there:

1. one clarifying question at most, then it picks a name and a contribution kind;
2. scaffolds from a template into `$ARIGAMI_DIR/user/extensions/<name>/` — **your**
   repo, never the core one;
3. `bin/host ext validate <dir>` until it is clean;
4. the host's mtime poll (≤30 s) loads it — no restart of anything;
5. it **shows you the thing in the same chat**: `open_tab` for a tab, a real
   `register_listener` for a listener, a live `POST /__api/ext/<name>/tool/<tool>`
   for a tool;
6. you say what to change, it edits and re-opens;
7. it commits your repo and tells you where the code lives.

That last loop is the point of the whole system: the product writes its own
extension, in the context of the task you are already in, and you look at it while it
is being written.

**What you will see immediately, and what waits for a new session:** a tab, a
listener, a hook or an edited doc is live as soon as it loads; a **new tool** or a
**new skill** appears only in the next session (or after `restart_session`), because
`--mcp-config` and `--plugin-dir` are fixed when a session's `claude` process spawns.
The full matrix is §5.

**Your code, your repo.** `$ARIGAMI_DIR/user/` is a git repo the host creates with
`git init` on first boot and commits to as things change; you never have to do
anything for that to work. A **remote is optional** — add one when you want the code
off the machine:

```bash
git -C ~/.arigami/user remote add origin git@github.com:<you>/arigami-user.git && \
  git -C ~/.arigami/user push -u origin HEAD
# or, with gh authenticated:
gh repo create arigami-user --private --source ~/.arigami/user --push
```

Secrets never go with it: settings and secrets live in `$ARIGAMI_DIR/extensions.json`
(0600), outside the repo.

**What you are agreeing to, in one paragraph.** An extension is code, and it runs
inside the host with the host's privileges — the same trust you already give a skill
that can run Bash. Nothing is ever downloaded on its own, the permissions an extension
asks for are printed before it is installed, and each one can be disabled on its own.
An extension a session wrote a minute ago cannot reach your `/__api` from its tab (the
page is sandboxed — unless you grant it the trusted tier yourself, §7.1), but its
**server** code can do whatever you can do. Install and
generate extensions you would run as yourself; the long version is §7.

---

## 2. Layout

```
$ARIGAMI_DIR/user/                    ← YOUR git repo (host runs `git init`; a remote is optional)
  .gitignore                          node_modules/ *.sqlite .env* *.log
  extensions/<name>/
    manifest.json                     the contract
    ui/                               tabs: static HTML/JS, no bundler needed
    listener.ts                       ListenerProvider(s)
    tools/                            server.ts (MCP, any language) or module.ts (plain functions)
    docs/                             USAGE.md → generated into a skill
    hooks.ts                          start / on / gates / channels
    README.md
  skills/                             $ARIGAMI_DIR/skills is a symlink to here (see §3)
  mcp-catalog.json                    optional: extra remote-MCP rows
  node_modules/@arigami/sdk → <repo>/sdk       (the loader maintains this symlink)

$ARIGAMI_DIR/extensions.json          host-owned state, mode 0600:
                                      { enabled, settings, secrets, sha, trusted }
$ARIGAMI_DIR/ext-plugin/              GENERATED Claude Code plugin (the 3rd --plugin-dir)
$ARIGAMI_DIR/logs/ext-<name>.log      one log per extension
```

Two repos, zero shared files. `/opt/arigami` is upstream's and stays
`ff-only`-updatable forever; `$ARIGAMI_DIR/user` is yours, with your own remote
(a private GitHub repo, a Gitea, nothing at all).

**Secrets are never in your repo.** `settings` and `secrets` live in
`$ARIGAMI_DIR/extensions.json` (0600), outside `user/`, so a `git push` of your
extensions cannot leak them. They reach your code as `ctx.secrets` and as
environment variables for `tools[]`.

A full backup (`bin/host export --full`) carries `user/` — minus
`user/node_modules` and `user/extensions/*/node_modules`, which `bun install`
rebuilds (§6.1: on the next boot for an extension that is allowed to install) —
and skips `ext-plugin/`, which is regenerated on every load.

---

## 3. The skills migration (one time, idempotent, non-destructive)

`$ARIGAMI_DIR/skills` — the user skill pack (F2) — becomes a **symlink** into
`user/skills`, so the skills you have edited are versioned along with everything
else you own. Every path that referenced the old location keeps working.

The loader picks one of four branches on every boot and logs what it did:

| on disk | what happens |
|---|---|
| already a symlink to `user/skills` | nothing (the steady state; silent) |
| nothing there | creates `user/skills`, links it |
| a real directory, `user/skills` absent | **renames** it to `user/skills`, links it back |
| both are real directories | copies only the skills `user/skills` is **missing**, renames the old dir to `skills.replaced-<ts>`, links it |

Nothing is ever deleted. In the last case the old directory is still on disk
under its new name — check it, then remove it yourself if you want to.

After a skill is written (the cockpit editor, an applied proposal, a bundle),
the loader commits the user repo: `arigami: skill <name>`, debounced 5s. If git
has no identity configured it commits as `Arigami <arigami@localhost>` via `-c`,
so a fresh box still gets history.

---

## 4. What each contribution turns into

| manifest | becomes | visible to a session |
|---|---|---|
| `tools[]` | an MCP server named `ext-<name>` in every session's `--mcp-config` | `mcp__ext-<name>__*` |
| `docs[]` | `$ARIGAMI_DIR/ext-plugin/skills/<skill>/SKILL.md`, passed as a third `--plugin-dir` | `/arigami-ext:<skill>` |
| — | a line in the first-turn system-reminder | "Extensions installed: hello (skill …, tools …)" |
| `listeners[]` | a provider in the listener-type registry | `register_listener({type})`, `GET /__api/listener-types` |
| `hooks.on` | subscribers on the domain-event bus | — (server-side) |
| `hooks.gates` | `merge.before`, run before every merge | a 409 with the reason on the merge card |
| `hooks.channels` | notification channels next to Web Push and WhatsApp | — |
| `webhooks[]` | a custom webhook `ext-<name>-<id>` routed to a listener's `onWebhook` | a wake, like a poll |
| `tabs[]` | static pages at `/__ext/<name>/…` (sandboxed, or trusted — §7.1) | `open_tab({type:'ext', ext})` |
| `cards[]` | small pages in the side of every session, in the same sandbox as a tab | — |
| `statuses[]` | an icon in the list of sessions and a line in the side, after `ctx.setStatus` | — |
| `settings.schema` | a form in Settings → Extensions | `ctx.settings`, `EXT_SETTINGS` |
| `proxy.sites` | more origins a proxied site's tab reaches through the proxy (needs `proxy:sites`) | — (the tab just works) |
| `daemons[]` | **parsed, not run** in this version | — |

Two naming details worth knowing:

* An extension with **one** `tools[]` entry gets the server name `ext-<name>`;
  with several, each gets `ext-<name>-<tool>`. The A3 family covers both
  (`mcp__ext-<name>__*` and `mcp__ext-<name>-*`).
* `docs[].description` is the **trigger text**. It is the line Claude reads when
  deciding whether a skill is relevant, so write "Use when the user …".

### A proxied site that talks to its sibling hosts

A site opened in a tab runs on the host's origin (the `?__target=` proxy). An app whose API sits on another host
of its own (`app.example.com` calling `api.example.com`) is then blocked by that API's CORS allowlist, and a login
that only redirects to its own origin bounces out of the tab. An extension can declare the fix for its site:

```json
{
  "permissions": ["proxy:sites"],
  "proxy": { "sites": [
    { "target": "https://app.example.com", "origins": ["https://*.example.com"], "rewriteQuery": true }
  ] }
}
```

- `origins`: the page's requests to these hosts go through the proxy too, with the site's own origin as their
  `Origin` — exact origins, or `https://*.domain` for any subdomain.
- `rewriteQuery`: in requests to the site, the host's own origin in a query string (a `redirect_uri`) becomes the
  site's; the redirect the site then answers with is brought back into the tab.

The host knows nothing about which sites; the extension says so, and the owner sees `proxy:sites` at install.

### Tools without writing MCP

`kind:'module'` points at a TS file that exports `tools = [{name, description,
inputSchema, run}]`. The host wraps it with `mcp/ext-mcp.js` — a real MCP stdio
server — so you never touch the protocol. `kind:'mcp'` is the escape hatch: your
own server, any language, `{command, args, env}` (with `${EXT_DIR}` expanded).

### Tools that send to a person

A tool that sends something to a PERSON — a message, an email, a comment —
does not run when an agent calls it. The owner gets a card with the recipient
and the exact text; only when they press **Send** does the host run the tool,
with exactly those arguments. The agent gets `{pending:true}` at once and a
`[host] …` message with the outcome.

List such tools in the manifest:

```json
{ "outbound": ["slack_send_message"] }
```

A tool whose name reads as sending (`send`, `post`, `reply`, `comment`,
`publish`, `email`, `dm`, `notify`) is held whether it is listed or not, so a
sender that forgets to declare itself does not get a free pass. A call the host
makes itself — after the owner's Send, or from a tab the owner is using — runs
the tool normally. This closes the tool path; it is not a sandbox.

### Listeners for free

A provider answers two questions — "what is the baseline?" (`register`) and
"what changed since the watermark?" (`poll`) — and inherits the whole existing
machine: 5s scheduler, exponential backoff, auth-fail counting, TTL,
queue-until-idle delivery, coalescing, and watermark-after-delivery
(at-least-once). `poll` runs with a **20 second deadline**; a throw or a timeout
is a `transient` outcome, which is exactly what the backoff already handles.

### A tab, and how it talks back

`tabs[]` is a static page under `ui/`, served from an opaque origin (sandbox
without `allow-same-origin`): no cookie, no `/__api`. Everything it can do goes
through `window.arigami` (`<script src="/__ext-sdk.js">`) and is checked against
the manifest permissions by the cockpit shell.

The one call worth spelling out is `sendPrompt(text, {mode})` — how a form's
answer reaches the session:

| `mode` | behaviour | permission |
|---|---|---|
| `'auto'` *(default)* | the host's `deliverToSession` rule: session **idle** → sent now; session **busy** → queued **and** auto-play turned on, so it plays the moment the current turn ends | `session:prompts` or `session:message` |
| `'now'` | written to the session immediately, even mid-turn | `session:message` |
| `'queue'` | queued only — it sits there until the human presses ▶ (or auto-play is already on) | `session:prompts` |

`'auto'` is the default because a form that says nothing wants its prompt to be
acted on, not to wait behind a switch the tab cannot see. Protocol v1 is
unchanged: omitting the mode used to mean `'queue'` and now means `'auto'`; a
page that passes `'queue'` explicitly behaves exactly as it did. An extension
that holds only `session:prompts` never takes the "now" path — `'auto'` queues
for it (with auto-play) instead.

### A card in the side of a session

`"cards": [{ "id": "deploys", "title": "Deploys", "entry": "ui/card.html", "height": 140 }]` puts a small page in the side of every
session, under the summary. It is the same kind of page as a tab: the same sandbox (or the trusted tier, §7.1), the same
`window.arigami` and the same permissions. Three things are different:

* The side is about 300 px wide. `height` is fixed: 60 to 480 px, 160 by default.
* The page loads when the owner can see the card, and goes away when they fold it. Keep nothing in it that you cannot load again.
* A card is not a tab, so `setStatus` and `close` are refused.

### A status on a session

`statuses[]` declares what an extension can say about a session, for example "Build failed": a name in English and Hebrew, an SVG
icon from `ui/`, a colour of the theme and a priority. Its server code then sets one with a short text and a link:

```ts
ctx.setStatus({ id: 'failing', text: 'main, 2 tests', url: 'https://ci.example.com/run/42' });
```

The host keeps the status on the session and sends it to every open cockpit. The extension does not draw anything:

* **The list of sessions** shows one icon, of the status with the highest priority. Its tooltip lists all of them. The owner can
  move or hide it in Settings › Customization, with the item "Pull request and statuses".
* **The side of the session** shows a line for each source, with the text, the time and the link.
* **The project view** shows the same icon next to each task.

The pull request of a session is a built-in source of the same contract (`server/pr-status.ts`), read with the `gh` login of the
host. Nothing that the agent says changes it. The rules for a source, this one or yours:

* The engine does not know any service. It says `session.activity` (§9): the agent did something outside, a turn ended, or the owner
  opened the session. The source decides if that is about its service, and reads it again.
* Read in the background, and use as little of the service as you can. GitHub's status shares one query with the `github-pr`
  listeners, slows down for a quiet pull request and as the quota goes down, and stops at 1000 points so that agents can work.

A status never counts as "waiting for you". The state of a session says who acts now, and a status says where the work is.

All the fields and rules are in [`sdk/README.md`](../sdk/README.md#statuses).

### A tab in the LAUNCHER — creation flows that are not the core's

A tab whose manifest says `"openFrom": ["launcher"]` is offered as a **mode in
the new-session launcher**, next to "From ticket", "Empty session" and "From
trigger".

This is the seam for role-shaped work. Arigami is a generic host; "review a
pull request" belongs to a developer profile, "open the on-call page" to an
SRE's, and neither should become a mode every Arigami carries. They are the
same shape — pick something out of a system the core knows nothing about, then
start a session about it — so the core offers the slot and the profile fills it.

A launcher tab runs **before a session exists**, so `ready()` resolves with
`sessionId: null` and the session-scoped calls (`sendPrompt`, `setStatus`,
`openArtifact`) refuse with a message saying so. What it has instead:

- **`runTool`** — never was session-scoped. This is how the tab reaches the
  systems the core has no endpoint for: the extension's own server-side tools
  shell out to `gh`, a Jira client, whatever the profile needs.
- **`createSession(spec)`** — creates the session and hands the human over to
  it, exactly as the built-in modes do.

`createSession` needs **`host:create-session`**. That permission is in the
`host:` namespace rather than `session:` deliberately: every other permission
scopes a tab to the session it already lives in, and this one spawns a new
agent process with whatever `permissionMode` it asks for. It is the strongest
grant an extension can hold, and the install dialog prints it as such.

Two guards you get for free. `bin/host ext validate` warns when a manifest
claims the launcher surface without requesting the permission, and the cockpit
does not offer such a mode at all — one that can list and pick but not start is
worse than none, because the human only finds out at the last click. And
`spec` is an allowlist: the orchestration fields `POST /__api/sessions` accepts
(`master`, `kind`, `subtask`, `worktree`…) are dropped, so a sandboxed page
cannot graft its session into another session's dispatch tree.

Pass `agent` and the mode stays thin: the session inherits that agent's
persona, skills, engine, model and memory namespace, so the extension only has
to find the work — the agent already knows how to do it.

---

## 5. Runtime vs restart

| you changed | takes effect |
|---|---|
| `docs/*.md` body | immediately — Claude reads `SKILL.md` when it uses the skill |
| `listener.ts`, `hooks.ts` | on the next reload (mtime poll ≤30s, or `POST /__api/extensions/reload`) |
| `ui/*` | on the next page load of the tab |
| `manifest.json` settings, `enabled` | on the next reload |
| `package.json` / `bun.lock`, or a hand-run `bun install` | on the next reload — dependencies re-checked, and re-installed when allowed (§6.1) |
| a NEW tool, or a NEW skill | **the next session** (or `restart_session`) |
| the host itself | never — the loader needs no host restart |

The one genuine limit is the last-but-one row: `--mcp-config` and `--plugin-dir`
are fixed when a session's `claude` process is spawned, and a live child's
environment cannot be changed. That is a Claude Code constraint, not an Arigami
one.

---

## 6. Install, update, remove

```bash
bin/host ext list
bin/host ext validate examples/extensions/hello
bin/host ext add      examples/extensions/hello      # or a git URL; --trust for §7.1, --deps for §6.1
bin/host ext deps    hello        # allow + run `bun install` of its package.json (and the retry)
bin/host ext enable  hello        # / disable
bin/host ext trust   hello        # / untrust — the trusted tier (§7.1)
bin/host ext update  hello        # git pull --ff-only, only for a git checkout; goes back if the new version does not load
bin/host ext reload
bin/host ext remove  hello        # removes the dir; settings history is kept
```

With the host **running**, export an admin API token so the change reaches the
live process:

```bash
ARIGAMI_TOKEN=<admin api token> bin/host ext add <src>
```

Without it (or with the host down) the same commands run in-process against
`$ARIGAMI_DIR` — the same pattern as `bin/host profile`.

That fallback is what a **session** uses: the token a session holds
(`$ARIGAMI_TOKEN`) is a *session* principal, not an admin, so `POST
/__api/extensions/*` answers `403 admin only` to it. A session validates with
`ARIGAMI_TOKEN= bin/host ext validate <dir>` — blanking the token is what makes the
CLI run the check in-process instead of over REST — writes into
`user/extensions/<name>/` directly, and lets the mtime poll load it; `GET /__api/extensions` — readable by any signed-in
principal — is how it checks that the live host picked it up.

REST (admin-only, same gate as `/__api/profiles`):

| route | does |
|---|---|
| `GET /__api/extensions` | the registry view (readable by any signed-in principal) |
| `POST /__api/extensions/reload` | rescan and reload everything |
| `POST /__api/extensions/validate {source}` | validate a directory without installing |
| `POST /__api/extensions/add {source, trust?, installDeps?}` | copy a directory / shallow-clone a git URL; returns the manifest **and its permissions**. `trust:true` also grants the trusted tier (§7.1) — the caller must have named that consequence. `installDeps:true` allows and runs the dependency install (§6.1); the result carries `deps` |
| `PATCH /__api/extensions/:name` | `{enabled?, settings?, secrets?, trusted?, installDeps?}` (`trusted` = the tier, §7.1; `installDeps:true` = allow + install now, `false` = withdraw, §6.1) |
| `POST /__api/extensions/:name/update` | `git pull --ff-only`. When the new version does not load, the host goes back to the commit that did and answers `ok:false` with the reason |
| `DELETE /__api/extensions/:name` | remove the directory |
| `GET /__api/listener-types` | core + extension listener types (this is what the MCP `register_listener` enum is built from) |
| `POST /__api/ext/:name/tool/:tool {args}` | one tool call, for the browser SDK's `runTool` |

### 6.0 Bundled extensions (shipped with Arigami, off by default)

`<repo>/extensions/<name>/` (override: `ARIGAMI_BUNDLED_EXT_DIR`) holds extensions that ship **with** Arigami. They are
loaded in place, and only once an admin turned one on — `extensions.json` → `enabled[<name>] === true`, set by
`PATCH /__api/extensions/<name> {"enabled":true}`, `bin/host ext enable <name>` or Settings › Extensions › *Bundled with
Arigami*. Until then a bundled extension is not in the registry at all: no tools, no tab, no summary line — a host that
never turns one on behaves exactly as before. `GET /__api/extensions/bundled` lists them (`{name, title, description,
version, enabled, shadowed}`); a user extension of the same name wins (`shadowed`). Bundled code ships with the host, so
a bundled tab that asks for the trusted tier gets it without a second grant; it cannot be removed or `ext update`d,
only turned off. The one bundled today is `gatekeeper` (restricted sessions — see `extensions/gatekeeper/README.md`).

Two manifest fields exist for extensions like it:

- `"audience": "restricted"` — the `tools[]` servers are listed only for a session that runs under a session profile,
  and only through the MCP gateway (the tools then run in the host's shared process, never as a child of the session).
  A Full session's `--mcp-config`, `--disallowedTools` and first-turn summary line are unchanged. Calls through the
  gateway from a restricted session carry the host's facts about the caller in `_meta` (`arigami/profile` — the
  effective profile incl. its `grants`, `arigami/lineage`, `arigami/cwd`: a real path, '' when it leads out of what the
  session was given, `arigami/roots` and `arigami/objects`: where its git data may lie), which a module tool reads as `ctx.caller`.
- `"adminTools": [...]` — tools `POST /__api/ext/<name>/tool/<tool>` runs only for a signed-in admin **person** (the
  owner's tab); a session token or the host token gets 403.

### 6.1 Dependencies (`package.json`)

An extension may ship a `package.json`. Its `dependencies` are installed **into
the extension's own directory** (`user/extensions/<name>/node_modules`) — never
copied: `ext add`, a profile apply and an export all leave `node_modules`
behind, so on a new host they have to be installed.

```
user/extensions/sheets/
  package.json        { "dependencies": { "xlsx": "^0.18.5" } }
  bun.lock            pins them — commit it; the install is frozen to it
  node_modules/       built here by the host, never committed, never exported
  tools/module.ts     import * as XLSX from 'xlsx'
```

**When the host installs.** Right after an install or an update brought new
files (`ext add`, `ext update`, every profile apply — including one where the
files did not change, so an apply that was offline completes on the next one),
when an admin asks (`bin/host ext deps <name>`, the card's *Install
dependencies* button, `PATCH {installDeps:true}`), and on a reload that sees a
changed `package.json`/lockfile or finds them missing (a boot after a restore).
Only when the dependencies are not already satisfied: every declared package
present at a version matching its range, and installed from *this*
`package.json` + lockfile (a stamp, `node_modules/.arigami-deps.json`, records
which).

**Only when allowed.** The install fetches code from a package registry that
nobody here read, so it is its own decision — `extensions.json` → `deps[<name>]`,
like the trusted tier. It is granted by an admin (the checkbox in the install
dialog, `ext add --deps`, `ext deps <name>`, `installDeps:true` over REST) or
by applying a **trusted** profile bundle, which is already allowed to install
the extension's code. An extension cannot grant it to itself. Without it the
extension is installed, nothing is downloaded, and its status says so.

**How.** `bun install --production` in the extension directory, with
`--frozen-lockfile` when a `bun.lock`/`bun.lockb` is there (a `package.json`
that drifted from its lockfile fails instead of resolving afresh) and
`--no-save` when not (the host never writes a lockfile into your extension —
the directory keeps matching its source). Bounded by
`ARIGAMI_EXT_DEPS_TIMEOUT_MS` (default 180s); the whole process group is
killed at the deadline.

**No lifecycle scripts** (`--ignore-scripts`): neither the extension's own
`preinstall`/`postinstall` nor any dependency's runs. The install happens on a
click or on an unattended profile apply, with the host's privileges, and a
postinstall in some transitive package is code nobody reviewed — the classic
supply-chain path, which a lockfile alone does not close. The cost: a package
that needs a native build will not work this way. Run `bun install` by hand in
the extension directory (the mtime poll picks it up), or set
`ARIGAMI_EXT_DEPS_SCRIPTS=1` on the host to fall back to Bun's own policy, in
which only `trustedDependencies` run their scripts.

**When it fails** (offline, a registry error, a frozen lockfile that does not
match) nothing else does: the extension is still installed, and
`GET /__api/extensions` carries

```json
"deps":  { "needed": true, "state": "missing", "allowed": true, "lockfile": "bun.lock",
           "missing": ["xlsx"], "error": "dependencies missing: <bun's reason>" },
"error": "dependencies missing: <bun's reason>"
```

— the same line on the cockpit card, with a *Retry* button. A tool whose module
cannot import its package answers with that line instead of a bare `Cannot find
package`. A failure is not retried on every poll; a changed `package.json`, the
next profile apply or the button retries it. A profile apply reports
`deps: "ok" | "missing"` (and `depsError`) per extension, and is not failed by it.

**No restart after a fix.** Bun keeps a failed import for the life of a
process, so the loader never re-imports in place: listeners and hooks are
imported from a fresh copy whose `node_modules` links to the extension's, and a
tool server's spec carries the state of `node_modules` — once an install lands
(or a hand-run one is noticed by the poll), the next call gets a new process.

**Export.** A bundle never carries `node_modules`, and always carries what
makes the install the same install: `package.json` and the lockfile. An
extension that declares dependencies but has no lockfile is exported with a
warning (in the result and the bundle's README); so is a git-sourced one whose
`package.json`/lockfile has uncommitted changes (the bundle pins the commit).

---

## 7. Security model — read this before installing anything

**Extension code runs in the host process, with the host's privileges.** It can
read your files, spawn processes and reach your network. This is the same trust
you already extend to a skill with Bash, or to an MCP server you added by hand —
but say it out loud: *installing an extension is running someone's code as
yourself.*

What the host does to keep that honest:

* **Nothing is ever downloaded on its own.** You install from a directory or a
  git URL you named. There is no registry, no auto-update, no background fetch.
  An extension's npm dependencies are fetched only once an admin (or a trusted
  profile) allowed it for that extension, and without running install scripts
  (§6.1).
* **The permissions are shown first.** `ext add` prints `manifest.permissions`;
  the cockpit shows them on a confirmation card.
* **The installed commit is recorded.** `extensions.json` keeps the `sha` of each
  extension that is a git checkout, so a silent change is visible.
* **Per-extension enable/disable.** A disabled extension is parsed and listed and
  contributes nothing — no tools, no listener types, no hooks, no tab.
* **A3 still governs the tools.** Each extension gets a family `ext:<name>`; an
  agent whose allowlist does not name it cannot call its tools, enforced by all
  four existing layers.
* **Failures are contained.** A broken manifest, a listener that throws, a hook
  that throws: the extension is marked `error` (or the call becomes `transient`),
  an incident is filed, and everything else keeps running.
* **Gates fail CLOSED.** That is the exception, and it is deliberate: a
  `merge.before` gate that throws or times out (5 min) blocks the merge, because
  blocking is what a gate is for.
* **Tabs are sandboxed** — unless you granted the extension the trusted tier
  (§7.1). `/__ext/…` is served with
  `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups` and
  **without** `allow-same-origin`. The page has an opaque origin, no cookie and
  no reachable `/__api`; every capability goes through the postMessage bridge,
  which checks the manifest permissions. An extension a session wrote a minute
  ago cannot delete your sessions.
  Because that origin is opaque, the tab's own sub-requests carry no cookie
  either: the entry HTML (served only to an authenticated request) gets a
  `<base href="/__ext/<name>/~t/<token>/">`, where `<token>` is a 24h
  HMAC capability scoped to **that** extension — the same mechanism published
  artifacts use (F5). It opens no other extension, no `/__api`, and stops
  working the moment the extension is disabled. `/__ext-sdk.js` is public: it
  is a static script with no secrets, and it is the one file a sandboxed page
  must be able to load before the bridge exists at all.

What is **not** in the model: there is no isolation between an extension and the
host. Real isolation needs a separate OS user or a container, which is out of
scope here. Install extensions you would run as yourself.

### 7.1 Sandboxed vs trusted

A tab is served at one of two tiers. **Sandboxed is the default and covers
almost everything** — a form, a dashboard, a picker, anything that talks to the
session through `window.arigami`.

| | **sandboxed** (default) | **trusted** (`"trusted": true` + a grant) |
|---|---|---|
| CSP on `/__ext/<name>/…` | `sandbox allow-scripts allow-forms allow-popups`, no `allow-same-origin` | none |
| the cockpit's `<iframe sandbox>` | same list | absent |
| origin | opaque | the cockpit's own |
| session cookie | no | yes |
| `/__api` | unreachable; only the bridge | reachable **directly, as the signed-in human** |
| host proxy / service worker | unusable (an opaque origin cannot have one) | usable |
| own assets | through the `~t/<token>` capability in `<base>` | ordinary same-origin requests |
| `window.arigami` | works | works, unchanged |

The tier exists for one real case: **a tab that must embed host-PROXIED URLs**
(`/?__target=…`). The proxy is a service worker plus the auth cookie, and an
opaque origin can have neither, so those panes come back blank or 401 in a
sandboxed tab.

Say the consequence out loud, because that is the whole point of the grant: **a
trusted tab runs with your full cockpit session, exactly like the core UI.** The
manifest permission list still governs the bridge, but a trusted page does not
have to use the bridge — it can call `/__api` itself. Grant it only to a tab that
genuinely needs the origin, and only to code you have read.

Two yeses are required, and that is deliberate:

1. the **manifest** asks — `"trusted": true`;
2. a **human grants** it, recorded per extension in `$ARIGAMI_DIR/extensions.json`
   (`trusted: { "<name>": true }`).

The loader ANDs the two. So an extension you installed sandboxed cannot escalate
itself by adding the flag in a later commit: `ext update` pulls the new manifest,
the tab stays sandboxed, and the extension carries a warning until you decide.
Revoking is the same switch in reverse (the tab is remounted).

```bash
bin/host ext add ./compare --trust    # or answer the y/N it asks on a terminal
bin/host ext trust   compare          # grant later (after reading the code)
bin/host ext untrust compare          # back to the sandbox
```

In the cockpit: the install dialog shows a checkbox that names the consequence,
and each extension's card shows its tier with a grant/revoke button.
`GET /__api/extensions` reports `tier` (`'sandboxed' | 'trusted'`), `trusted` and
`trustRequested` for every row.

---

## 8. The example

`examples/extensions/hello` uses every contribution kind and needs no network:

```bash
bin/host ext add examples/extensions/hello
```

Then, from a **new** session:

```
mcp__ext-hello__hello_echo({ text: "world" })
register_listener({ type: "hello-tick", count: 3 })   # wakes you 3× and stops
open_tab({ type: "ext", ext: "hello" })
```

`docs/USAGE.md` inside it explains each piece; the loader turns that file into
the skill `/arigami-ext:hello`.

---

## 9. Domain events

Available to `hooks.on` (payloads are frozen for `apiVersion: 1`):

| event | payload |
|---|---|
| `session.created` | `{ sessionId, title, cwd, agent }` |
| `session.activity` | `{ sessionId, kind: 'outside' \| 'turn-ended' \| 'opened', tool?, action?: 'command' \| 'mcp' }` |
| `listener.fired` | `{ listenerId, sessionId, type, summary, terminal }` |
| `review.approved` | `{ sessionId, by, branch }` |
| `merge.done` | `{ sessionId, branch, base, sha, strategy, by }` |
| `merge.conflict` | `{ sessionId, branch, base, files }` |
| `action.answered` | `{ sessionId, actionId, kind, value }` |
| `setup.done` | `{ capability, ok, owner, sessionId }` |
| `incident` | `{ sessionId, action, outcome }` |
| `webhook.received` | `{ kind, customId, event, body }` |

`session.activity` needs the exact permission `events:session.activity` (a glob does not count), and never carries the command.

A timer, a socket or a watcher belongs in `hooks.start(ctx)`, which runs each time the extension loads and returns the function that
ends it. The host calls that function before a reload, a disable and a remove. What the top level of a module begins never ends.

These are in-process only: `emitLocal` never reaches the WebSocket, so a payload
a hook needs (a webhook body, for instance) is not broadcast to browsers.

---

## 10. Notifications

`server/notify.ts` is now the single way out of the host. It fans a payload out
to Web Push **plus** every registered channel:

* `whatsapp` is built in — it sends through the host's one paired WhatsApp
  process, so no second connection is opened. Set the default target with
  `notify.whatsappJid` in `config.json` (Settings › Connections › Notifications,
  which suggests the paired account's own JID; `POST /__api/config/notify`
  `{whatsappJid}`); a cron trigger's `deliver.whatsapp` may
  also carry an explicit JID (or `true` for the default).
* an extension adds channels from `hooks.ts`:
  `export const channels = { telegram: async (payload, ctx) => … }`.

A channel that is not configured is skipped in silence, and one that throws never
stops the others: a notification is not allowed to become an error.

---

## 11. Your own remote MCP servers

`$ARIGAMI_DIR/user/mcp-catalog.json` is merged into the core catalog, so you can
add a vendor's MCP server (capability id, setup card, `domains` allowlist)
without a PR:

```json
[{ "slug": "acme", "title": "Acme", "url": "https://mcp.acme.com/mcp",
   "auth": "oauth", "domains": ["acme.com", "mcp.acme.com"] }]
```

A user row can **add** a service; it can never shadow a core one, so a
hand-edited file cannot repoint `linear` somewhere else. Invalid rows are
dropped, and the merged list refreshes on every extensions reload.

For OAuth servers that require a Client ID Metadata Document (CIMD), set
`"oauthClientMetadata": true` and connect through the cockpit's public HTTPS
origin, which serves the metadata. An OAuth row can also set
`"oauthScope": "acme.read offline_access"` to limit the permissions requested.
A scoped connection uses the host gateway and asks the user to authorize it
manually. These two fields apply only to OAuth rows.

---

## 12. Writing one

The fastest way is to not write it: ask the session (§1, the `build-extension`
skill). By hand: read [`sdk/README.md`](../sdk/README.md), copy
`examples/extensions/hello` — or one of
[`skills/build-extension/templates/`](../skills/build-extension/templates)
(`tab`, `listener`, `tool`, `hooks`, each with a README listing its placeholders) —
and:

```bash
bin/host ext validate <your dir>     # says exactly what is wrong
bin/host ext add <your dir>
bin/host ext reload                  # after every edit (or wait ≤30s)
```

Import types with no install — the loader keeps
`$ARIGAMI_DIR/user/node_modules/@arigami/sdk` pointed at the repo's `sdk/`:

```ts
import type { ListenerProvider, Hooks, ToolDef } from '@arigami/sdk';
```
