#!/bin/sh
# Runs before the .deb or .rpm is removed. The app lives in the tray, so a closed window does not mean that it ended.
# dpkg passes the word "remove". rpm passes how many versions stay installed. An upgrade must not close the app.
case "$1" in remove | 0) ;; *) exit 0 ;; esac

# The path and not the name: an AppImage or a server from source has the same name and is not part of this package.
ours() {
  for exe in /proc/[0-9]*/exe; do
    case "$(readlink "$exe" 2>/dev/null)" in
      "$1" | "$1 (deleted)") pid="${exe%/exe}"; echo "${pid#/proc/}" ;;
    esac
  done
}

stop() {
  for pid in $(ours "$1"); do kill "$pid" 2>/dev/null; done
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -n "$(ours "$1")" ] || return 0
    sleep 1
  done
  for pid in $(ours "$1"); do kill -9 "$pid" 2>/dev/null; done
}

# The app first: it starts its server again when only the server ends.
stop /usr/bin/arigami-desktop
stop /usr/lib/Arigami/resources-staged/arigami-server

echo "Arigami is removed. Your conversations, accounts and work folders stay in ~/.arigami-desktop."
echo "Delete that folder if you do not want them any more."
exit 0
