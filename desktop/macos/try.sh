#!/usr/bin/env bash
# desktop/macos/try.sh <dmg> <out-dir> [older-dmg]
#
# Install the .dmg the way a person does and use it: a disk image with the
# quarantine mark of a browser download, the app copied to /Applications and
# opened by Launch Services, then one session with one answer. With an older
# .dmg, that one runs first and is then replaced, to show what an update keeps.
# Screenshots, what macOS asked and the server log land in <out-dir>.
#
# The session talks to a stand-in for the Claude Code CLI: the real one needs a
# person's account. It shows that the installed server starts a program and
# carries a conversation, not that Claude answers.
#
# For a build machine only: it replaces /Applications/Arigami.app, moves
# ~/.arigami-desktop and puts a fake `claude` in ~/.local/bin.
set -euo pipefail
[ -n "${CI:-}" ] || { echo "try.sh replaces the installed app; it runs in CI only" >&2; exit 2; }
dmg="$1"; out="$2"; older="${3:-}"
app=/Applications/Arigami.app data="$HOME/.arigami-desktop" base=http://127.0.0.1:4099
mkdir -p "$out"; out="$(cd "$out" && pwd)"
jar="$(mktemp)" answer='the installed app ran this session'
logs() { cp "$HOME/Library/Logs/io.arigami.desktop/"* "$out/" 2>/dev/null || true; }
fail() { echo "::error::$*"; shot failed; logs; exit 1; }
shot() { screencapture -x "$out/$1.png" 2>/dev/null || echo "no screenshot of $1"; }
limit() { perl -e 'alarm shift; exec @ARGV' "$@"; } # <seconds> <command…>: macOS has no `timeout`

install_from() { # <dmg> <as a download?>
  local img="$1" mnt mark
  mnt="$(mktemp -d)"
  if [ -n "$2" ]; then
    mark="0081;$(printf %x "$(date +%s)");Safari;$(uuidgen)"
    img="$(mktemp -d)/$(basename "$1")"; cp "$1" "$img"
    xattr -w com.apple.quarantine "$mark" "$img"
  fi
  hdiutil attach "$img" -nobrowse -readonly -mountpoint "$mnt" >/dev/null
  rm -rf "$app"; ditto "$mnt/Arigami.app" "$app"
  hdiutil detach "$mnt" -force >/dev/null
  if [ -z "$2" ]; then
    xattr -r -d com.apple.quarantine "$app" 2>/dev/null || true
  elif xattr -p com.apple.quarantine "$app" >/dev/null 2>&1; then
    echo "the app carries the quarantine mark of its disk image: $(xattr -p com.apple.quarantine "$app")"
  else
    echo "the disk image did not pass its quarantine mark on: marking the app"
    xattr -r -w com.apple.quarantine "$mark" "$app"
  fi
}

wait_up() { # <seconds>
  local i
  for i in $(seq 1 "$1"); do
    curl -fsS -m 3 -o "$out/config.json" "$base/__api/config" 2>/dev/null && { echo "the server answers after ${i}s"; return 0; }
    sleep 1
  done
  return 1
}

quit_app() {
  limit 15 osascript -e 'tell application "Arigami" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pgrep -f 'Arigami.app/Contents' >/dev/null || return 0; sleep 1; done
  pkill -f 'Arigami.app/Contents' || true
}

post() { curl -fsS -m 20 -b "$jar" -c "$jar" -H 'content-type: application/json' -d "$2" "$base$1"; }

# The window signs itself in. A second client needs a pairing code, and whoever
# can write the data folder may make one.
sign_in() {
  mkdir -p "$data/run"
  (umask 077; echo TRYSH000 > "$data/run/pairing-code")
  post /__api/auth/pair '{"code":"TRYSH000"}' >/dev/null || fail "could not sign in to the local server"
}

session() { # <title>, prints the session id
  local sid i
  sid="$(post /__api/sessions "{\"title\":\"$1\",\"cwd\":\"$work\"}" | jq -r '.id // empty')"
  [ -n "$sid" ] || return 1
  post "/__api/sessions/$sid/message" '{"text":"hello"}' >/dev/null
  for i in $(seq 1 40); do
    curl -fsS -m 10 -b "$jar" "$base/__api/sessions/$sid/chat" 2>/dev/null | grep -q "$answer" && { echo "$sid"; return 0; }
    sleep 1
  done
  return 1
}

