#!/usr/bin/env bash
# desktop/macos/sign.sh — Developer ID signing and notarization of the Mac app.
# .github/workflows/desktop.yml calls it, one step per command:
#
#   keychain               put the certificate in a throwaway keychain, and
#                          write APPLE_SIGNING_IDENTITY (+ APPLE_TEAM_ID) to $GITHUB_ENV
#   sidecar <file>         sign the server with the hardened runtime
#   notarize-dmg <dmg>     notarize the disk image and staple its ticket
#   check <dmg> <arch>     prove what is inside the disk image people download
#
# The Tauri bundler signs, notarizes and staples the .app and signs the .dmg.
# It does not notarize the .dmg, and it ignores a failed staple, so `check`
# reads the result from the finished .dmg and trusts nothing before it.
#
# TEST_CERT=1 makes a self-signed certificate instead. It takes the same path
# through signing, needs no secrets, and Apple does not accept it.
#
# Runs on macOS's own bash 3.2. No command prints a secret.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="${RUNNER_TEMP:-$(mktemp -d)}"
fail() { echo "::error::$*"; exit 1; }

keychain() {
  local kc="$tmp/signing.keychain-db" p12="$tmp/cert.p12" kcpass found identity team ca
  kcpass="$(/usr/bin/openssl rand -hex 16)"
  trap 'rm -f "$tmp/cert.p12" "$tmp/test-key.pem"' EXIT
  if [ -n "${TEST_CERT:-}" ]; then
    APPLE_CERTIFICATE_PASSWORD="$(/usr/bin/openssl rand -hex 16)"
    cat > "$tmp/test-cert.cnf" <<'CNF'
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Arigami CI Test (TEST000000)
OU = TEST000000
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
    /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 2 -config "$tmp/test-cert.cnf" \
      -keyout "$tmp/test-key.pem" -out "$tmp/test-cert.pem" 2>/dev/null
    /usr/bin/openssl pkcs12 -export -inkey "$tmp/test-key.pem" -in "$tmp/test-cert.pem" \
      -name 'Arigami CI Test' -out "$p12" -passout "pass:$APPLE_CERTIFICATE_PASSWORD"
    sudo security add-trusted-cert -d -r trustRoot -p codeSign -k /Library/Keychains/System.keychain "$tmp/test-cert.pem"
  else
    [ -n "${APPLE_CERTIFICATE_PASSWORD:-}" ] || fail "APPLE_CERTIFICATE_PASSWORD is missing"
    # macOS refuses a certificate without a notarization ticket just as it refuses no certificate.
    [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_PASSWORD:-}" ] || fail "APPLE_ID and APPLE_PASSWORD (an app-specific password) are needed to notarize"
    printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$p12" || fail "APPLE_CERTIFICATE is not base64"
  fi
  security create-keychain -p "$kcpass" "$kc"
  security set-keychain-settings -lut 21600 "$kc"
  security unlock-keychain -p "$kcpass" "$kc"
  # -f: security does not recognize a .p12 with the newer AES encryption by itself.
  security import "$p12" -k "$kc" -f pkcs12 -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security >/dev/null \
    || fail "could not open the .p12: is APPLE_CERTIFICATE_PASSWORD its password?"
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$kcpass" "$kc" >/dev/null
  # shellcheck disable=SC2046
  security list-keychains -d user -s "$kc" $(security list-keychains -d user | tr -d '"')

  usable() { security find-identity -v -p codesigning "$kc" | sed -n 's/^.*[0-9A-F]\{40\} "\(.*\)".*$/\1/p'; }
  found="$(usable)"
  if [ -z "$found" ] && [ -z "${TEST_CERT:-}" ]; then
    # A .p12 can hold the certificate without Apple's intermediate one, and the machine may not have it.
    for ca in DeveloperIDG2CA DeveloperIDCA; do
      curl -fsSL -m 30 "https://www.apple.com/certificateauthority/$ca.cer" -o "$tmp/$ca.cer" && security import "$tmp/$ca.cer" -k "$kc" >/dev/null 2>&1 || true
    done
    found="$(usable)"
  fi
  [ -n "$found" ] || fail "no usable signing identity in the .p12: it must hold the private key too, and the certificate must not be expired"
  [ -n "${TEST_CERT:-}" ] || found="$(printf '%s\n' "$found" | grep '^Developer ID Application: ' || true)"
  [ -n "$found" ] || fail "the certificate is not a 'Developer ID Application' one, and Apple notarizes nothing else"
  identity="$(printf '%s\n' "$found" | head -1)"
  if [ -n "${APPLE_SIGNING_IDENTITY:-}" ]; then
    printf '%s\n' "$found" | grep -Fxq "$APPLE_SIGNING_IDENTITY" || fail "APPLE_SIGNING_IDENTITY is not the name of the certificate in APPLE_CERTIFICATE"
    identity="$APPLE_SIGNING_IDENTITY"
  fi
  team="$(printf '%s' "$identity" | sed -n 's/^.*(\([A-Z0-9]\{10\}\))$/\1/p')"
  [ -n "$team" ] || fail "no team id in the certificate's name"
  if [ -n "${APPLE_TEAM_ID:-}" ] && [ "$APPLE_TEAM_ID" != "$team" ]; then fail "APPLE_TEAM_ID is not the team of the certificate"; fi
  { echo "APPLE_SIGNING_IDENTITY=$identity"; echo "APPLE_TEAM_ID=$team"; } >> "${GITHUB_ENV:-/dev/stdout}"
  echo "::notice::macOS: signing with a ${TEST_CERT:+self-signed TEST }certificate"
}

