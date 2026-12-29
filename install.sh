#!/usr/bin/env bash
# Arigami installer — B1 (SPEC-ARIGAMI-DISTRIBUTION).
#
#   curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash
#   bash install.sh [--server|--desktop|--no-desktop] [--unattended] [--dir DIR]
#                   [--user USER] [--profile <name|dir|git-url>] [--no-service]
#                   [--dry-run] [--repo URL] [--branch B] [update]
#
# Idempotent: every step checks before it acts, so re-running is a no-op and
# `install.sh update` is exactly what POST /__api/host/upgrade runs (git pull
# --ff-only → bun install → web build → restart). Debian/Ubuntu, Fedora, macOS
# and WSL are detected; anything else gets the plan printed and stops.
#
# Environment (all optional; `--unattended` persists the secrets to
# $ARIGAMI_DIR/env, mode 0600, which the systemd unit loads):
#   ARIGAMI_DIR          data dir           (default: <user home>/.arigami)
#   ARIGAMI_PORT         host port          (default: 3099)
#   ARIGAMI_PUBLIC_URL   external origin    (e.g. https://arigami.example.com)
#   ARIGAMI_ADMIN_EMAIL  admin user created by pairing
#   ARIGAMI_PROFILE      same as --profile
#   CLAUDE_CODE_OAUTH_TOKEN | ANTHROPIC_API_KEY | COMPOSIO_API_KEY | GH_TOKEN
set -euo pipefail

# ---- defaults ----------------------------------------------------------------
REPO_URL="${ARIGAMI_REPO:-https://github.com/maor700/arigami.git}"
BRANCH="${ARIGAMI_BRANCH:-master}"
MODE=""                 # server | desktop | "" (auto)
DESKTOP=""              # 1 | 0 | ""(auto: 0 on --server, 1 on desktop OSes)
UNATTENDED=0
NO_SERVICE=0
DRY_RUN=0
ACTION="install"        # install | update
INSTALL_DIR="${ARIGAMI_INSTALL_DIR:-}"
TARGET_USER="${ARIGAMI_USER:-}"
PROFILE="${ARIGAMI_PROFILE:-}"

usage() {
  sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --server) MODE=server; [ -z "$DESKTOP" ] && DESKTOP=0 ;;
    --desktop) MODE=desktop; DESKTOP=1 ;;
    --no-desktop) DESKTOP=0 ;;
    --unattended) UNATTENDED=1 ;;
    --no-service) NO_SERVICE=1 ;;
    --dry-run|-n) DRY_RUN=1 ;;
    --dir) INSTALL_DIR="${2:?--dir needs a path}"; shift ;;
    --dir=*) INSTALL_DIR="${1#*=}" ;;
    --user) TARGET_USER="${2:?--user needs a name}"; shift ;;
    --user=*) TARGET_USER="${1#*=}" ;;
    --profile) PROFILE="${2:?--profile needs a source}"; shift ;;
    --profile=*) PROFILE="${1#*=}" ;;
    --repo) REPO_URL="${2:?--repo needs a URL}"; shift ;;
    --branch) BRANCH="${2:?--branch needs a name}"; shift ;;
    update|upgrade) ACTION=update ;;
    -h|--help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage 2 ;;
  esac
  shift
done

# ---- output helpers ----------------------------------------------------------
if [ -t 1 ]; then
  C_G=$'\033[32m'; C_Y=$'\033[33m'; C_R=$'\033[31m'; C_D=$'\033[2m'; C_B=$'\033[1m'; C_0=$'\033[0m'
else
  C_G=""; C_Y=""; C_R=""; C_D=""; C_B=""; C_0=""
fi
step() { printf '\n%s==> %s%s\n' "$C_B" "$*" "$C_0"; }
ok()   { if [ "$DRY_RUN" = 1 ]; then printf '  %s→ would: %s%s\n' "$C_D" "$*" "$C_0"; else printf '  %s✓%s %s\n' "$C_G" "$C_0" "$*"; fi; }
skip() { printf '  %s·%s %s %s(already)%s\n' "$C_D" "$C_0" "$*" "$C_D" "$C_0"; }
warn() { printf '  %s!%s %s\n' "$C_Y" "$C_0" "$*"; }
die()  { printf '%s✗ %s%s\n' "$C_R" "$*" "$C_0" >&2; exit 1; }
plan() { printf '  %s+ %s%s\n' "$C_D" "$*" "$C_0"; }

# run <cmd…> — print in dry-run, execute otherwise.
run() {
  if [ "$DRY_RUN" = 1 ]; then plan "$*"; return 0; fi
  "$@"
}

# ---- privilege + user plumbing ---------------------------------------------------
IS_ROOT=0; [ "$(id -u)" = 0 ] && IS_ROOT=1
have() { command -v "$1" >/dev/null 2>&1; }
SUDO=""
if [ "$IS_ROOT" = 0 ]; then
  if have sudo; then SUDO="sudo"; fi
fi
# as_root <cmd…> — package installs, unit files. Fails loudly without sudo.
as_root() {
  if [ "$DRY_RUN" = 1 ]; then plan "${SUDO:+$SUDO }$*"; return 0; fi
  if [ "$IS_ROOT" = 1 ]; then "$@"
  elif [ -n "$SUDO" ]; then sudo "$@"
  else die "need root or sudo for: $*"; fi
}
can_root() { [ "$IS_ROOT" = 1 ] || { [ -n "$SUDO" ] && sudo -n true 2>/dev/null; }; }
has_tty() { { : </dev/tty; } 2>/dev/null; }

UNIT_DIR="${ARIGAMI_UNIT_DIR:-/etc/systemd/system}"
UNIT_FILE="$UNIT_DIR/arigami.service"
PLIST="$HOME/Library/LaunchAgents/io.arigami.host.plist"
# service_value <User|WorkingDirectory|ARIGAMI_DIR> — from the service that is installed now
service_value() {
  if [ "$(uname -s)" = Darwin ]; then
    if [ "$1" = User ]; then [ ! -f "$PLIST" ] || id -un; return 0; fi
    sed -n "s#.*<key>$1</key><string>\(.*\)</string>.*#\1#p" "$PLIST" 2>/dev/null | head -1 || true
  else
    sed -n -e "s/^$1=//p" -e "s/^Environment=$1=//p" "$UNIT_FILE" 2>/dev/null | head -1 || true
  fi
}
# own_checkout — the Arigami checkout that holds this script, if any (none for `curl | bash`).
own_checkout() {
  local here
  [ -n "${BASH_SOURCE[0]:-}" ] || return 0
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 0
  if [ -f "$here/server/index.ts" ] && [ -e "$here/.git" ]; then echo "$here"; fi
}
owner_of() { stat -c %U "$1" 2>/dev/null || true; }

