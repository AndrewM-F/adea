# shellcheck shell=bash
# Developer ID signing and notarization for the macOS daily (adea#290), sourced by
# scripts/desktop-release.sh. Nothing here runs unless the adea-desktop-release CircleCI context
# supplies the certificate; without it the daily stays ad-hoc signed, as before, and the Daily
# gate (apps/desktop/scripts/daily-gate.mjs) records it as unsigned.
#
# Environment (CircleCI context adea-desktop-release, added beside the update key):
#   MACOS_SIGNING_P12_B64        base64 of the "Developer ID Application" certificate and key (.p12)
#   MACOS_SIGNING_P12_PASSWORD   the .p12 export password
#   APPLE_NOTARY_KEY_ID          App Store Connect API key id (notarytool --key-id)
#   APPLE_NOTARY_ISSUER_ID       App Store Connect issuer id (notarytool --issuer)
#   APPLE_NOTARY_KEY_P8_B64      base64 of that API key's AuthKey_<id>.p8
#
# The runner is a shared Mac. The certificate goes into a keychain of this job's own under
# $work, which is added to the user's search list only for the build (codesign finds identities
# through it) and removed again, with the original list restored, by macos_signing_cleanup.
# The key file and the .p12 are written only inside $work with mode 600 and deleted afterwards.
# The caller defines `say` and sets work.

macos_signing_configured() {
  [ -n "${MACOS_SIGNING_P12_B64:-}" ]
}

# Refuses a half-configured context before a long build: a Developer ID signed DMG that is not
# notarized still warns on first launch, so signing without notarization is not a release.
macos_signing_preflight() {
  macos_signing_configured || return 0
  local v
  for v in MACOS_SIGNING_P12_PASSWORD APPLE_NOTARY_KEY_ID APPLE_NOTARY_ISSUER_ID APPLE_NOTARY_KEY_P8_B64; do
    [ -n "${!v:-}" ] || { say "refusing: MACOS_SIGNING_P12_B64 is set but $v is not"; return 1; }
  done
  command -v xcrun >/dev/null || { say "refusing: xcrun is not on this runner's PATH"; return 1; }
}

macos_signing_keychain() { printf '%s/signing.keychain-db' "$work"; }

# Imports the certificate and exports ELECTROBUN_DEVELOPER_ID (the framework's signsMacosBuild
# and Electrobun's codesign read it) for the build that follows.
macos_signing_import() {
  local keychain p12 password identity
  keychain=$(macos_signing_keychain)
  p12="$work/signing.p12"
  password=$(openssl rand -hex 24)
  (umask 077 && printf '%s' "$MACOS_SIGNING_P12_B64" | base64 -d > "$p12" 2>/dev/null ||
    printf '%s' "$MACOS_SIGNING_P12_B64" | base64 -D > "$p12")
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 3600 "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security import "$p12" -k "$keychain" -P "$MACOS_SIGNING_P12_PASSWORD" -f pkcs12 \
    -T /usr/bin/codesign -T /usr/bin/security >/dev/null
  rm -f "$p12"
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" >/dev/null
  security list-keychains -d user > "$work/keychains.before"
  # shellcheck disable=SC2046
  security list-keychains -d user -s "$keychain" $(tr -d '"' < "$work/keychains.before")
  identity=$(security find-identity -v -p codesigning "$keychain" |
    sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
  [ -n "$identity" ] || { say "refusing: the certificate holds no Developer ID Application identity"; return 1; }
  export ELECTROBUN_DEVELOPER_ID="$identity"
  say "macOS signing: $identity"
}

# Notarizes and staples the DMG in place, then has Gatekeeper assess it.
macos_notarize() { # <dmg>
  local key="$work/AuthKey.p8" result status id
  (umask 077 && printf '%s' "$APPLE_NOTARY_KEY_P8_B64" | base64 -d > "$key" 2>/dev/null ||
    printf '%s' "$APPLE_NOTARY_KEY_P8_B64" | base64 -D > "$key")
  result=$(xcrun notarytool submit "$1" --key "$key" --key-id "$APPLE_NOTARY_KEY_ID" \
    --issuer "$APPLE_NOTARY_ISSUER_ID" --wait --timeout 25m --output-format json) || true
  status=$(printf '%s' "$result" | sed -n 's/.*"status" *: *"\([^"]*\)".*/\1/p')
  id=$(printf '%s' "$result" | sed -n 's/.*"id" *: *"\([^"]*\)".*/\1/p')
  if [ "$status" != Accepted ]; then
    say "refusing: notarization of $(basename "$1") ended as '${status:-no result}' (submission ${id:-none})"
    [ -z "$id" ] || xcrun notarytool log "$id" --key "$key" --key-id "$APPLE_NOTARY_KEY_ID" \
      --issuer "$APPLE_NOTARY_ISSUER_ID" || true
    rm -f "$key"
    return 1
  fi
  rm -f "$key"
  xcrun stapler staple "$1"
  xcrun stapler validate "$1"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$1"
  say "macOS notarization: accepted (submission $id), stapled"
}

macos_signing_cleanup() {
  local keychain
  keychain=$(macos_signing_keychain)
  if [ -f "$work/keychains.before" ]; then
    # shellcheck disable=SC2046
    security list-keychains -d user -s $(tr -d '"' < "$work/keychains.before") || true
  fi
  [ ! -e "$keychain" ] || security delete-keychain "$keychain" || true
  rm -f "$work/signing.p12" "$work/AuthKey.p8"
}
