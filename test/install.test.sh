#!/usr/bin/env bash
# install.sh smoke tests — no root, no network, nothing installed:
#   syntax (bash -n), shellcheck when available, --help, bad flag → exit 2,
#   --dry-run prints the plan without touching the target dirs, and the
#   Profile Bundle CLI (server/profiles.ts) round-trips against a scratch
#   ARIGAMI_DIR. Run: bash test/install.test.sh   (also wired into `bun test`
#   via test/install.test.ts).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SH="$ROOT/install.sh"
# the product ships no example bundles — use the fixtures as the "shipped" dir
export ARIGAMI_SHIPPED_BUNDLES_DIR="${ARIGAMI_SHIPPED_BUNDLES_DIR:-$ROOT/test/fixtures/bundles}"
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }

bash -n "$SH" || fail "bash -n install.sh"
pass "install.sh parses"

if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -s bash "$SH" & sc=$!
  shellcheck -s bash "$ROOT/bin/host" || fail "shellcheck bin/host"
  wait "$sc" || fail "shellcheck install.sh"
  pass "shellcheck clean"
else
  echo "skip - shellcheck not installed"
fi

out="$(bash "$SH" --help)" || fail "--help exit code"
grep -q -- '--profile' <<<"$out" || fail "--help mentions --profile"
pass "--help"

set +e; bash "$SH" --definitely-unknown >/dev/null 2>&1; rc=$?; set -e
[ "$rc" = 2 ] || fail "unknown flag should exit 2 (got $rc)"
pass "unknown flag → 2"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
export ARIGAMI_UNIT_DIR="$scratch/units"; mkdir -p "$ARIGAMI_UNIT_DIR" # not the service of this computer
out="$(ARIGAMI_DIR="$scratch/data" ARIGAMI_PORT=4777 bash "$SH" --dry-run --server --unattended --profile solo-dev \
  --dir "$scratch/app" --user "$(id -un)" 2>&1)" || fail "dry-run exit code: $out"
grep -q 'DRY RUN' <<<"$out" || fail "dry-run banner"
grep -q "install dir: $scratch/app" <<<"$out" || fail "dry-run honours --dir"
grep -q "data dir: $scratch/data" <<<"$out" || fail "dry-run honours ARIGAMI_DIR"
grep -q 'port: 4777' <<<"$out" || fail "dry-run honours ARIGAMI_PORT"
grep -q 'desktop: no' <<<"$out" || fail "--server implies no desktop"
grep -q 'profile apply solo-dev' <<<"$out" || fail "dry-run plans the profile apply"
grep -q 'git clone' <<<"$out" || fail "dry-run plans the clone"
grep -q 'env (0600)' <<<"$out" || fail "dry-run plans the env file"
[ ! -e "$scratch/app" ] || fail "dry-run created the install dir"
[ ! -e "$scratch/data" ] || fail "dry-run created the data dir"
pass "--dry-run prints the plan and touches nothing"

out="$(bash "$SH" --dry-run --desktop --dir "$scratch/app" 2>&1)" || fail "desktop dry-run"
grep -q 'desktop: yes' <<<"$out" || fail "--desktop"
pass "--desktop dry-run"

set +e; out="$(ARIGAMI_DIR="$scratch/data" bash "$SH" update --dir "$scratch/nope" 2>&1)"; rc=$?; set -e
[ "$rc" != 0 ] || fail "update on a non-checkout must fail"
grep -q 'not a git checkout' <<<"$out" || fail "update error message"
pass "update refuses a non-checkout"