files() { (cd "$data" && find . -type f ! -path './run/*' ! -name '*.log' ! -name '*.lock' | sort); }
requirement() { codesign -d -r- "$app" 2>&1 | sed -n 's/^.*designated => //p'; }

rm -rf "$data"
work="$HOME/arigami-try"; mkdir -p "$work" "$HOME/.local/bin"
cat > "$HOME/.local/bin/claude" <<STUB
#!/bin/bash
sid=stub; prev=
for a in "\$@"; do
  case "\$prev" in --session-id|--resume) sid="\$a" ;; esac
  case "\$a" in --version|-v) echo "2.0.0 (Claude Code)"; exit 0 ;; esac
  prev="\$a"
done
printf '%s\n' "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"\$sid\",\"model\":\"claude-stub\",\"tools\":[],\"mcp_servers\":[]}"
while IFS= read -r line; do
  case "\$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"$answer"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}'
  printf '%s\n' "{\"type\":\"result\",\"subtype\":\"success\",\"session_id\":\"\$sid\",\"is_error\":false,\"result\":\"ok\",\"duration_ms\":5,\"num_turns\":1,\"total_cost_usd\":0}"
done
STUB
chmod +x "$HOME/.local/bin/claude"

kept=
if [ -n "$older" ]; then
  echo "== the older version first"
  install_from "$older" ''
  requirement > "$out/requirement-older.txt"
  open "$app"; wait_up 60 || fail "the older version did not start"
  sign_in
  kept="$(session 'made before the update')" || fail "the older version did not run a session"
  sleep 5; shot older; quit_app
  echo 'kept by the update' > "$data/marker.txt"
  files > "$out/data-before.txt"
fi

echo "== the downloaded app"
install_from "$dmg" download
requirement > "$out/requirement.txt"
# `open` does not return while macOS has its question on the screen.
open "$app" > "$out/open.txt" 2>&1 &
sleep 8; shot first-open
# The question macOS asks about every app from the internet. A blocked app gets
# a window without an Open button, and then the only thing to press is Done.
limit 30 osascript > "$out/first-open.txt" 2>&1 <<'AS' || true
tell application "System Events"
  tell process "CoreServicesUIAgent"
    set said to value of every static text of window 1
    set names to name of every button of window 1
    if names contains "Open" then
      click button "Open" of window 1
    else if names contains "Done" then
      click button "Done" of window 1
    end if
    return {said, names}
  end tell
end tell
AS
echo "macOS asked: $(cat "$out/first-open.txt")"
if [ -n "${TEST_CERT:-}" ] || [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  # Apple has not notarized this build, so the download must be blocked. That
  # shows the check above can tell. Then start it as a program built here.
  ! wait_up 15 || fail "a download without notarization was opened: this test proves nothing"
  echo "blocked, as a build without notarization must be"
  pkill -f 'Arigami.app/Contents' || true
  install_from "$dmg" ''
  open "$app"
fi
wait_up 60 || fail "the downloaded app did not start"
ps -axo command | grep '[A]rigami.app/Contents' > "$out/processes.txt" || true

if [ -n "$kept" ]; then
  if curl -fsS -m 10 -b "$jar" "$base/__api/sessions/$kept/chat" 2>/dev/null | grep -q "$answer"; then
    echo "the update kept the sign-in and the session made before it"
  else
    sign_in
    curl -fsS -m 10 -b "$jar" "$base/__api/sessions/$kept/chat" | grep -q "$answer" || fail "the update lost the session made before it"
    echo "the update kept the session made before it, and asked to sign in again"
  fi
  [ "$(cat "$data/marker.txt")" = 'kept by the update' ] || fail "the update lost the data folder"
  files > "$out/data-after.txt"
  echo "== files the update removed"; comm -23 "$out/data-before.txt" "$out/data-after.txt"
else
  sign_in
fi
session 'made by the downloaded app' >/dev/null || fail "the downloaded app did not run a session"
echo "the downloaded app ran a session"
sleep 8; shot running
quit_app
codesign --verify --deep --strict "$app" || fail "running the app changed its own files"
{ echo "older:      $(cat "$out/requirement-older.txt" 2>/dev/null || echo -)"; echo "downloaded: $(cat "$out/requirement.txt")"; } | tee "$out/requirements.txt"
logs
echo "== done"
