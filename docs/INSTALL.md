# Installing Arigami

Four ways. The first three below end with a cockpit that only this computer can open
(see [AUTH.md](AUTH.md)) and a one-time **pairing code** that creates the admin.
The address is `http://127.0.0.1:3099`, and `http://localhost:3199` in Docker. The desktop app opens its own window and needs no code.

| way | when | doc |
|---|---|---|
| **`install.sh`** — one-liner on a VPS / laptop | Debian/Ubuntu, Fedora, macOS, WSL | this page |
| **Docker** | you already run containers | [DOCKER.md](DOCKER.md) |
| **manual** | you want to see every step | [DEPLOY.md](DEPLOY.md) |
| **desktop app** | Windows, Mac or a Linux desktop, without a terminal | the table in the [README](../README.md#install) |

## 1. One-liner

Before it: Ubuntu and Debian desktops have no `curl` (`sudo apt install -y curl`), and macOS needs the command line tools of Apple (`xcode-select --install`).
On Linux the installer asks for your sudo password once, at the start.

```sh
curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash
```

or, with options:

```sh
curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh -o install.sh
bash install.sh --server --profile <name|git-url>
```

What it does, in order (every step is skipped when already satisfied, so
re-running is a no-op):

1. **Detects the OS** — Debian/Ubuntu (`apt`), Fedora/RHEL (`dnf`), macOS
   (ready downloads, no Homebrew), WSL (Linux path, no desktop by default).
2. **Base packages** — `git gh ripgrep python3 ffmpeg curl` (+ `unzip`). On a
   Mac only `gh` and `rg`, and only when they are missing, from the releases of
   those projects into `~/.local/lib/arigami-tools`.
3. **node 22** (the `claude` CLI and whatsapp-mcp need it) — NodeSource on
   Debian, `nodejs22` on Fedora, `nodejs.org` on a Mac, into
   `~/.local/lib/arigami-tools`. Only Arigami uses that one: a node that you
   already have stays the default.
4. **bun** — `bun.sh/install`, into the service user's `~/.bun`.
5. **claude** — the native installer (`claude.ai/install.sh`, self-updating;
   not npm).
6. **Desktop stack** (`--desktop`, default on a Linux workstation) —
   `xvfb x11vnc openbox tint2 x11-utils fonts-noto` + Google Chrome on amd64 /
   Chromium on arm64. The host starts `:99` itself on boot. Not available on
   macOS. Fedora has no `tint2`, so the desktop has no panel there. If this step
   fails, the install continues without a desktop.
7. **Clone or `git pull --ff-only`** into `--dir` (default `/opt/arigami` as
   root, `~/.local/share/arigami` otherwise). Running `bash install.sh` from an
   existing checkout uses that checkout.
8. `bun install --frozen-lockfile` + web build.
9. **Data dir** `$ARIGAMI_DIR` (default `~/.arigami` of the service user) and,
   with `--unattended`, the `env` file (see below).
10. **Service** — renders `deploy/systemd/arigami.service` through
    `bin/host render-unit`, `systemctl enable --now arigami`. macOS → launchd
    via `bin/host install`. Without systemd (WSL1, a container) it starts the
    host, which then does not start by itself after a reboot. `--no-service` skips this.
11. **Waits for `/__api/config`** and prints the cockpit URL + the pairing code
    (`$ARIGAMI_DIR/run/pairing-code`).
12. `--profile <src>` — stages a [Profile Bundle](#3-profile-bundles).

### Flags

| flag | meaning |
|---|---|
| `--server` | VPS mode: no desktop stack |
| `--desktop` / `--no-desktop` | force the Xvfb/VNC/Chrome stack on or off |
| `--unattended` | no prompts; persist secrets from the environment to `$ARIGAMI_DIR/env` (0600) |
| `--dir DIR` | checkout location |
| `--user USER` | service user (created on Linux when missing). Default: you, or `arigami` when you run the installer as root |
| `--profile <name\|dir\|git-url>` | profile bundle to apply after first start |
| `--no-service` | install everything, start nothing |
| `--dry-run` | print the plan, change nothing |
| `--repo URL` / `--branch B` | where to clone from (defaults: GitHub `master`) |
| `update` | the upgrade path: `git pull --ff-only` → `bun install` → web build → restart. The cockpit's **Update** button (Settings → Host → Version, `POST /__api/host/upgrade?when=confirm`) does the same pull/install/build and then waits for your restart click. Versions are normally minted **automatically**: a green CI run on master triggers `.github/workflows/version-bump.yml`, which bumps by conventional commits, tags `vX.Y.Z` and publishes. By hand it is still `bun run release <patch\|minor\|major>` + `git push --follow-tags`. `bin/host upgrade [--check]` is the CLI update path on a live host. See docs/RELEASING.md |

### Environment (`--unattended`)

| var | effect |
|---|---|
| `ARIGAMI_DIR` | data dir (everything the host owns lives here) |
| `ARIGAMI_PORT` | port (default 3099) |
| `ARIGAMI_PUBLIC_URL` | external origin (behind Caddy / `tailscale serve`) |
| `ARIGAMI_ADMIN_EMAIL` | admin email the pairing step should use |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude subscription token from `claude setup-token` (headless) |
| `ANTHROPIC_API_KEY` | API-key billing instead of a subscription |
| `ARIGAMI_CODEX_BIN` | codex binary when it is not on PATH |
| `COMPOSIO_API_KEY`, `GH_TOKEN` | integrations |
| `ARIGAMI_PROFILE` | same as `--profile` |

They are written as `KEY=VALUE` lines to `$ARIGAMI_DIR/env`, which the service
loads on Linux and on macOS. On a Mac that was installed with version 0.40 or older, this starts after the next
`install.sh update` or `bin/host restart`. The installer never prints their values.
`ARIGAMI_PORT` is kept there also without `--unattended`, so
`… | ARIGAMI_PORT=3100 bash` is enough when another program uses port 3099.

### After install

```
  Arigami is running.
  cockpit:      http://127.0.0.1:3099/__host/
  pairing code: 4F7K-2Q9M   (enter it once in the cockpit → creates the admin)
  manage:       /opt/arigami/bin/host status|logs -f|doctor|restart
```

Open the cockpit, paste the code. From a phone/another machine, put the host
behind `tailscale serve` or Caddy (`ARIGAMI_PUBLIC_URL`) — the host itself
stays on loopback. `bin/host doctor` is the health screen; `bin/host pair`
mints a new code.

What follows the code is the **minimal setup** (F8): one screen — *Connect
Claude* (authorize link + paste the code, or a token), *Connect Codex* (ChatGPT sign-in, or an
OpenAI API key) or *Connect Gemini*; one of them enables **Start**, which opens
the first session in the empty `$ARIGAMI_DIR/workspace`. `onboarding.json`
records `mode:"minimal"`; nothing else is asked up front — GitHub, WhatsApp,
Gmail, remote access connect from the chat the moment the agent needs them
(see CONNECT.md). "Run full setup" (small link) switches to `mode:"full"` and
opens the 9-step wizard. The first screen of the cockpit is a single question
("What would you like me to do?") with three suggestions — screenshot a site,
connect WhatsApp, clone a repo. The empty chat of the first session shows the same question; ticket/trigger launchers live behind *Advanced*
and the Linear tab only appears once Linear is connected.

### Codex-only

The installer sets up `claude` only. For Codex, as the service user: `npm i -g --prefix ~/.local @openai/codex` (or a
release binary from github.com/openai/codex/releases, pointed at with `ARIGAMI_CODEX_BIN`), then
*Connect Codex* on the first screen (ChatGPT sign-in or an OpenAI API key), or `codex login` on the host
(picked up as the `codex-home` account). Claude stays optional; `bin/host doctor` prints a `codex:` row.
Engine differences: [ENGINES.md](ENGINES.md).

### Update

```sh
bash /opt/arigami/install.sh update     # or: Settings → Host → Upgrade in the cockpit
```

It updates the checkout that holds this `install.sh`. The installer prints the exact line for your computer at the end.
Refuses to run on a dirty checkout (same guard as the cockpit). `bin/host upgrade --check` only looks.

The one-liner updates too. It keeps the folder, the user, the data folder and the port of the service that is already here,
and restarts Arigami only if the code or the settings changed. It refuses `--user` with another user.

### Root

Claude Code refuses to work without permission prompts as root, so Arigami must not run as root.
When you run the installer as root, it creates the user `arigami` and runs the service as that user: the program is in
`/opt/arigami`, the data in `/home/arigami/.arigami`. `/opt/arigami/bin/host …` works from root and uses the data of that user.

An older install that already keeps its data in `/root/.arigami` stays as it is, and the installer warns. It continues to work as root.
To move it to the user `arigami`, run this as root:

```sh
/opt/arigami/bin/host export --full /root/arigami.tgz && /opt/arigami/bin/host uninstall && mv /root/.arigami /root/.arigami-old
# continue only if the line above ended without an error
curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash
/opt/arigami/bin/host stop && /opt/arigami/bin/host import /root/arigami.tgz && /opt/arigami/bin/host start
```

The backup has the conversations, the sign-ins and the settings, but not the repos, the folders in which sessions worked, the SSH keys,
the WhatsApp pairing or the Claude history in `/root/.claude` ([BACKUP.md](BACKUP.md)). A path in `/root` stays closed to the new user. Copy what you need, and keep
`/root/.arigami-old` until everything works.

### Uninstall

```sh
~/.local/share/arigami/bin/host uninstall      # /opt/arigami/bin/host for an install as root
```

It stops Arigami and removes its service. It keeps everything else, because `~/.arigami` can hold work that exists nowhere
else, and prints what stays and how to delete it:

| stays | what it is |
|---|---|
| `~/.arigami` | conversations, sign-ins (tokens), settings, and the folders in which sessions worked |
| `~/.local/share/arigami` or `/opt/arigami` | the program |
| `~/.local/lib/whatsapp-mcp` | the WhatsApp bridge and its pairing |
| `~/.local/lib/arigami-tools` (Mac) | node, `gh` and `rg` that the installer downloaded |
| `~/.bun`, `~/.local/bin/claude`, `~/.claude` | bun and Claude Code, which you may use without Arigami |
| system packages | git, node, ffmpeg, Chrome and the rest of step 2, 3 and 6 |

Docker: `docker compose down` keeps the data, `docker compose down -v` deletes it.
Desktop app: select **Quit** in the tray menu first, then remove the app as any other. Its data stays in `~/.arigami-desktop`.

## 2. Verifying on a clean VM

```sh
# Ubuntu 24.04, fresh, as root
apt-get update && apt-get install -y curl
curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash -s -- --server --profile <name|git-url>
systemctl status arigami           # active (running)
/opt/arigami/bin/host doctor       # manager: systemd, pairing code pending, profile pending: <name>
bash /opt/arigami/install.sh       # second run: every step "(already)"
bash /opt/arigami/install.sh update
```

`--desktop` on the same VM: `DISPLAY=:99 xdpyinfo` works after the host boots.

Without root (e.g. a shared box) the installer works when git, curl, unzip and
node ≥ 22 are already there. If one is missing, it stops at the start and says which:

```sh
bash install.sh --dir ~/arigami --no-service
~/arigami/bin/host start
```

## 3. Profile bundles

A **Profile Bundle** is the unit of install / showcase / export (spec K3): a
directory or git repo that "folds" a fresh host to a purpose.

```
my-bundle/
├── profile.json          # {name, version, title, description, repos[], plugins[], workflows[], issueSource}
├── README.md
├── skills/<name>/SKILL.md
├── memory-seed/USER.md   # optional
├── memory-seed/MEMORY.md # optional
├── cron.json             # [{name, prompt, schedule:{kind:"cron|interval|at", value}, enabled?, agent?}]
└── agents/<slug>/        # A4, optional — agents (Team) the bundle ships
    ├── agent.json        #   {name, emoji?, color?, model?, skills?[], tools?[], domains?[], budget?, autoApprove?[]} — no secrets
    ├── persona.md        #   ≤ ~20 lines "who you are + limits"
    └── assets/           #   brand/style references (optional)
```

The repo ships no example bundles — yours comes from your organisation's profile repo (a git URL) or `$ARIGAMI_DIR/profiles/` (see `profiles/README.md`).

### What "apply" does (idempotent, additive)

| part | effect |
|---|---|
| `repos[]` | upserted into `repos.json` — Setup then provisions them per step |
| `skills/` | staged through the skill-proposal pipeline (M3). **Shipped bundle + new skill ⇒ applied.** External bundle, or any change to an existing skill ⇒ **pending proposal** in Brain (§7.12) |
| `memory-seed/` | lines **appended** to `USER.md` / `MEMORY.md` only when missing — never overwrites |
| `cron.json` | cron triggers registered **disabled** unless `enabled:true` on a shipped bundle; named `[<bundle>] <name>` so re-apply finds them; `agent` = the slug the runs are born from (used when the host has it) |
| `agents/` | **created** under `$ARIGAMI_DIR/agents/<slug>` when absent (record + persona + assets, skills the host lacks are dropped and reported); an **existing** agent is yours — left alone unless `--force` / `{"force":true}` (A4, `docs/AGENTS.md`) |
| provenance | `$ARIGAMI_DIR/profile.json` — what was applied, when, from where (with history) |

### Ways to apply

```sh
install.sh --profile <name|git-url>                # staged as $ARIGAMI_DIR/pending-profile; Setup finishes it
bin/host profile list | current | validate <src>
bin/host profile apply <name|dir|git-url> [--force]   # host down → applied now; host up → staged (or via ARIGAMI_TOKEN=<admin API token> → REST); --force overwrites agents you edited
```

REST (admin):

```
GET  /__api/profiles              → {bundles:[…], pending}
GET  /__api/profiles/current      → {current: <provenance>, pending}
POST /__api/profiles/validate     {source}  → summary + {ok, errors, warnings}
POST /__api/profiles/apply        {source, force?}  → {ok, report}      # source may be "pending"; force overwrites existing agents
```

`source` is a name from the shipped dir (empty by default), an installed name
(`$ARIGAMI_DIR/profiles/<name>`), a directory, or a git URL (shallow-cloned
into `$ARIGAMI_DIR/profiles/<name>` and `git pull --ff-only`ed on re-apply).

### Writing your own

Create a directory with a `profile.json` (change `name`), add skills
(each needs YAML frontmatter with a `description`), keep memory seeds short
(they share the ~600/900-token caps of `USER.md`/`MEMORY.md`), and validate:

```sh
bin/host profile validate ./my-bundle
```

## 4. Extensions

A **Profile Bundle** ships a starting configuration; an **extension** adds
capability — tools, docs, listener types, merge gates, notification channels and
cockpit tabs — to a running host, at runtime, from a git repo you own. Nothing is
added to `/opt/arigami`, so `git pull --ff-only` (and therefore every future
upgrade) keeps working.

```sh
bin/host ext validate examples/extensions/hello
bin/host ext add      examples/extensions/hello    # or a git URL
bin/host ext list
```

Extension code runs with the host's privileges — `ext add` prints the
permissions the manifest asks for before you enable it. Full picture:
[docs/EXTENSIONS.md](EXTENSIONS.md); the contract for writing one:
[sdk/README.md](../sdk/README.md). You can also just ask a session to build one
for you — `/extend`, the [build-extension](../skills/build-extension/SKILL.md)
skill: it scaffolds into your own repo, validates, loads it and opens it in the
same chat.

## 5. Backup, restore, migration

See [docs/BACKUP.md](BACKUP.md): `bin/host export --full|--bundle`, `bin/host import`, Settings → Host → Export / Import, and the laptop → VPS → Docker recipes.