# An install that is already here keeps its folder, its user and its data. With the defaults, a second run could start an empty copy.
SERVICE_USER="$(service_value User)"; SERVICE_DIR="$(service_value WorkingDirectory)"
if [ ! -d "$SERVICE_DIR" ] && { [ "$IS_ROOT" = 1 ] || [ "$SERVICE_USER" = "$(id -un)" ]; }; then SERVICE_DIR=""; fi
FROM_HERE=0
if [ -z "$INSTALL_DIR" ]; then
  here="$(own_checkout)"
  if [ "$IS_ROOT" = 1 ]; then INSTALL_DIR=/opt/arigami; else INSTALL_DIR="$HOME/.local/share/arigami"; fi
  if [ "$ACTION" = update ] && [ -n "$here" ]; then INSTALL_DIR="$here"
  elif [ -n "$SERVICE_DIR" ] && { [ "$ACTION" = update ] || [ "$NO_SERVICE" = 0 ]; }; then INSTALL_DIR="$SERVICE_DIR"
  elif [ -n "$here" ] && [ ! -e "$INSTALL_DIR/.git" ]; then INSTALL_DIR="$here"; FROM_HERE=1; fi
fi
ADOPT=0
if [ -n "$SERVICE_USER" ] && { [ "$INSTALL_DIR" = "$SERVICE_DIR" ] || { [ "$ACTION" = install ] && [ "$NO_SERVICE" = 0 ]; }; }; then ADOPT=1; fi

default_user() {
  local owner home
  if [ "$IS_ROOT" = 0 ] || [ "$(uname -s)" = Darwin ]; then id -un; return; fi
  owner="$(owner_of "$INSTALL_DIR/.git")"
  case "$owner" in
    ""|root|UNKNOWN) ;;
    *) home="$(getent passwd "$owner" | cut -d: -f6 || true)"
       if [ -d "$home/.arigami" ] || [ ! -d "$HOME/.arigami" ]; then echo "$owner"; return; fi ;;
  esac
  # An install that already keeps its data under root stays there, because a new user would start empty.
  if [ "${MODE:-}" != server ] && [ -d "$HOME/.arigami" ]; then echo root; else echo arigami; fi
}
if [ "$ADOPT" = 1 ]; then
  if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "$SERVICE_USER" ]; then
    die "Arigami already runs on this computer as the user $SERVICE_USER. As $TARGET_USER it would start without your data, so nothing was changed. To move it: docs/INSTALL.md, \"Root\"."
  fi
  TARGET_USER="$SERVICE_USER"
fi
[ -n "$TARGET_USER" ] || TARGET_USER="$(default_user)"
SAME_USER=0; [ "$TARGET_USER" = "$(id -un)" ] && SAME_USER=1

user_home() {
  if [ "$SAME_USER" = 1 ]; then echo "$HOME"; return; fi
  if [ "$(uname -s)" = Darwin ]; then dscl . -read "/Users/$1" NFSHomeDirectory 2>/dev/null | awk '{print $2}'
  else getent passwd "$1" 2>/dev/null | cut -d: -f6 || true; fi
}
# as_user <cmd…> — run as the target user (with their HOME + a PATH that sees bun/claude).
as_user() {
  local h; h="$(user_home "$TARGET_USER")"
  [ -z "$h" ] && h="/home/$TARGET_USER"
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$SAME_USER" = 1 ]; then plan "$*"; else plan "sudo -u $TARGET_USER $*"; fi
    return 0
  fi
  if [ "$SAME_USER" = 1 ]; then
    HOME="$h" PATH="$h/.bun/bin:$h/.local/bin:$PATH" "$@"
  elif [ "$IS_ROOT" = 1 ]; then
    # The first word after -- becomes $0 of the child shell. The caller's folder (/root) may be closed to this user.
    # shellcheck disable=SC2016  # the $1/$2… are for the child shell on purpose
    su -s /bin/bash "$TARGET_USER" -c 'cd . 2>/dev/null || cd "$1" || cd /; export HOME="$1" PATH="$1/.bun/bin:$1/.local/bin:$PATH" ARIGAMI_DIR="$2" ARIGAMI_PORT="$3"; exec "${@:4}"' -- arigami "$h" "$ARIGAMI_DIR" "$PORT" "$@"
  else
    sudo -u "$TARGET_USER" -H env "PATH=$h/.bun/bin:$h/.local/bin:$PATH" "ARIGAMI_DIR=$ARIGAMI_DIR" "ARIGAMI_PORT=$PORT" "$@"
  fi
}

# look <cmd…> — a read-only command as the target user, whose home folder can be closed to the caller. Runs in --dry-run too, and never asks for a password.
look() {
  local DRY_RUN=0
  if [ "$SAME_USER" = 1 ] || [ "$IS_ROOT" = 1 ]; then as_user "$@"; else sudo -n -u "$TARGET_USER" -H "$@"; fi 2>/dev/null
}
has_checkout() { [ -e "$INSTALL_DIR/.git" ] || look test -e "$INSTALL_DIR/.git"; }

# user_has <bin> — is <bin> on the TARGET user's PATH? Real check, even in --dry-run.
user_has() {
  local h; h="$(user_home "$TARGET_USER")"; [ -z "$h" ] && h="/home/$TARGET_USER"
  [ -x "$h/.bun/bin/$1" ] || [ -x "$h/.local/bin/$1" ] || command -v "$1" >/dev/null 2>&1
}
user_ver() { # user_ver <bin> [args] — first line of the version output (read-only, runs even in --dry-run)
  local h; h="$(user_home "$TARGET_USER")"; [ -z "$h" ] && h="/home/$TARGET_USER"
  HOME="$h" PATH="$h/.bun/bin:$h/.local/bin:$PATH" "$@" 2>/dev/null | head -1 || true
}

