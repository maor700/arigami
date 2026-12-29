#!/usr/bin/env bash
# The real install, in a clean container: bash test/install-clean.sh <ubuntu:24.04|debian:12|fedora:latest> <user|root>
#   user  a normal user whose sudo asks for a password (typed on a terminal, as a person does)
#   root  a new server: the installer must make its own user
# Needs Docker and the network. Not part of `bun test`: CI runs it when the installer changes.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
image="${1:?image}"; as="${2:?user|root}"; name="install-clean-$$"; src="$(mktemp -d)"
trap 'docker rm -fv "$name" >/dev/null 2>&1; rm -rf "$src"' EXIT
git clone -q --bare "file://$ROOT" "$src/src.git"
git -C "$src/src.git" update-ref refs/heads/install-test "$(git -C "$ROOT" rev-parse HEAD)"
docker run -d --name "$name" --shm-size 1g "$image" sleep infinity >/dev/null
docker cp -q "$src/src.git" "$name:/src.git"; docker cp -q "$ROOT/install.sh" "$name:/install.sh"
docker exec "$name" sh -c '
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq curl sudo python3 >/dev/null 2>&1
  else dnf install -y -q curl sudo python3 >/dev/null 2>&1; fi
  printf "[safe]\n\tdirectory = *\n" >/etc/gitconfig; chmod -R a+rX /src.git /install.sh
  useradd -m -s /bin/bash dana; echo dana:pw | chpasswd; echo "dana ALL=(ALL) ALL" >/etc/sudoers.d/dana'
login=dana; owner=dana; [ "$as" = root ] && { login=root; owner=arigami; }
docker exec -i "$name" sh -c 'cat >/type.py' <<'PY'
import os, pty, re, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-c", "cat /install.sh | ARIGAMI_REPO=file:///src.git ARIGAMI_BRANCH=install-test bash -s -- --no-desktop"])
seen, asked = b"", 0
while True:
    try: data = os.read(fd, 65536)
    except OSError: break
    if not data: break
    os.write(1, data); seen = (seen + data)[-200:]
    if re.search(rb"password[^\n]*: ?$", seen): os.write(fd, b"pw\n"); seen = b""; asked += 1
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(f"\npassword prompts: {asked}, exit: {code}")
sys.exit(code or asked > 1)
PY
docker exec -u "$login" -e HOME="$([ "$login" = root ] && echo /root || echo /home/dana)" "$name" python3 /type.py
check() { docker exec -u "$owner" -e HOME="/home/$owner" "$name" bash -c "$1" || { echo "FAIL: $1" >&2; exit 1; }; }
dir="/home/dana/.local/share/arigami"; [ "$as" = root ] && dir=/opt/arigami
check 'curl -fsS http://127.0.0.1:3099/__api/config | grep -q "\"authMode\":\"pairing\""'
check "$dir/bin/host pair"
check "$dir/bin/host status | grep -q '● running'"
check "[ -w \$HOME/.local ] && [ -x \$HOME/.bun/bin/bun ]"
echo "ok - $image as $as"
