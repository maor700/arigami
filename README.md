# Arigami

**Arigami — the self-hosted cockpit for a team of coding agents (Claude Code or
Codex) that runs on real desktops, hands you the wheel when it needs you, and learns your business only
with your approval.**

**Website:** [arigami-site.vercel.app](https://arigami-site.vercel.app) · **Film (42 s):** click the poster

[![Arigami in 42 seconds: one workspace for Claude Code and Codex](docs/media/film-poster.jpg)](https://github.com/maor700/arigami/releases/download/v0.5.1/arigami-film.mp4)

![Arigami hands you the wheel: a child agent hits 2FA on its own desktop, pushes to your phone, you type the code, it continues](docs/media/hands-you-the-wheel.gif)

## Install

**Desktop app** — download one file from the [latest release](https://github.com/maor700/arigami/releases/latest):

| your computer | file |
|---|---|
| Windows | the name ends with `x64-setup.exe` |
| Mac with an Intel processor | the name ends with `x64.dmg` |
| Mac with an Apple processor (M1 and newer) | the name ends with `aarch64.dmg`. If the release has no such file, use the one line below |
| Ubuntu, Debian | the name ends with `amd64.deb` |
| Fedora | the name ends with `x86_64.rpm` |
| other Linux | the name ends with `amd64.AppImage` |

The files are not signed yet, so Windows and macOS show a warning at the first start.

**One line (Linux / macOS / WSL)** — installs bun, the Claude Code CLI and the
host as a service, then prints the URL and a pairing code. It takes a few minutes
and asks for your sudo password once.
Before it: on Ubuntu or Debian, `sudo apt install -y curl`. On a Mac, `xcode-select --install`.

```bash
curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash
```

**Docker:**

```bash
git clone https://github.com/maor700/arigami && cd arigami
cp docker/.env.example .env      # Claude auth (see the file)
docker compose up -d             # downloads the image (about 3 GB)
docker compose logs arigami      # prints the pairing code
```

Then open `http://localhost:3199/__host/`.

**Manual** (needs git, unzip, [bun](https://bun.sh) ≥ 1.2 and the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code/setup)):

```bash
git clone https://github.com/maor700/arigami && cd arigami
bun install && (cd web && bun install && bun run build)
bin/host start                   # → http://localhost:3099/__host/
bin/host pair                    # prints the pairing code for the first sign-in
```

Then open the cockpit, enter the pairing code, pick a profile bundle (see
[Profiles](#profiles)) and let Setup walk you through Claude or Codex auth, git
and your first repo. To remove Arigami: [docs/INSTALL.md § Uninstall](docs/INSTALL.md#uninstall).
`install.sh --profile <bundle>` pre-selects one.
Details: [docs/INSTALL.md](docs/INSTALL.md) · [docs/DOCKER.md](docs/DOCKER.md)
· [docs/DEPLOY.md](docs/DEPLOY.md).

The one line installs these for you: [bun](https://bun.sh) ≥ 1.2, git +
`gh`, and the Claude Code CLI signed in with **your own subscription** — no API
keys, no OpenRouter. (`ANTHROPIC_API_KEY` works too if you prefer metered
billing.) Codex instead or as well: `npm i -g --prefix ~/.local @openai/codex`, then sign in with
ChatGPT or an OpenAI API key — see [Engines](#engines).

## What it is

- **A team of agent sessions, not one chat.** A project-manager session
  decomposes work, spawns children in their own git worktrees, tasks them, reads
  back thin results, and integrates. Cron and listeners (mail, webhooks, Linear,
  Slack) wake sessions on their own. One origin, one Bun server, one UI on your
  phone or laptop.
- **Real desktops, and it hands you the wheel.** On Linux and in Docker, every session can drive a browser
  on its own Xvfb+VNC desktop (not on macOS and Windows). At login, 2FA, CAPTCHA or payment it pushes to your
  phone, you take over the screen, tap Done, and it continues — the human is in
  the loop exactly where the human is needed.
- **A second brain with a human gate.** Sessions write episodes, propose memory
  facts and skill changes — all of it lands in *Pending* with a diff, undo and
  scan, and nothing is written until you approve. Fold the cockpit to your
  business with **profile bundles** (repos + skills + memory seed + cron).
- **A team of agents (the Team section).** An agent is *who* — a persistent identity with a
  persona, shared skills it should use, its own memory namespace, default model
  and budget; sessions are born from it (`create_session({agent})`) and wear its
  emoji in the rail. Create one from any chat with an editable card, DM it in
  its home chat, and manage it on its own page. See [docs/AGENTS.md](docs/AGENTS.md).

## Engines

Each session runs on one engine, chosen at creation: `claude` (Claude Code CLI)
or `codex` (OpenAI Codex CLI). Accounts, quota recovery, agent allowlists and
Composio work on both; the default is Settings › Host › default engine. What
differs, and what does not work on Codex yet: [docs/ENGINES.md](docs/ENGINES.md).

## Profiles

A profile bundle folds the cockpit to a purpose — repos + skills + memory
seed + cron, applied additively (new skills land in `$ARIGAMI_DIR/skills`,
cron jobs start disabled). The product ships no example profiles: they come from your
organisation's profile repo (a git URL) or `~/.arigami/profiles/` — see [profiles/README.md](profiles/README.md).

`install.sh --profile <name>` · `bin/host profile apply <name>` · Setup → Profile.
Write your own; see [docs/INSTALL.md](docs/INSTALL.md) §3.

## Why not …

| | Arigami | OpenClaw | Hermes Agent | Claude Cowork |
|---|---|---|---|---|
| Self-hosted | ✅ | ✅ | ✅ | ❌ |
| Model / billing | your Claude Code and/or ChatGPT/Codex login | any provider, API keys | any provider, API keys | Claude (Anthropic cloud) |
| Multi-agent orchestration | PM → children, worktrees, cron | YAML graphs | weak | ❌ |
| Real desktop per agent + human takeover | ✅ VNC, push to phone | ❌ | ❌ | built-in browser, cloud only |
| Learns (memory + skills) | ✅ | via skills | ✅ core | ❌ |
| Human gate on learning | pending + diff + quarantine, always | skill staging | opt-in, no diff | — |
| Profile bundles (fold to a business) | ✅ | ❌ | ❌ | ❌ |

## Security posture

Agents here run shell commands, browsers and git with your credentials, so the
cockpit is treated as an admin console, never a public site:

- **Authenticated by default.** Session cookie, first sign-in by pairing code,
  optional OIDC (Google/GitHub/your IdP) — [docs/AUTH.md](docs/AUTH.md).
- **Binds `127.0.0.1` and fails closed.** Reaching it from another device goes
  through a tunnel you control: `tailscale serve` (private to your tailnet, real
  HTTPS) or Caddy/your reverse proxy with TLS. Never `tailscale funnel`.
- **The cockpit is never funnelled.** The only surfaces that open without a
  cookie are signed, expiring share links for artifacts and webhooks.
- **Agents never print absolute URLs.** Everything the host hands you is a
  host-relative path, so links work from `localhost`, a tailnet or a proxy.
- **Skills and memory are never auto-written.** Proposals wait in *Pending*.
- **Telemetry is off by default.** Opting in sends only funnel milestone names,
  version, OS/arch and a random id — never prompts, paths or hostnames.
  `DO_NOT_TRACK=1` always wins; Settings shows the exact payload —
  [docs/TELEMETRY.md](docs/TELEMETRY.md).

Threat model and hardening: [docs/SECURITY.md](docs/SECURITY.md). Report
vulnerabilities: [SECURITY.md](SECURITY.md).

## Docs

- [docs/INSTALL.md](docs/INSTALL.md) — all the ways to install, update and remove
- [docs/AUTH.md](docs/AUTH.md) — sign-in, pairing, OIDC, migrating a live host
- [docs/DEPLOY.md](docs/DEPLOY.md) — systemd units, restart/upgrade from the cockpit
- [docs/DOCKER.md](docs/DOCKER.md) — image, volumes, Kubernetes notes
- [docs/ENGINES.md](docs/ENGINES.md) — the two agent engines (Claude Code, Codex): accounts, quota, what differs, limitations
- [docs/SPEC.md](docs/SPEC.md) — data model, REST/WS API, host MCP tools, UI
- [docs/ONBOARDING.md](docs/ONBOARDING.md) — repos, profiles, readiness gates
- [docs/TRIGGERS.md](docs/TRIGGERS.md) · [docs/DISPATCHER.md](docs/DISPATCHER.md) — listeners, cron, PM → children
- [docs/RESILIENCE.md](docs/RESILIENCE.md) — the host supervisor: per-session health, the recovery ladder (respawn, token refresh, account switch, the fable → sonnet → haiku model ladder), synthesized reports for a child that never reported, the incident log and the "waiting for you" queue
- [docs/AGENTS.md](docs/AGENTS.md) — agents (Team): persona, memory namespace, `create_session({agent})`, the Rail section and chat card; A2: connections + Chrome profile + cron per agent; A3: host-enforced tool/domain allowlists, daily budgets, activity ledger with cost, auto-approved actions; A4: slash-commands, @mentions, bundles that ship agents; A5: revocable `publish`, human-approved share links, budgets that stop turns; M1: a vendor MCP grant per agent
- [docs/EXTENSIONS.md](docs/EXTENSIONS.md) — extensions: add tools, docs, listener types, hooks, merge gates, notification channels and tabs at RUNTIME, from a git repo you own — no core edit, so `git pull --ff-only` keeps working. Or just ask your session for one (`/extend`, the [build-extension](skills/build-extension/SKILL.md) skill). Contract: [sdk/README.md](sdk/README.md)
- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) — which provider connects what (`native-mcp` / `composio` / `local`), connecting a vendor's own MCP server, per-agent grants, what a backup does and does not carry
- [docs/TELEMETRY.md](docs/TELEMETRY.md) — opt-in telemetry: what is sent, how to turn it off, self-host the collector
- [docs/SECURITY.md](docs/SECURITY.md) · [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

Windows: `bin\host` starts and manages the host (start, launch, pair, doctor, and
install as a Scheduled Task); `server/lib/platform.ts` normalizes the POSIX assumptions.
macOS: `bin/host install` registers a launchd agent and `bin/install-app` builds
a one-click `Arigami.app`.

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Contributions are
accepted under the DCO ([CONTRIBUTING.md](CONTRIBUTING.md)).