# ---- OS detection --------------------------------------------------------------
OS="unknown"; PKG="none"; ARCH="$(uname -m)"; WSL=0
case "$(uname -s)" in
  Darwin) OS=macos; PKG=download ;;
  Linux)
    grep -qi microsoft /proc/version 2>/dev/null && WSL=1
    if [ -r /etc/os-release ]; then
      # shellcheck disable=SC1091
      . /etc/os-release
      case "${ID:-} ${ID_LIKE:-}" in
        *debian*|*ubuntu*) OS=debian; PKG=apt ;;
        *fedora*|*rhel*|*centos*) OS=fedora; PKG=dnf ;;
      esac
    fi
    ;;
esac
HAVE_SYSTEMD=0; [ -d /run/systemd/system ] && have systemctl && HAVE_SYSTEMD=1
# Auto desktop: on a workstation OS default to the Xvfb stack; `--server` opts out.
if [ -z "$DESKTOP" ]; then
  if [ "$OS" = macos ] || [ "$WSL" = 1 ]; then DESKTOP=0; else DESKTOP=1; fi
fi
[ "$OS" = macos ] && [ "$DESKTOP" = 1 ] && { warn "the Xvfb desktop stack is Linux-only — skipping on macOS"; DESKTOP=0; }

# ---- paths ------------------------------------------------------------------------
TARGET_HOME="$(user_home "$TARGET_USER")"; [ -z "$TARGET_HOME" ] && TARGET_HOME="/home/$TARGET_USER"
if [ -z "${ARIGAMI_DIR:-}" ] && [ "$ADOPT" = 1 ]; then ARIGAMI_DIR="$(service_value ARIGAMI_DIR)"; fi
ARIGAMI_DIR="${ARIGAMI_DIR:-$TARGET_HOME/.arigami}"
[ "$ARIGAMI_DIR" = "$TARGET_HOME/.arigami" ] || export ARIGAMI_DIR
ENV_FILE="$ARIGAMI_DIR/env"
# The same order as bin/host and the server: ARIGAMI_PORT, $ARIGAMI_DIR/env, the unit, config.json, 3099 (4099 for another data folder).
resolve_port() {
  local p="${ARIGAMI_PORT:-}"
  [ -n "$p" ] || p="$(look cat "$ENV_FILE" | sed -n 's/^ARIGAMI_PORT=["'"'"']\{0,1\}\([0-9][0-9]*\).*/\1/p' | tail -1 || true)"
  if [ -z "$p" ] && [ "$ADOPT" = 1 ]; then p="$(service_value ARIGAMI_PORT)"; fi
  [ -n "$p" ] || p="$(look cat "$ARIGAMI_DIR/config.json" | sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -1 || true)"
  if [ -z "$p" ]; then if [ "$ARIGAMI_DIR" = "$TARGET_HOME/.arigami" ]; then p=3099; else p=4099; fi; fi
  PORT="$p"; URL="http://127.0.0.1:$PORT"
}
resolve_port

q() { printf '%q' "$1"; } # a path that the person can paste, also with a space in it

step "Arigami ${ACTION} — plan"
printf '  os: %s%s (%s)%s   packages: %s   systemd: %s\n' "$OS" "$([ "$WSL" = 1 ] && echo '/WSL')" "$ARCH" "" "$PKG" "$([ "$HAVE_SYSTEMD" = 1 ] && echo yes || echo no)"
printf '  install dir: %s   data dir: %s   user: %s   port: %s\n' "$INSTALL_DIR" "$ARIGAMI_DIR" "$TARGET_USER" "$PORT"
printf '  desktop: %s   service: %s   unattended: %s   profile: %s%s\n' "$([ "$DESKTOP" = 1 ] && echo yes || echo no)" "$([ "$NO_SERVICE" = 1 ] && echo no || echo yes)" "$([ "$UNATTENDED" = 1 ] && echo yes || echo no)" "${PROFILE:-none}" "$([ "$DRY_RUN" = 1 ] && printf '   %sDRY RUN — nothing will change%s' "$C_Y" "$C_0")"
[ "$OS" = unknown ] && { warn "unsupported OS — install bun, node 22, git, gh, ripgrep, python3, ffmpeg and claude by hand, then re-run with --dry-run to see the rest"; [ "$DRY_RUN" = 1 ] || exit 1; }

# =================================================================================
# update — the B4-lite upgrade path, from the shell
# =================================================================================
do_update() {
  step "update $INSTALL_DIR"
  if [ "$DRY_RUN" = 0 ] && [ -n "$(as_user git -C "$INSTALL_DIR" status --porcelain | grep -v '^??' || true)" ]; then
    die "repo has uncommitted changes — commit or stash them before upgrading"
  fi
  as_user git -C "$INSTALL_DIR" fetch --quiet --prune
  as_user git -C "$INSTALL_DIR" pull --ff-only --quiet
  install_node
  build_repo
  install_whatsapp
  step "restart"
  if [ "$NO_SERVICE" = 1 ]; then warn "--no-service: not restarting"; return 0; fi
  if [ "$HAVE_SYSTEMD" = 1 ] && systemctl cat arigami >/dev/null 2>&1; then
    as_root systemctl restart arigami
  else
    as_user "$INSTALL_DIR/bin/host" restart || warn "host restart failed — see bin/host logs"
  fi
  wait_healthy || { show_last_log; die "the host did not come back on $URL"; }
  ok "host back on $URL"
}

# =================================================================================
# packages
# =================================================================================
pkg_install() { # pkg_install <apt-names…> — installs the ones missing (dpkg/rpm aware)
  local missing=() p
  for p in "$@"; do
    case "$PKG" in
      apt) dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p") ;;
      dnf) rpm -q "$p" >/dev/null 2>&1 || missing+=("$p") ;;
    esac
  done
  [ ${#missing[@]} -eq 0 ] && { skip "$*"; return 0; }
  case "$PKG" in
    apt) apt_update
         as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${missing[@]}" ;;
    dnf) as_root dnf install -y -q "${missing[@]}" ;;
  esac || { warn "could not install: ${missing[*]}"; return 1; }
  ok "installed: ${missing[*]}"
}
apt_update() {
  [ "${APT_UPDATED:-0}" = 1 ] && return 0
  as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  APT_UPDATED=1
}

