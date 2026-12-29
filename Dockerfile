# syntax=docker/dockerfile:1

#############################################
# Stage 1 — build the web cockpit (Vite → web/dist)
#############################################
FROM oven/bun:1-debian AS web
WORKDIR /app/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build      # → /app/web/dist

#############################################
# Stage 2 — runtime
#############################################
FROM node:22-bookworm-slim AS runtime
ARG TARGETARCH

# --- OS deps the host + the agent need at runtime ---
#   git      : worktrees / diffs the sessions create
#   ripgrep  : claude's file search
#   curl/ca  : installers + outbound HTTPS
#   procps   : ps/kill used by the watchdog
#   lsof     : background-shell liveness/kill (server/claude.js writerPids)
#   python3  : server/lib/pty-bridge.py, which backs the Accounts "add account"
#              (`claude setup-token`) and MCP-login flows. Without it those
#              buttons fail with a spawn ENOENT — `claude setup-token` run by
#              hand under `docker compose exec -it` still works, since that has
#              a real TTY and needs no bridge.
#   jq       : JSON in shell skills (queue scripts, PR context, upload URLs)
#   sudo     : the workspace owner is admin in their own container (below)
#   iptables : only for the Helm chart's `isolation.sandbox` init step, which limits the pod's sandbox container to
#              the host's API and the egress proxy (it runs with NET_ADMIN; nothing else here can use it)
#   tini     : PID 1 of that sandbox container — reaps what a session's processes leave behind
#   gh        comes from the apt repo below
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates ripgrep procps lsof python3-minimal less openssh-client gnupg gosu jq sudo iptables tini \
    && rm -rf /var/lib/apt/lists/*

# --- Everyday CLI tools agents reach for (~30MB): archives (unzip/zip, xz,
#     bzip2, zstd), file, network debugging (ss/ip, nc, dig), rsync, the
#     sqlite3 shell, patch and nano. pip/venv for user-level Python installs
#     into ~/.local (see PATH below). ---
RUN apt-get update && apt-get install -y --no-install-recommends \
      unzip zip xz-utils bzip2 zstd file iproute2 netcat-openbsd dnsutils rsync sqlite3 patch nano \
      python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/*

# --- GitHub CLI (optional; sessions use it for PRs) ---
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# --- Desktop stack (B2 / spec §7.3): the host's global-desktop autostart
#     (server/lib/desktops.ts) spawns Xvfb :99 + openbox + tint2 + x11vnc on
#     loopback at boot, and per-session desktops on demand. No supervisord,
#     no systemd — the host process owns them. dbus-x11 gives Chrome a session
#     bus; fonts-noto(+emoji) cover the scripts/emoji the agent screenshots.
#     lxterminal is the desktop's terminal (panel icon + right-click "Terminal",
#     wired by server/lib/desktop-terminal.ts): VTE-based, so Hebrew/Arabic get
#     real BiDi, and ~+3MB because Chrome already pulls in GTK3 (xterm costs the
#     same and has no BiDi). xclip backs cockpit → desktop paste
#     (server/lib/desktop-clipboard.ts); scrot is capture_screen's fallback
#     when the VNC grab fails (server/vnc.ts). ---
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11vnc openbox tint2 x11-utils xauth dbus-x11 lxterminal xclip scrot \
      fonts-noto-core fonts-noto-color-emoji fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# --- Browser (spec §7.4): Google Chrome on amd64 (official deb), Chromium on
#     arm64 (Google ships no arm64 deb). Both land behind one stable path so
#     CHROME_BIN is arch-independent. Chrome runs with --no-sandbox as the
#     non-root user; server/lib/chrome.ts adds that flag when /.dockerenv exists. ---
RUN set -eux; \
    apt-get update; \
    if [ "$TARGETARCH" = "amd64" ]; then \
      curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb; \
      apt-get install -y --no-install-recommends /tmp/chrome.deb; \
      rm -f /tmp/chrome.deb; \
      ln -sf /usr/bin/google-chrome-stable /usr/local/bin/arigami-chrome; \
    else \
      apt-get install -y --no-install-recommends chromium; \
      ln -sf /usr/bin/chromium /usr/local/bin/arigami-chrome; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    /usr/local/bin/arigami-chrome --version
ENV CHROME_BIN=/usr/local/bin/arigami-chrome

# --- Bun (the host's own runtime) — the static binary from the official image
#     (~95MB; the `bun` npm package weighs 350MB+ once unpacked). ---
COPY --from=oven/bun:1-debian /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx && bun --version

# --- Engine CLIs are NOT in the image. Claude Code installs into ~/.local on
#     the volume at first boot (the official native installer, latest release;
#     server/lib/claude-update.js), codex the first time a Codex account is added
#     (server/lib/engine-install.ts). Both then update in place there, so they
#     follow their own release channel instead of the image's. ---

# --- Playwright MCP + ffmpeg (visual ticket skills: screenshots/GIFs; ffmpeg also renders the desktop
#     wallpapers, server/lib/desktop-wallpaper.ts).
#     No bundled Playwright Chromium: the MCP is registered by the entrypoint
#     with `--executable-path $CHROME_BIN`, so it drives the same Chrome/
#     Chromium as the desktop (saves ~700MB vs `playwright install --with-deps`). ---
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g playwright @playwright/mcp \
    && npm cache clean --force && rm -rf /root/.npm

# --- whatsapp-mcp (Baileys bridge the host spawns via `npx tsx`; B2). Cloned
#     at build time at a pinned commit so the image is reproducible; `tsx` is
#     installed globally so the first bridge start needs no network. The
#     checkout's auth_info/ is symlinked onto /data by the entrypoint (upstream
#     hardcodes it next to src/); the message DB goes to ARIGAMI_WA_DATA_DIR. ---
COPY scripts/install-whatsapp.sh scripts/prepare-whatsapp.mjs scripts/whatsapp-status.ts scripts/whatsapp-media.ts scripts/whatsapp-transcribe.ts /opt/arigami-whatsapp-setup/
RUN ARIGAMI_WA_MCP_DIR=/opt/whatsapp-mcp bash /opt/arigami-whatsapp-setup/install-whatsapp.sh \
    && chown -R node:node /opt/whatsapp-mcp

WORKDIR /app

# --- host server deps (public registry only — no private packages needed).
#     NOTE: not --frozen-lockfile — the committed bun.lock drifts from
#     package.json (e.g. @types/node), so frozen aborts both here and locally.
#     Plain install uses the lockfile as a resolution hint and succeeds. ---
COPY package.json bun.lock ./
RUN bun install

# --- app source + built web cockpit ---
COPY server/ ./server/
COPY mcp/ ./mcp/
COPY mods/ ./mods/
COPY sdk/ ./sdk/
COPY skills/ ./skills/
COPY docs/ ./docs/
COPY profiles/ ./profiles/
COPY bin/ ./bin/
COPY .claude-plugin/ ./.claude-plugin/
# Bundled extensions (off until an admin enables them; server/extensions.ts BUNDLED_EXT_DIR = <repo>/extensions).
COPY extensions/ ./extensions/
# The sandbox's agent, egress proxy and init (docs/SANDBOX.md): run by the tenant chart's sandbox containers.
COPY docker/sandbox/ ./docker/sandbox/
COPY tsconfig.json VERSION ./
COPY --from=web /app/web/dist ./web/dist

# --- all writable state lives on the mounted volume; nothing in the image layer.
#     Every path below is read from env by server/lib/config.ts + state.ts.
#     DISPLAY/ARIGAMI_SCREEN_ENABLED/ARIGAMI_GLOBAL_DESKTOP=1 turn on the global
#     desktop autostart (=1 opts in although /data/.arigami is not ~/.arigami);
#     ARIGAMI_WA_* point the WhatsApp bridge at the build-time checkout and at
#     the volume for its DB. ---
# F8: what Settings → Host shows in a container (no git checkout inside):
# the image ref, the commit it was built from, and that docker is the supervisor
# (compose: restart: unless-stopped → exit 0 = restart).
ARG ARIGAMI_IMAGE=arigami:local
ARG ARIGAMI_COMMIT=
ARG ARIGAMI_BRANCH=
ENV ARIGAMI_IMAGE=${ARIGAMI_IMAGE} \
    ARIGAMI_COMMIT=${ARIGAMI_COMMIT} \
    ARIGAMI_BRANCH=${ARIGAMI_BRANCH} \
    ARIGAMI_SUPERVISOR=docker
# LANG/LC_ALL: the slim base leaves the locale at POSIX, so git octal-escapes
# non-ASCII paths and terminals show raw bytes; C.UTF-8 ships with libc.
# PATH: ~/.local/bin (on the /data volume) first — the only place a user-level
# install (`pip install --user`, `npm i -g --prefix ~/.local`, a static binary)
# survives a restart besides apt packages (see apt-persist below): the root fs
# is reset.
# PIP_BREAK_SYSTEM_PACKAGES lets `pip install --user` past Debian's PEP 668
# guard; --user never touches the system's own packages.
ENV HOME=/data/home \
    PATH=/data/home/.local/bin:$PATH \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    ARIGAMI_PORT=3099 \
    ARIGAMI_DIR=/data/.arigami \
    ARIGAMI_STATE_FILE=/data/.arigami/state.json \
    ARIGAMI_CHAT_DIR=/data/.arigami/chat \
    ARIGAMI_REPOS_DIR=/data/repos \
    ARIGAMI_DEFAULT_CWD=/data/repos \
    ARIGAMI_SCREEN_ENABLED=1 \
    ARIGAMI_GLOBAL_DESKTOP=1 \
    DISPLAY=:99 \
    ARIGAMI_WA_MCP_DIR=/opt/whatsapp-mcp \
    ARIGAMI_WA_DATA_DIR=/data/.arigami/whatsapp/data

# --- non-root user. Claude Code REFUSES bypassPermissions/--dangerously-skip-
#     permissions when uid=0, and that's arigami's default session mode — so
#     the host (and every claude it spawns) must run as a normal user. The
#     `node` base image already ships a uid-1000 `node` user; reuse it. The
#     entrypoint stays root only long enough to chown the mounted volume, then
#     drops to `node` via gosu. ---

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/register-playwright-mcp.sh /usr/local/bin/arigami-register-playwright-mcp
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/arigami-register-playwright-mcp

# --- The workspace owner is admin in their own container: passwordless sudo
#     for `node`, so `sudo apt-get install` works (the Helm chart allows the
#     privilege escalation sudo needs; docs/DOCKER.md "Admin (sudo)"). The root
#     fs resets on restart, so apt-persist copies every installed .deb to the
#     volume and the entrypoint reinstalls missing ones at the next start. ---
COPY docker/apt-persist.sh /usr/local/lib/arigami/apt-persist
RUN chmod 0755 /usr/local/lib/arigami/apt-persist \
    && printf 'node ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/arigami-node \
    && chmod 0440 /etc/sudoers.d/arigami-node && visudo -cf /etc/sudoers.d/arigami-node \
    && printf '%s\n' \
      'DPkg::Pre-Install-Pkgs { "/usr/local/lib/arigami/apt-persist cache"; };' \
      'DPkg::Post-Invoke { "/usr/local/lib/arigami/apt-persist prune || true"; };' \
      > /etc/apt/apt.conf.d/90arigami-persist
# Run right after the host's first-boot claude install (claude-update.js).
ENV ARIGAMI_CLAUDE_POSTINSTALL=/usr/local/bin/arigami-register-playwright-mcp

VOLUME ["/data"]
EXPOSE 3099
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["bun", "server/index.ts"]