# an install that is already here: its folder, data and port, and never another user
mkdir -p "$scratch/apps/ari" "$scratch/mydata"
printf 'User=%s\nWorkingDirectory=%s\nEnvironment=HOME=/x\nEnvironment=ARIGAMI_DIR=%s\n' "$(id -un)" "$scratch/apps/ari" "$scratch/mydata" >"$ARIGAMI_UNIT_DIR/arigami.service"
plan_of() { env -u ARIGAMI_DIR -u ARIGAMI_PORT "$@" 2>&1 | sed -n 's/^ *install dir: //p'; }
now="$scratch/apps/ari   data dir: $scratch/mydata   user: $(id -un)"
[ "$(plan_of bash "$SH" --dry-run)" = "$now   port: 4099" ] || fail "the installer leaves the install that is here: $(plan_of bash "$SH" --dry-run)"
printf '{\n  "port": 3105\n}\n' >"$scratch/mydata/config.json"
[ "$(plan_of bash "$SH" --dry-run)" = "$now   port: 3105" ] || fail "the port of config.json"
echo 'Environment=ARIGAMI_PORT=3104' >>"$ARIGAMI_UNIT_DIR/arigami.service"
[ "$(plan_of bash "$SH" --dry-run)" = "$now   port: 3104" ] || fail "the port of the unit wins over config.json"
echo 'ARIGAMI_PORT=3106' >"$scratch/mydata/env"
[ "$(plan_of bash "$SH" --dry-run)" = "$now   port: 3106" ] || fail "the port of the env file wins over config.json"
[ "$(plan_of ARIGAMI_PORT=3107 bash "$SH" --dry-run)" = "$now   port: 3107" ] || fail "ARIGAMI_PORT wins"
set +e; out="$(bash "$SH" --dry-run --user nobody 2>&1)"; rc=$?; set -e
[ "$rc" != 0 ] && grep -q 'nothing was changed' <<<"$out" || fail "another user must be refused: $out"
rm "$ARIGAMI_UNIT_DIR/arigami.service"
pass "a second run keeps the folder, the data, the port and the user"

# macOS, with stubs. Homebrew builds from source on Intel and upgrades packages of the person, so the installer must not call it.
mac="$scratch/mac"; mkdir -p "$mac"
# shellcheck disable=SC2016
printf '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Darwin\n' >"$mac/uname"
printf '#!/bin/sh\necho called >>"%s"\n' "$scratch/brew-calls" >"$mac/brew"
printf '#!/bin/sh\necho v18.0.0\n' >"$mac/node"; chmod +x "$mac"/*
out="$(PATH="$mac:$PATH" bash "$SH" --dry-run --dir "$scratch/app" 2>&1)" || fail "macOS dry-run: $out"
grep -q 'download node' <<<"$out" || fail "macOS plans its own node"
if grep -q 'brew' <<<"$out" || [ -e "$scratch/brew-calls" ]; then fail "macOS uses Homebrew"; fi
pass "macOS installs without Homebrew"

# ---- profile bundle CLI (what bin/host profile … calls) ----------------------
if command -v bun >/dev/null 2>&1; then
  export PATH="$HOME/.bun/bin:$PATH"
  cd "$ROOT"
  ARIGAMI_DIR="$scratch/data" bun server/profiles.ts list | grep -q '"solo-dev"' || fail "profiles list shows solo-dev"
  ARIGAMI_DIR="$scratch/data" bun server/profiles.ts validate solo-dev | grep -q '"ok": true' || fail "validate solo-dev"
  set +e; ARIGAMI_DIR="$scratch/data" bun server/profiles.ts validate no-such-bundle >/dev/null 2>&1; rc=$?; set -e
  [ "$rc" != 0 ] || fail "validate unknown bundle must fail"
  ARIGAMI_DIR="$scratch/data" bun server/profiles.ts pending solo-dev >/dev/null || fail "pending solo-dev"
  [ -f "$scratch/data/pending-profile" ] || fail "pending-profile written"
  grep -q 'solo-dev' "$scratch/data/pending-profile" || fail "pending-profile content"
  ARIGAMI_DIR="$scratch/data" bun server/profiles.ts current | grep -q '"pending"' || fail "current shows pending"
  pass "profiles.ts list/validate/pending/current"
  [ "$(ARIGAMI_DIR="$scratch/data2" ARIGAMI_SHIPPED_BUNDLES_DIR="$scratch/none" bun server/profiles.ts list | tr -d '[:space:]')" = "[]" ] || fail "profiles list with no shipped dir is []"
  pass "profiles.ts list tolerates an absent shipped dir"
else
  echo "skip - bun not installed"
fi

echo "all install.sh tests passed"