missing_bins() { # missing_bins <bin…> — prints the ones that are not on PATH
  local b out=""
  for b in "$@"; do have "$b" || out="$out $b"; done
  printf '%s' "${out# }"
}
DESKTOP_BINS=(Xvfb x11vnc openbox xdpyinfo)
wants_root() { # is there anything in this run that only root can do?
  [ "$SAME_USER" = 0 ] && return 0
  if [ "$ACTION" = update ]; then [ "$NO_SERVICE" = 0 ] && [ "$HAVE_SYSTEMD" = 1 ] && [ -f "$UNIT_FILE" ]; return; fi
  [ "$NO_SERVICE" = 0 ] && [ "$HAVE_SYSTEMD" = 1 ] && return 0
  [ -n "$(missing_bins curl git unzip rg python3 ffmpeg gh)" ] && return 0
  [ "$(node_major)" -ge 22 ] 2>/dev/null || return 0
  [ "$DESKTOP" = 1 ] && [ -n "$(missing_bins "${DESKTOP_BINS[@]}")" ]
}

# Without root/sudo we cannot install packages: report what is missing and go on
# (the --no-service / tests path on a box that already has the toolchain).
NO_PKG=0
get_root() {
  if [ "$PKG" != download ] && [ "$DRY_RUN" = 0 ] && [ "$UNATTENDED" = 0 ] && [ -n "$SUDO" ] && ! can_root && has_tty && wants_root; then
    step "administrator access"
    printf '  Packages and the background service need sudo. Type your password once.\n'
    if sudo -v; then
      # The build can take longer than the time for which sudo remembers the password.
      ( while sleep 50 && kill -0 $$ 2>/dev/null; do sudo -n -v 2>/dev/null || exit 0; done ) >/dev/null 2>&1 </dev/null &
      SUDO_KEEPALIVE=$!
      trap 'kill "$SUDO_KEEPALIVE" 2>/dev/null || true' EXIT
    fi
  fi
  can_root || NO_PKG=1
  if [ "$NO_PKG" = 0 ] || [ "$PKG" = download ] || [ "$DRY_RUN" = 1 ]; then return 0; fi
  local need cmd
  need="$(missing_bins curl git)"
  user_has bun || need="$need $(missing_bins unzip)"
  need="${need# }"; need="${need% }"
  [ "$(node_major)" -ge 22 ] 2>/dev/null || need="${need:+$need }node>=22"
  [ -z "$need" ] && return 0
  cmd="curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | bash"
  if [ -n "$SUDO" ]; then die "missing: $need. Installing them needs sudo, and this run could not get the password. In a terminal, run:  sudo -v && $cmd"; fi
  die "missing: $need, and this computer has no sudo. As root, run:  $cmd"
}
require_bins() { # require_bins <bin…> — warn about the missing ones
  local b missing=()
  for b in "$@"; do have "$b" || missing+=("$b"); done
  if [ ${#missing[@]} -gt 0 ]; then warn "no root/sudo — not installing packages; missing: ${missing[*]}"; else skip "toolchain present (no root/sudo, packages untouched)"; fi
}

# macOS: ready programs from their own projects. Homebrew builds from source on Intel, and it also upgrades other packages of the person.
MAC_TOOLS="$TARGET_HOME/.local/lib/arigami-tools"
mac_tool() { # mac_tool <name> <url> <sha256> — unpacks into $MAC_TOOLS/<name>
  # shellcheck disable=SC2016
  as_user bash -c 'set -e; t="$(mktemp -d)"; trap "rm -rf \"$t\"" EXIT
    curl -fsSL --retry 3 -o "$t/archive" "$1"
    echo "$2  $t/archive" | shasum -a 256 -c - >/dev/null
    mkdir "$t/x"
    case "$1" in *.zip) unzip -q "$t/archive" -d "$t/x" ;; *) tar -xzf "$t/archive" -C "$t/x" ;; esac
    mkdir -p "$(dirname "$3")" "$HOME/.local/bin"; rm -rf "$3"; mv "$t/x"/* "$3"' -- "$2" "$3" "$MAC_TOOLS/$1"
}
latest_tag() { curl -fsSI -o /dev/null -w '%{redirect_url}' "https://github.com/$1/releases/latest" | sed 's#.*/tag/##'; }
mac_rg() {
  local tag url sum arch="$ARCH"; [ "$arch" = arm64 ] && arch=aarch64
  tag="$(latest_tag BurntSushi/ripgrep)" || return 1
  url="https://github.com/BurntSushi/ripgrep/releases/download/$tag/ripgrep-$tag-$arch-apple-darwin.tar.gz"
  sum="$(curl -fsSL "$url.sha256" | awk '{print $1; exit}')" || return 1
  mac_tool rg "$url" "$sum" && as_user ln -sf "$MAC_TOOLS/rg/rg" "$TARGET_HOME/.local/bin/rg"
}
mac_gh() {
  local tag base file sum arch="$ARCH"; [ "$arch" = x86_64 ] && arch=amd64
  tag="$(latest_tag cli/cli)" || return 1
  base="https://github.com/cli/cli/releases/download/$tag"; file="gh_${tag#v}_macOS_$arch.zip"
  sum="$(curl -fsSL "$base/gh_${tag#v}_checksums.txt" | awk -v f="$file" '$2 == f {print $1}')" || return 1
  mac_tool gh "$base/$file" "$sum" && as_user ln -sf "$MAC_TOOLS/gh/bin/gh" "$TARGET_HOME/.local/bin/gh"
}
# Only Arigami uses this node (bin/host finds it), so a node that other projects use stays the default.
mac_node() {
  local base=https://nodejs.org/dist/latest-v22.x arch="$ARCH" line; [ "$arch" = x86_64 ] && arch=x64
  line="$(curl -fsSL "$base/SHASUMS256.txt" | grep -- "-darwin-$arch.tar.gz$")" || return 1
  mac_tool node "$base/${line##* }" "${line%% *}" || return 1
  PATH="$MAC_TOOLS/node/bin:$PATH"; export PATH
}

mac_get() { if [ "$DRY_RUN" = 1 ]; then plan "download $1 → $MAC_TOOLS/$1"; elif "mac_$1"; then ok "$1"; else return 1; fi; }

install_base() {
  step "base packages"
  if [ "$NO_PKG" = 1 ] && [ "$PKG" != download ]; then require_bins curl git rg python3 ffmpeg gh; return 0; fi
  case "$PKG" in
    apt) pkg_install ca-certificates curl git unzip ripgrep python3 ffmpeg
         # gh: Ubuntu ≥22.04 / Debian ≥12 ship it; older releases need GitHub's apt repo.
         if have gh; then skip gh; elif apt_update && apt-cache show gh >/dev/null 2>&1; then pkg_install gh; else warn "gh not in apt — install it from https://cli.github.com later (only needed for GitHub auth inside sessions)"; fi ;;
    dnf) pkg_install ca-certificates curl git unzip ripgrep python3 gh
         if have ffmpeg; then skip ffmpeg; else pkg_install ffmpeg-free; fi ;;
    download)
      # /usr/bin/git and /usr/bin/python3 only open a dialog until the command line tools are there.
      if xcode-select -p >/dev/null 2>&1; then skip "git, python3 (Apple command line tools)"
      elif [ "$DRY_RUN" = 0 ]; then die "Arigami needs the command line tools of Apple. Run:  xcode-select --install   When that ends, run this installer again."; fi
      if user_has rg; then skip rg; else mac_get rg || warn "ripgrep did not download. Arigami works without it."; fi
      if user_has gh; then skip gh; else mac_get gh || warn "gh did not download. Install it from https://cli.github.com later (only needed for GitHub in sessions)"; fi ;;
  esac
}

