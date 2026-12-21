#!/usr/bin/env bash
# The command-line half of adea#17 box 4 on Windows (plan row R7): the first tagged Windows x64
# CLI build installs from adea.dev with the documented one-liner, reports the release's version,
# checks for updates, and reports the desktop-only features unavailable.
#
# Runs on a Linux machine (omarchy) and drives a Windows 10 or 11 machine over ssh. It never signs
# in, never reads secrets, and records no workspace id, path or account detail: `adea status
# --json` is reduced to its version, signed-in, serve and unavailable fields before it is saved.
#
#   scripts/release/cli-windows-release-row.sh [--host windows11] [--channel daily | --version vX.Y.Z]
#                                      [--evidence <dir>] [--release-url <url>]
#
# Exit 0 when every check passes, 1 when one fails, 2 when the release has no Windows CLI build
# yet (the row is still blocked on the Daily), 64 for a usage error.
#
# What stays manual (printed at the end): `adea login` (paste-a-code) and `adea serve` with a web
# turn to it, and the service sign-out/sign-in and Settings revoke rows, which need the Windows
# GUI session.
set -euo pipefail

host=windows11
channel=daily
version=
release_url=https://adea.dev/releases/adea
evidence=

usage() { sed -n '9,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host=${2:?}; shift 2 ;;
    --channel) channel=${2:?}; shift 2 ;;
    --version) version=${2:?}; shift 2 ;;
    --release-url) release_url=${2%/}; shift 2 ;;
    --evidence) evidence=${2:?}; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown option $1" >&2; usage ;;
  esac
done
case "$channel" in daily|stable) ;; *) echo "--channel must be daily or stable" >&2; exit 64 ;; esac
if [ -n "$version" ] && ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "--version must be a release tag such as v0.145.0" >&2; exit 64
fi
for tool in curl jq ssh base64 iconv; do
  command -v "$tool" >/dev/null || { echo "needs $tool" >&2; exit 64; }
done
evidence=${evidence:-$HOME/Projects/adea-ai/evidence/$(date -u +%F)/R7}
mkdir -p "$evidence"

result=$evidence/RESULT.txt
: > "$result"
failed=0
check() { # check <name> <pass|fail> <detail>
  printf '%-28s %s  %s\n' "$1" "$(tr '[:lower:]' '[:upper:]' <<<"$2")" "$3" | tee -a "$result"
  [ "$2" = pass ] || failed=1
}

# 1. The release lists a Windows x64 CLI archive.
if [ -n "$version" ]; then release_json=$release_url/$version/release.json
else release_json=$release_url/channels/$channel.json; fi
curl -fsS "$release_json" -o "$evidence/release.json"
tag=$(jq -r '.tag' "$evidence/release.json")
if ! [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'release manifest has an invalid tag' | tee -a "$result"; exit 1
fi
if [ -n "$version" ] && [ "$tag" != "$version" ]; then
  echo "release manifest for $version names $tag; refusing R7" | tee -a "$result"; exit 1
fi
if [ -z "$version" ] && ! jq -e --arg channel "$channel" '.channel == $channel' "$evidence/release.json" >/dev/null; then
  echo "release manifest does not name the requested $channel channel; refusing R7" | tee -a "$result"; exit 1
fi
asset="adea-cli-$tag-windows-x64.tar.gz"
if ! jq -e --arg name "$asset" '.assets[] | select(.name == $name)' "$evidence/release.json" >/dev/null; then
  echo "$tag lists no $asset yet: R7 waits for a release with a Windows CLI build" | tee -a "$result"
  exit 2
fi
check "release lists Windows CLI" pass "$tag $asset"

# Runs a PowerShell script on the Windows host. -EncodedCommand (UTF-16LE base64) keeps the
# script's quoting intact through ssh and cmd.exe.
remote_ps() {
  local encoded
  encoded=$(printf '%s' "$1" | iconv -f UTF-8 -t UTF-16LE | base64 -w0)
  ssh -o BatchMode=yes "$host" "powershell -NoProfile -NonInteractive -EncodedCommand $encoded"
}

# The installed shim, called by path: the installer adds its directory to the user PATH, which a
# session that is already open (this ssh one) does not see yet.
shim='$cli = if ($env:ADEA_CLI_HOME) { $env:ADEA_CLI_HOME } else { Join-Path $env:LOCALAPPDATA "Programs\adea-cli" }; $adea = Join-Path $cli "bin\adea.cmd"'

# 2. The documented one-liner installs it.
if [ -n "$version" ]; then pin="\$env:ADEA_VERSION = '$version'"; else pin="\$env:ADEA_CHANNEL = '$channel'"; fi
if remote_ps "\$ErrorActionPreference = 'Stop'; \$env:ADEA_INSTALL = 'cli'; $pin; \$env:ADEA_RELEASE_URL = '$release_url'; irm https://adea.dev/install.ps1 | iex" \
  >"$evidence/install.txt" 2>&1; then
  check "install.ps1 installs the CLI" pass "see install.txt"
else
  check "install.ps1 installs the CLI" fail "exit $?, see install.txt"
fi

# 3. It reports the release's version.
reported=$(remote_ps "$shim; & \$adea --version" 2>"$evidence/version.err" | tr -d '\r' | tail -n1 || true)
printf '%s\n' "$reported" > "$evidence/version.txt"
if [ "v${reported#v}" = "$tag" ]; then check "adea --version" pass "$reported"
else check "adea --version" fail "reported '${reported:-nothing}', expected $tag"; fi

# 4. It checks for updates against the same channel without changing anything.
if remote_ps "$shim; & \$adea update --check --channel $channel" >"$evidence/update-check.txt" 2>&1; then
  check "adea update --check" pass "$(tr -d '\r' < "$evidence/update-check.txt" | tail -n1)"
else
  check "adea update --check" fail "see update-check.txt"
fi

# 5. Desktop-only features report unavailable on a headless host (box 3, on Windows).
if remote_ps "$shim; & \$adea status --json" 2>"$evidence/status.err" | tr -d '\r' \
  | jq '{version, signedIn, serve, pendingSessions, unavailable}' >"$evidence/status.json" \
  && jq -e '(.unavailable | length) > 0' "$evidence/status.json" >/dev/null; then
  check "adea status: unavailable" pass "$(jq -c '.unavailable' "$evidence/status.json")"
else
  check "adea status: unavailable" fail "see status.json and status.err"
fi

{
  echo
  echo "Still to do for R7 (not run by this script):"
  echo "  ssh -t $host adea login                                 # paste-a-code sign-in"
  echo "  ssh $host adea serve --secret-store file --name r17-win  # approve on the primary, then one web turn to it"
  echo "  GUI session on $host: adea service install, sign out and in, revoke from Settings > Connections"
} | tee -a "$result"
exit "$failed"
