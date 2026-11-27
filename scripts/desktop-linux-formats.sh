#!/usr/bin/env bash
# Linux x64 .deb and AppImage candidates for a release tag (adea#290), on a disposable native
# x86-64 VM (.circleci/config.yml, job desktop-daily-linux-formats).
#
#   scripts/desktop-linux-formats.sh <linux-x64-run.json> <new-output-dir>
#
# Downloads the tag's published linux-x64 updater archive and its signed daily descriptor from the
# feed, downloads appimagetool and the type2 runtime (build-linux-formats checks both against the
# SHA-256 pins in packaging/linux-candidate/x64.json), and runs the shared release tools'
# `adea-release build-linux-formats`, which verifies the descriptor signature, the run that signed
# it and this exact source commit before it builds anything. Then a smoke check on this VM: apt
# installs the .deb (which proves its Depends resolve on Ubuntu 24.04), starts the installed app
# under Xvfb, and removes it again; the AppImage is started the same way.
#
# Writes into <new-output-dir>: the two packages, build-receipt.json from the shared tools, and
# smoke.json. It never writes to the feed. A smoke check is not native installer qualification.
#
# Environment: APPIMAGETOOL_URL, APPIMAGE_RUNTIME_URL; CIRCLE_TAG and CIRCLE_SHA1 (or the GitLab
# and GitHub names, as scripts/desktop-release.sh reads them).
set -euo pipefail
say() { printf '%s\n' "$*"; }
run_file=${1:?linux-x64-run.json}
output=${2:?new output directory}
tag=${CI_COMMIT_TAG:-${CIRCLE_TAG:-${GITHUB_REF_NAME:-}}}
sha=${CI_COMMIT_SHA:-${CIRCLE_SHA1:-${GITHUB_SHA:-}}}
[ -n "$tag" ] && [ -n "$sha" ] || { say "refusing: needs a release tag pipeline"; exit 1; }
[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || { say "refusing: Linux x64 packages build on Linux x64"; exit 1; }
[ ! -e "$output" ] || { say "refusing: $output already exists"; exit 1; }
: "${APPIMAGETOOL_URL:?}" "${APPIMAGE_RUNTIME_URL:?}"

root=$(git rev-parse --show-toplevel)
[ "$(git -C "$root" rev-parse HEAD)" = "$sha" ] || { say "refusing: checkout is not at $sha"; exit 1; }
read -r run_tag run_id < <(bun -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  console.log(r.tag, r.runId)' "$run_file")
[ "$run_tag" = "$tag" ] || { say "refusing: $run_file is for $run_tag, not $tag"; exit 1; }
case "$run_id" in '' | *[!0-9]*) say "refusing: no Linux run id in $run_file"; exit 1 ;; esac

app=$(bun -e 'console.log(require(process.argv[1]).releaseFeed.app)' "$root/apps/desktop/release-config.json")
repository=$(bun -e 'console.log(require(process.argv[1]).repository)' "$root/apps/desktop/release-config.json")
base="https://adea.dev/releases/$app/$tag"
work=$(mktemp -d "${TMPDIR:-/tmp}/linux-formats-XXXX")
trap 'rm -rf "$work"' EXIT
archive="$work/Adea-$tag-linux-x64.tar.zst"
descriptor="$work/daily-linux-x64.json"
curl -fsSL --retry 3 -o "$archive" "$base/$(basename "$archive")"
curl -fsSL --retry 3 -o "$descriptor" "$base/daily-linux-x64.json"
curl -fsSL --retry 3 -o "$work/appimagetool" "$APPIMAGETOOL_URL"
curl -fsSL --retry 3 -o "$work/runtime" "$APPIMAGE_RUNTIME_URL"
chmod 0755 "$work/appimagetool"

# build-linux-formats wants a new output directory and absolute paths throughout.
receipt=$(cd "$root/apps/desktop" && bunx --bun adea-release build-linux-formats \
  "$sha" "$repository" "$run_id" 1 daily "$descriptor" "$archive" \
  "$work/appimagetool" "$work/runtime" "$work/out")
mkdir -p "$output"
cp "$work/out"/*.deb "$work/out"/*.AppImage "$output/"
printf '%s\n' "$receipt" > "$output/build-receipt.json"
deb="$output/Adea-$tag-linux-x64.deb"
image="$output/Adea-$tag-linux-x64.AppImage"
[ -f "$deb" ] && [ -f "$image" ] || { say "refusing: build-linux-formats did not write both packages"; ls -l "$output"; exit 1; }

# Starts <command...> under Xvfb and passes when it is still running after 20 seconds.
stays_up() {
  local log="$work/launch.log" pid
  xvfb-run -a dbus-run-session -- "$@" > "$log" 2>&1 &
  pid=$!
  sleep 20
  if kill -0 "$pid" 2>/dev/null; then
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    return 0
  fi
  say "it exited within 20 seconds:"; tail -n 40 "$log"
  return 1
}

deb_package=$(dpkg-deb --field "$deb" Package)
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$deb" >/dev/null
launcher=$(dpkg -L "$deb_package" | grep -E '/usr/bin/[^/]+$' | head -1)
[ -n "$launcher" ] || { say "refusing: the .deb installed no command in /usr/bin"; exit 1; }
deb_up=false; stays_up "$launcher" && deb_up=true
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq "$deb_package" >/dev/null
chmod 0755 "$image"
image_up=false; stays_up "$image" && image_up=true

sum() { sha256sum "$1" | cut -d' ' -f1; }
printf '{"tag":"%s","sourceSha":"%s","runId":"%s","deb":{"name":"%s","sha256":"%s","installed":true,"stayedUp":%s},"appimage":{"name":"%s","sha256":"%s","stayedUp":%s},"note":"smoke check on a disposable Ubuntu 24.04 VM, not installer qualification"}\n' \
  "$tag" "$sha" "$run_id" "$(basename "$deb")" "$(sum "$deb")" "$deb_up" \
  "$(basename "$image")" "$(sum "$image")" "$image_up" > "$output/smoke.json"
cat "$output/smoke.json"
[ "$deb_up" = true ] && [ "$image_up" = true ] || { say "the smoke check failed"; exit 1; }