node_major() { node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1; }
install_node() {
  step "node 22 (claude CLI + whatsapp-mcp need it)"
  if [ "$OS" = macos ] && ! [ "$(node_major)" -ge 22 ] 2>/dev/null; then
    for d in /usr/local/opt/node@22/bin /opt/homebrew/opt/node@22/bin "$MAC_TOOLS/node/bin"; do [ -x "$d/node" ] && PATH="$d:$PATH"; done
    export PATH
  fi
  if have node && [ "$(node_major)" -ge 22 ] 2>/dev/null; then skip "node $(node -v)"; return 0; fi
  if [ "$NO_PKG" = 1 ] && [ "$PKG" != download ]; then warn "no root/sudo — install node ≥22 yourself (https://nodejs.org)"; return 0; fi
  case "$PKG" in
    apt)
      if [ "$DRY_RUN" = 1 ]; then plan "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -"; plan "apt-get install -y nodejs"; return 0; fi
      curl -fsSL https://deb.nodesource.com/setup_22.x | as_root bash -
      as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs ;;
    dnf) pkg_install nodejs22 || pkg_install nodejs ;;
    download) mac_get node || die "node did not download from https://nodejs.org. Run this installer again to retry."; return 0 ;;
  esac
  ok "node $(node -v 2>/dev/null || echo '(dry-run)')"
}

# An older installer could leave these folders with root as the owner, and then each later step fails in them.
heal_local() {
  local d
  [ "$DRY_RUN" = 0 ] && [ "$NO_PKG" = 0 ] || return 0
  for d in "$TARGET_HOME/.local" "$TARGET_HOME/.local/share"; do
    if [ -d "$d" ] && ! as_user test -w "$d"; then as_root chown "$TARGET_USER:" "$d"; fi
  done
}

install_bun() {
  step "bun"
  if user_has bun; then skip "bun $(user_ver bun --version)"; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then plan "curl -fsSL https://bun.sh/install | bash   (as $TARGET_USER)"; return 0; fi
  as_user bash -c 'set -o pipefail; curl -fsSL https://bun.sh/install | bash' >/dev/null || die "the bun installer failed: https://bun.sh/docs/installation"
  user_has bun || die "bun is not in ~/.bun/bin after its installer ran: https://bun.sh/docs/installation"
  ok "bun $(as_user bun --version)"
}

install_claude() {
  step "claude CLI (native installer, self-updating)"
  if user_has claude; then skip "claude $(user_ver claude --version)"; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then plan "curl -fsSL https://claude.ai/install.sh | bash   (as $TARGET_USER)"; return 0; fi
  as_user bash -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash' >/dev/null || warn "claude installer failed — install it later: https://docs.claude.com/en/docs/claude-code/setup"
  user_has claude && ok "claude $(user_ver claude --version)"
  return 0
}

# A desktop is useful but the cockpit works without one, so a failure here never stops the install.
install_desktop() {
  [ "$DESKTOP" = 1 ] || return 0
  step "desktop stack (Xvfb :99 + VNC + Chrome)"
  if [ "$NO_PKG" = 1 ]; then require_bins "${DESKTOP_BINS[@]}"; return 0; fi
  if ! desktop_packages; then
    DESKTOP=failed
    warn "the desktop did not install. Arigami works without it, but sessions get no screen of their own. Run the installer again to retry."
  fi
}
desktop_packages() {
  case "$PKG" in
    apt)
      pkg_install xvfb x11vnc openbox x11-utils fonts-noto || return 1
      pkg_install tint2 || warn "no tint2 package: the desktop has no panel"
      if have google-chrome-stable || have google-chrome; then skip "google-chrome"
      elif [ "$ARCH" = x86_64 ]; then
        if [ "$DRY_RUN" = 1 ]; then plan "curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && apt-get install -y /tmp/chrome.deb"
        else
          local tmp rc=0; tmp="$(mktemp -d)"
          { curl -fsSLo "$tmp/chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb &&
            as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$tmp/chrome.deb"; } || rc=1
          rm -rf "$tmp"
          [ "$rc" = 0 ] || return 1
          ok "google-chrome-stable"
        fi
      else
        # Google ships no arm64 deb; Chromium is the documented fallback (§7.4, CHROME_BIN).
        pkg_install chromium || pkg_install chromium-browser || return 1
        warn "arm64: installed chromium instead of Chrome — set CHROME_BIN=chromium in $ENV_FILE if the host does not find it"
      fi ;;
    dnf)
      pkg_install xorg-x11-server-Xvfb x11vnc openbox google-noto-sans-fonts || return 1
      # Older releases ship xdpyinfo inside xorg-x11-utils.
      have xdpyinfo || pkg_install xdpyinfo || pkg_install xorg-x11-utils || return 1
      if [ -n "$(dnf -q repoquery tint2 2>/dev/null || true)" ]; then pkg_install tint2 || true; else warn "no tint2 package here: the desktop has no panel"; fi
      if have google-chrome-stable; then skip "google-chrome"
      elif [ "$ARCH" = x86_64 ]; then
        if [ "$DRY_RUN" = 1 ]; then plan "dnf install -y https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm"
        else as_root dnf install -y -q https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm || return 1; ok "google-chrome-stable"; fi
      else pkg_install chromium || return 1; fi ;;
  esac
}