sidecar() {
  plutil -lint "$here/sidecar.entitlements"
  codesign --force --options runtime --timestamp --entitlements "$here/sidecar.entitlements" --sign "$APPLE_SIGNING_IDENTITY" "$1"
  codesign --verify --strict --verbose=2 "$1"
}

notarize_dmg() {
  local out id status
  # Apple keeps working on a submission after the wait ends, so its id is in the message.
  out="$(xcrun notarytool submit "$1" --wait --timeout 45m --output-format json --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")" || true
  id="$(printf '%s' "$out" | jq -r '.id // empty' 2>/dev/null || true)"
  status="$(printf '%s' "$out" | jq -r '.status // empty' 2>/dev/null || true)"
  if [ "$status" != Accepted ]; then
    [ -z "$id" ] || xcrun notarytool log "$id" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" || true
    fail "Apple did not notarize $(basename "$1"): ${status:-no answer}${id:+ (submission $id)}"
  fi
  xcrun stapler staple "$1"
}

check() {
  local dmg="$1" arch="$2" mnt app f info n=0 out
  mnt="$(mktemp -d)"
  hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mnt" >/dev/null
  # shellcheck disable=SC2064
  trap "hdiutil detach '$mnt' -force >/dev/null 2>&1 || true" EXIT
  app="$mnt/Arigami.app"
  [ -d "$app" ] || fail "no Arigami.app in $(basename "$dmg")"
  codesign --verify --deep --strict --verbose=2 "$app"

  # --deep does not look at a program inside Resources, and the notary service does.
  while IFS= read -r -d '' f; do
    case "$(file -b "$f")" in *Mach-O*) ;; *) continue ;; esac
    n=$((n + 1))
    codesign --verify --strict "$f" || fail "${f#"$mnt/"}: broken signature"
    [ "$(lipo -archs "$f")" = "$arch" ] || fail "${f#"$mnt/"} is $(lipo -archs "$f"), not $arch"
    [ -n "${APPLE_SIGNING_IDENTITY:-}" ] || continue
    info="$(codesign -dvv "$f" 2>&1)"
    printf '%s\n' "$info" | grep -Fxq "Authority=$APPLE_SIGNING_IDENTITY" || fail "${f#"$mnt/"}: not signed with our certificate"
    printf '%s\n' "$info" | grep -q '^CodeDirectory.*flags=.*runtime' || fail "${f#"$mnt/"}: no hardened runtime"
    # The bundler asks for no timestamp, and codesign adds one by itself only for a Developer ID certificate.
    [ -n "${TEST_CERT:-}" ] || printf '%s\n' "$info" | grep -q '^Timestamp=' || fail "${f#"$mnt/"}: no secure timestamp"
    # Bun cannot start under the hardened runtime without its entitlements.
    case "$f" in */arigami-server)
      codesign -d --entitlements - "$f" 2>&1 | grep -q 'com.apple.security.cs.allow-jit' || fail "${f#"$mnt/"}: signed without its entitlements" ;;
    esac
    echo "ok: ${f#"$mnt/"}"
  done < <(find "$app" -type f -print0)
  [ "$n" -ge 2 ] || fail "found $n programs in the app, expected the window and the server"
  # What macOS remembers a permission by.
  codesign -d -r- "$app" 2>&1 | grep 'designated =>' || true

  if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then echo "::notice::$(basename "$dmg"): ad-hoc signature, not notarized"; return 0; fi
  if [ -n "${TEST_CERT:-}" ]; then echo "::notice::$(basename "$dmg"): test certificate, not notarized"; return 0; fi
  xcrun stapler validate "$app"
  xcrun stapler validate "$dmg"
  spctl --status || true
  out="$(spctl -a -vv "$app" 2>&1)" || { echo "$out"; fail "Gatekeeper refuses the app"; }
  echo "$out"
  printf '%s\n' "$out" | grep -q ': accepted$' && printf '%s\n' "$out" | grep -q '^source=Notarized Developer ID$' || fail "Gatekeeper does not see a notarized app"
  out="$(spctl -a -vv -t open --context context:primary-signature "$dmg" 2>&1)" || { echo "$out"; fail "Gatekeeper refuses the disk image"; }
  echo "$out"
}

cmd="${1:-}"; [ $# -gt 0 ] && shift
case "$cmd" in
  keychain) keychain ;;
  sidecar) sidecar "$1" ;;
  notarize-dmg) notarize_dmg "$1" ;;
  check) check "$1" "$2" ;;
  *) echo "usage: sign.sh keychain | sidecar <file> | notarize-dmg <dmg> | check <dmg> <arch>" >&2; exit 2 ;;
esac
