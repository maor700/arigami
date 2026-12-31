#!/usr/bin/env bash
# desktop/macos/try.sh <dmg> <out-dir> [older-dmg]
#
# Install the .dmg the way a person does and start it: with the quarantine mark
# of a browser download, copied to /Applications, opened by Launch Services.
# With an older .dmg, that one runs first and is then replaced, to show what an
# update keeps. Screenshots and the server log land in <out-dir>.
#
# For a build machine only: it replaces /Applications/Arigami.app and moves
# ~/.arigami-desktop.
set -euo pipefail
[ -n "${CI:-}" ] || { echo "try.sh replaces the installed app; it runs in CI only" >&2; exit 2; }
dmg="$1"; out="$2"; older="${3:-}"
app=/Applications/Arigami.app data="$HOME/.arigami-desktop" port=4099
mkdir -p "$out"
fail() { echo "::error::$*"; shot failed; cp "$HOME/Library/Logs/io.arigami.desktop/"* "$out/" 2>/dev/null || true; exit 1; }
shot() { screencapture -x "$out/$1.png" 2>/dev/null || echo "no screenshot of $1"; }

install_from() { # <dmg> <quarantined?>
  local mnt; mnt="$(mktemp -d)"
  hdiutil attach "$1" -nobrowse -readonly -mountpoint "$mnt" >/dev/null
  rm -rf "$app"; ditto "$mnt/Arigami.app" "$app"
  hdiutil detach "$mnt" -force >/dev/null
  if [ -n "$2" ]; then
    xattr -r -w com.apple.quarantine "0081;$(printf %x "$(date +%s)");Safari;$(uuidgen)" "$app"
    xattr -p com.apple.quarantine "$app"
  else
    xattr -r -d com.apple.quarantine "$app" 2>/dev/null || true
  fi
}

wait_up() { # <seconds>
  local i
  for i in $(seq 1 "$1"); do
    curl -fsS -m 3 -o "$out/config.json" "http://127.0.0.1:$port/__api/config" 2>/dev/null && { echo "the server answers after ${i}s"; return 0; }
    sleep 1
  done
  return 1
}

quit_app() {
  osascript -e 'tell application "Arigami" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pgrep -f 'Arigami.app/Contents' >/dev/null || return 0; sleep 1; done
  pkill -f 'Arigami.app/Contents' || true
}

fingerprint() { (cd "$data" && find . -maxdepth 1 -type f ! -name '*.log' ! -name '*.lock' -exec shasum {} + | sort -k2); }

rm -rf "$data"
if [ -n "$older" ]; then
  echo "== the older version first"
  install_from "$older" ''
  open "$app"; wait_up 60 || fail "the older version did not start"
  sleep 5; shot older; quit_app
  echo 'kept by the update' > "$data/marker.txt"
  fingerprint > "$out/data-before.txt"
fi

echo "== the downloaded app"
install_from "$dmg" quarantined
open "$app" || echo "open: refused"
sleep 6; shot first-open
# The question macOS asks about every app from the internet. A blocked app gets
# a window without an Open button, so this finds nothing to press.
osascript > "$out/first-open.txt" 2>&1 <<'AS' || true
tell application "System Events"
  tell process "CoreServicesUIAgent"
    set said to value of every static text of window 1
    set names to name of every button of window 1
    if names contains "Open" then click button "Open" of window 1
    return {said, names}
  end tell
end tell
AS
echo "macOS asked: $(cat "$out/first-open.txt")"
if [ -n "${TEST_CERT:-}" ]; then
  # Apple does not know this certificate, so the download must be blocked. That
  # shows the check above can tell. Then start it as a program built here.
  ! wait_up 15 || fail "a download without notarization was opened: this test proves nothing"
  pkill CoreServicesUIAgent || true
  install_from "$dmg" ''
  open "$app"
fi
wait_up 60 || fail "the downloaded app did not start"
sleep 8; shot running
quit_app
codesign --verify --deep --strict "$app" || fail "running the app changed its own files"

if [ -n "$older" ]; then
  fingerprint > "$out/data-after.txt"
  [ "$(cat "$data/marker.txt")" = 'kept by the update' ] || fail "the update lost the data folder"
  echo "== data files the update changed"; diff "$out/data-before.txt" "$out/data-after.txt" || true
fi
echo "== done"