# =================================================================================
# repo
# =================================================================================
clone_or_pull() {
  step "source → $INSTALL_DIR"
  if [ "$FROM_HERE" = 1 ]; then ok "using this checkout: $INSTALL_DIR"; fi
  if has_checkout; then
    if [ "$IS_ROOT" = 1 ] && [ "$SAME_USER" = 0 ] && [ "$(owner_of "$INSTALL_DIR/.git")" = root ]; then
      as_root chown -Rh "$TARGET_USER:" "$INSTALL_DIR"; ok "$INSTALL_DIR now belongs to $TARGET_USER"
    fi
    if [ "$DRY_RUN" = 0 ] && ! as_user test -w "$INSTALL_DIR"; then die "the user $TARGET_USER cannot write in $INSTALL_DIR. Use another folder: --dir <folder>"; fi
    [ "$FROM_HERE" = 0 ] || return 0
    local b; b="$(look git -C "$INSTALL_DIR" rev-parse --abbrev-ref HEAD || true)"
    if [ "$b" != "$BRANCH" ]; then warn "checkout is on ${b:-an unknown branch} (not $BRANCH) — leaving it alone"
    elif as_user git -C "$INSTALL_DIR" pull --ff-only --quiet; then ok "pulled $BRANCH"
    else warn "could not get the new version, so the version that is here stays"; fi
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then plan "mkdir -p $INSTALL_DIR   (as $TARGET_USER)"
  # Root makes the folder only where the user cannot, or ~/.local would belong to root.
  elif ! as_user mkdir -p "$INSTALL_DIR" 2>/dev/null || ! as_user test -w "$INSTALL_DIR"; then
    as_root mkdir -p "$INSTALL_DIR"; as_root chown "$TARGET_USER:" "$INSTALL_DIR"
  fi
  as_user git clone --quiet --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  ok "cloned $REPO_URL ($BRANCH)"
}

install_whatsapp() {
  step "WhatsApp bridge (pairing data preserved)"
  as_user bash "$INSTALL_DIR/scripts/install-whatsapp.sh"
}

build_repo() {
  step "dependencies + web build"
  local log
  if [ "$DRY_RUN" = 1 ]; then
    as_user bun install --frozen-lockfile; as_user bash -c "cd web && bun install --frozen-lockfile && bun run build"; return 0
  fi
  log="$(mktemp "${TMPDIR:-/tmp}/arigami-install-build.XXXXXX")"
  as_user bash -c "cd '$INSTALL_DIR' && bun install --frozen-lockfile" >"$log" 2>&1 || { tail -20 "$log"; die "bun install failed (full log: $log)"; }
  ok "bun install"
  as_user bash -c "cd '$INSTALL_DIR/web' && bun install --frozen-lockfile && bun run build" >>"$log" 2>&1 || { tail -20 "$log"; die "web build failed (full log: $log)"; }
  rm -f "$log"
  ok "web/dist"
}

# =================================================================================
# data dir, env, user
# =================================================================================
ensure_user() {
  [ "$SAME_USER" = 1 ] && return 0
  step "service user $TARGET_USER"
  if id "$TARGET_USER" >/dev/null 2>&1; then skip "$TARGET_USER"; return 0; fi
  [ "$OS" = macos ] && die "create the user '$TARGET_USER' first (System Settings → Users) or run without --user"
  if have useradd; then as_root useradd --create-home --shell /bin/bash "$TARGET_USER"
  else as_root adduser --disabled-password --gecos '' "$TARGET_USER"; fi
  ok "created $TARGET_USER"
}

write_env() {
  step "data dir $ARIGAMI_DIR"
  as_user mkdir -p "$ARIGAMI_DIR/run" "$ARIGAMI_DIR/logs"
  # Merge KEY=VALUE for the vars that are set; never print their values.
  local keys=(ARIGAMI_PORT) k v written=()
  if [ "$UNATTENDED" = 1 ]; then keys+=(ARIGAMI_PUBLIC_URL ARIGAMI_ADMIN_EMAIL CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY COMPOSIO_API_KEY GH_TOKEN)
  elif [ -z "${ARIGAMI_PORT:-}" ]; then ok "$ARIGAMI_DIR"; return 0; fi
  if [ "$DRY_RUN" = 1 ]; then
    for k in "${keys[@]}"; do [ -n "${!k:-}" ] && written+=("$k"); done
    plan "write $ENV_FILE (0600) with: ${written[*]:-nothing set}"; return 0
  fi
  local tmp; tmp="$(mktemp)"
  if as_user test -e "$ENV_FILE"; then as_user cat "$ENV_FILE" >"$tmp" || die "cannot read $ENV_FILE"; fi
  local before; before="$(cat "$tmp")"
  # B3: tells the host to pre-complete the first-run wizard (skippable steps).
  if [ "$UNATTENDED" = 1 ]; then export ARIGAMI_UNATTENDED=1; keys+=(ARIGAMI_UNATTENDED); fi
  for k in "${keys[@]}"; do
    v="${!k:-}"; [ -n "$v" ] || continue
    grep -v "^$k=" "$tmp" >"$tmp.n" || true; mv "$tmp.n" "$tmp"
    printf '%s=%s\n' "$k" "$v" >>"$tmp"
    written+=("$k")
  done
  if [ ${#written[@]} -gt 0 ] && [ "$(cat "$tmp")" = "$before" ]; then skip "$ENV_FILE"
  elif [ ${#written[@]} -gt 0 ]; then
    # The other user cannot read this user's temporary file, so it goes through stdin.
    # shellcheck disable=SC2016,SC2024
    as_user bash -c 'umask 077; cat >"$1"; chmod 600 "$1"' -- "$ENV_FILE" <"$tmp"; ok "$ENV_FILE ← ${written[*]}"
  else skip "env (no ARIGAMI_*/token vars set)"; fi
  rm -f "$tmp" "$tmp.n"
}

# =================================================================================
# service
# =================================================================================
# A person can close the unit (0600) because it holds a token.
installed_unit() { if [ -e "$UNIT_DIR/$1" ]; then as_root cat "$UNIT_DIR/$1"; fi; }
# put_unit <rendered file> <unit> — an unchanged unit keeps its date, which host_is_old reads
put_unit() {
  [ "$(cat "$1")" = "$(installed_unit "$2")" ] || as_root install -m "$(stat -c %a "$UNIT_DIR/$2" 2>/dev/null || echo 0644)" "$1" "$UNIT_DIR/$2"
  rm -f "$1"
}
# keep_unit_env <rendered file> — adds the Environment lines that the person wrote in the installed unit
keep_unit_env() {
  local line
  while IFS= read -r line; do
    grep -q "^${line%%=*}=$(printf '%s' "${line#*=}" | cut -d= -f1)=" "$1" || printf '%s\n' "$line"
  done < <(installed_unit arigami.service | grep '^Environment=[A-Za-z_"]' || true) >"$1.env"
  sed "/^EnvironmentFile=/{
r $1.env
}" "$1" >"$1.new"
  cat "$1.new" >"$1"; rm -f "$1.new" "$1.env"
}
# host_is_old — did the code, the settings or the unit change after the running host started?
host_is_old() {
  local started t
  started="$(as_user cat "$ARIGAMI_DIR/run/host.json" 2>/dev/null | sed -n 's/.*"startedAt": *\([0-9]*\)[0-9]\{3\}.*/\1/p' || true)"
  [ -n "$started" ] || return 1
  for t in "$(as_user git -C "$INSTALL_DIR" log -g -1 --format=%gd --date=unix 2>/dev/null | tr -dc '0-9' || true)" \
           "$(as_user stat -c %Y "$ENV_FILE" 2>/dev/null || true)" "$(stat -c %Y "$UNIT_FILE" 2>/dev/null || true)"; do
    if [ "${t:-0}" -gt "$started" ]; then return 0; fi
  done
  return 1
}
install_service() {
  step "service"
  if [ "$NO_SERVICE" = 1 ]; then
    warn "--no-service: not installing a supervisor"
    return 0
  fi
  if [ "$OS" = macos ]; then as_user "$INSTALL_DIR/bin/host" install; STARTED=1; return 0; fi
  if [ "$HAVE_SYSTEMD" = 0 ]; then
    warn "no systemd here (WSL1 or a container): Arigami starts now, but not by itself after a reboot (docs/DEPLOY.md has other supervisors)"
    if host_is_old; then as_user "$INSTALL_DIR/bin/host" restart || true; else as_user "$INSTALL_DIR/bin/host" start || true; fi
    STARTED=1; return 0
  fi
  can_root || [ "$DRY_RUN" = 1 ] || { warn "no root/sudo — install the service later:  $(q "$INSTALL_DIR")/bin/host install"; return 0; }
  if [ "$DRY_RUN" = 1 ]; then
    plan "bin/host render-unit → /etc/systemd/system/arigami.service (User=$TARGET_USER, ARIGAMI_DIR=$ARIGAMI_DIR)"
    plan "systemctl daemon-reload && systemctl enable --now arigami"
    plan "bin/host render-unit arigami-healthcheck.{service,timer} → /etc/systemd/system; systemctl enable --now arigami-healthcheck.timer"; return 0
  fi
  # Render from deploy/systemd with the TARGET user's paths (bin/host render-unit
  # substitutes __USER__/__HOME__/__BUN_DIR__ from its own environment).
  local tmp; tmp="$(mktemp)"
  as_user "$INSTALL_DIR/bin/host" render-unit >"$tmp"
  # Non-default data dir: the unit hardcodes $HOME/.arigami, override it.
  if [ "$ARIGAMI_DIR" != "$TARGET_HOME/.arigami" ]; then
    sed -i.bak -e "s#^Environment=ARIGAMI_DIR=.*#Environment=ARIGAMI_DIR=$ARIGAMI_DIR#" -e "s#^EnvironmentFile=.*#EnvironmentFile=-$ENV_FILE#" "$tmp"; rm -f "$tmp.bak"
  fi
  keep_unit_env "$tmp"
  put_unit "$tmp" arigami.service
  local old=0
  if systemctl is-active --quiet arigami && host_is_old; then old=1; fi
  as_root systemctl daemon-reload
  as_root systemctl enable --now arigami
  STARTED=1
  # `enable --now` leaves a service that already runs on its old code and port.
  if [ "$old" = 1 ]; then as_root systemctl restart arigami; ok "restarted with the new version and settings"; fi
  ok "systemd unit arigami.service enabled + started"
  # The health watchdog (deploy/systemd/arigami-healthcheck): systemd restarts the
  # host on a crash only; this also restarts it when it is up but not answering.
  local u
  for u in arigami-healthcheck.service arigami-healthcheck.timer; do
    tmp="$(mktemp)"
    as_user "$INSTALL_DIR/bin/host" render-unit "$u" >"$tmp"
    [ "$ARIGAMI_DIR" != "$TARGET_HOME/.arigami" ] && { sed -i.bak -e "s#^EnvironmentFile=.*#EnvironmentFile=-$ENV_FILE#" "$tmp"; rm -f "$tmp.bak"; }
    put_unit "$tmp" "$u"
  done
  as_root systemctl daemon-reload
  as_root systemctl enable --now arigami-healthcheck.timer && ok "health watchdog enabled (restarts the host if it stops answering for ~3 min)"
}

wait_healthy() {
  [ "$DRY_RUN" = 1 ] && return 0
  local i=0
  while [ $i -lt 120 ]; do
    curl -fsS -m 2 "$URL/__api/config" >/dev/null 2>&1 && return 0
    sleep 0.5; i=$((i + 1))
  done
  return 1
}

# The last lines of the host's own log: the reason is there, and a new person does not know where to look.
show_last_log() {
  local lines=""
  if [ "$HAVE_SYSTEMD" = 1 ] && [ -f "$UNIT_FILE" ]; then lines="$(as_root journalctl -u arigami -n 40 --no-pager -o cat 2>/dev/null || true)"
  else lines="$(as_user tail -n 40 "$ARIGAMI_DIR/logs/host.err.log" 2>/dev/null || true)"; fi
  printf '%s\n' "$lines" | grep -v -e '^$' -e 'arigami.service' -e 'systemd' | tail -3 | sed 's/^/    /' >&2 || true
}

port_listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
check_port() {
  if [ "$DRY_RUN" = 1 ] || [ "$NO_SERVICE" = 1 ] || ! port_listening "$PORT"; then return 0; fi
  # A service that already has this port can be slow to answer.
  if [ -z "${ARIGAMI_PORT:-}" ] && [ "$ADOPT" = 1 ] && [ "$HAVE_SYSTEMD" = 1 ] && systemctl is-active --quiet arigami; then return 0; fi
  if have curl && curl -fsS -m 3 "$URL/__api/config" 2>/dev/null | grep -q '"authMode"'; then return 0; fi
  local free=$((PORT + 1))
  while port_listening "$free"; do free=$((free + 1)); done
  die "port $PORT is in use by another program. Run the installer again with a free port:  curl -fsSL https://raw.githubusercontent.com/maor700/arigami/master/install.sh | ARIGAMI_PORT=$free bash"
}

apply_profile() {
  [ -n "$PROFILE" ] || return 0
  step "profile bundle $PROFILE"
  # bin/host decides: host up → staged as $ARIGAMI_DIR/pending-profile for the
  # wizard; host down (--no-service) → applied in-process right now.
  if as_user "$INSTALL_DIR/bin/host" profile apply "$PROFILE"; then PROFILE_OK=1; else warn "the profile was not applied"; fi
}

finish() {
  local pre="" host
  [ "$ARIGAMI_DIR" = "$TARGET_HOME/.arigami" ] || pre="ARIGAMI_DIR=$(q "$ARIGAMI_DIR") "
  if [ "$SAME_USER" = 0 ] && [ "$IS_ROOT" = 0 ]; then pre="sudo $pre"; fi # bin/host changes to the user of the service by itself
  host="$pre$(q "$INSTALL_DIR")/bin/host"
  step "done"
  if [ "$STARTED" = 0 ] || [ "$DRY_RUN" = 1 ]; then
    printf '  start:   %s start\n' "$host"
    printf '  doctor:  %s doctor\n' "$host"
    return 0
  fi
  if ! wait_healthy; then
    warn "Arigami is installed, but it does not answer on $URL. The last lines of its log:"
    show_last_log
    die "to see more:  $host logs   ·   $host doctor"
  fi
  local i=0 code="" public="${ARIGAMI_PUBLIC_URL:-}"
  while [ $i -lt 20 ] && [ -z "$code" ]; do code="$(as_user cat "$ARIGAMI_DIR/run/pairing-code" 2>/dev/null || true)"; [ -z "$code" ] && sleep 0.5; i=$((i + 1)); done
  printf '\n  %sArigami is running.%s\n' "$C_G" "$C_0"
  printf '  cockpit:      %s/__host/\n' "${public:-$URL}"
  [ -n "$public" ] && printf '  local:        %s/__host/\n' "$URL"
  if [ -n "$code" ]; then printf '  pairing code: %s%s%s   (enter it once in the cockpit → creates the admin)\n' "$C_B" "$code" "$C_0"
  else printf '  pairing code: %s\n' "$(as_user test -f "$ARIGAMI_DIR/users.json" && echo 'not needed (admin already paired)' || echo "run: $host pair")"; fi
  if [ "$PROFILE_OK" = 1 ]; then printf '  profile:      %s (finish in Setup → Profile, or: %s profile apply pending)\n' "$PROFILE" "$host"
  elif [ -n "$PROFILE" ]; then printf '  profile:      %snot applied%s. Correct the name, then: %s profile apply <name|dir|git-url>\n' "$C_Y" "$C_0" "$host"; fi
  printf '  manage:       %s status|logs -f|doctor|restart      update: %sbash %s/install.sh update\n' "$host" "$pre" "$(q "$INSTALL_DIR")"
  if [ "$TARGET_USER" = root ]; then warn "Arigami runs as root. Claude Code refuses to work without permission prompts as root, so sessions in that mode fail. Use a normal user: docs/INSTALL.md, \"Root\"."; fi
  if [ "$OS" = macos ]; then printf '  %sAn own desktop for each session is available on Linux and in Docker only.%s\n' "$C_D" "$C_0"
  elif [ "$DESKTOP" = 0 ]; then printf '  %sno desktop stack: request_screen / browser sessions need --desktop%s\n' "$C_D" "$C_0"; fi
  return 0
}

# =================================================================================
main() {
  STARTED=0; PROFILE_OK=0
  if [ "$SAME_USER" = 0 ] && [ "$IS_ROOT" = 0 ] && [ "$DRY_RUN" = 0 ]; then
    get_root
    can_root || die "Arigami belongs to the user $TARGET_USER here, so this needs sudo. For a copy of your own: --no-service"
    resolve_port
  fi
  if [ "$ACTION" = install ]; then check_port
  elif ! has_checkout; then die "$INSTALL_DIR is not a git checkout — run install first"; fi
  get_root
  if [ "$ACTION" = update ]; then do_update; return 0; fi
  ensure_user
  install_base
  install_node
  heal_local
  install_bun
  install_claude
  install_desktop
  clone_or_pull
  build_repo
  install_whatsapp
  write_env
  install_service
  apply_profile
  finish
}
main
