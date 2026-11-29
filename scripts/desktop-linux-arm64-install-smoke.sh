#!/usr/bin/env bash
# Independent disposable VM: test the packages, not the build tree; do not publish.
set -euo pipefail
set +x
[ "$#" -eq 1 ] && [[ "$1" =~ ^(deb|appimage)$ ]] || exit 1
format="$1"
unset CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY DESKTOP_UPDATE_SIGNING_KEY_B64
unset GITLAB_RELEASE_TOKEN GITLAB_EVIDENCE_TOKEN NPM_ID_TOKEN NPM_TOKEN
refuse() { printf '%s\n' "$*" >&2; exit 1; }
[ "${CIRCLECI:-}" = true ] && [ "${CIRCLE_BRANCH:-}" = main ] &&
  [ -z "${CIRCLE_TAG:-}" ] && [[ "${CIRCLE_SHA1:-}" =~ ^[0-9a-f]{40}$ ]] &&
  [[ "${CIRCLE_BUILD_NUM:-}" =~ ^[1-9][0-9]{0,19}$ ]] &&
  [[ "${CIRCLE_WORKFLOW_ID:-}" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] &&
  [ "$(uname -s)/$(uname -m)" = Linux/aarch64 ] && [ "$(id -u)" -ne 0 ] ||
  refuse "Adea install smoke requires untagged protected native ARM64 CircleCI"
if [ "$(git rev-parse HEAD)" != "$CIRCLE_SHA1" ] ||
  ! git merge-base --is-ancestor "$CIRCLE_SHA1" refs/remotes/origin/main; then
  refuse "Smoke checkout does not match the protected source"
fi
# shellcheck source=/dev/null
. /etc/os-release
[ "$ID/$VERSION_ID" = ubuntu/24.04 ] && [ "$(dpkg --print-architecture)" = arm64 ] ||
  refuse "Expected the native Ubuntu 24.04 install host"

candidate=/tmp/adea-linux-arm64-candidate
metadata="$candidate/private-linux-format-build.json"
report=/tmp/adea-linux-arm64-smoke
[ -d "$candidate" ] && [ ! -L "$candidate" ] &&
  [ -f "$metadata" ] && [ ! -L "$metadata" ] && [ "$(stat -c %s "$metadata")" -le 65536 ] &&
  [ ! -e "$report" ] || refuse "Expected only a bounded same-workflow candidate transfer"
version="$(node -p 'require("./apps/desktop/package.json").version')"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "Invalid protected product version"
stem="Adea-v$version-linux-arm64"
deb="$candidate/$stem.deb"
image="$candidate/$stem.AppImage"
jq -e --arg source "$CIRCLE_SHA1" --arg tag "v$version" --arg deb "$stem.deb" \
  --arg image "$stem.AppImage" '
    .schema == "private-linux-package-formats/v1" and .releaseAuthorized == false and
    .appName == "Adea" and .sourceSha == $source and .tag == $tag and .platform == "linux-arm64" and
    (.artifacts | length == 2 and (map(.name) | sort) == ([$deb,$image] | sort) and
      all(.[]; .size > 0 and .size <= 1073741824 and (.sha256 | test("^[0-9a-f]{64}$"))))
  ' "$metadata" >/dev/null || refuse "Workspace receipt does not match this candidate"
for f in "$deb" "$image"; do
  [ -f "$f" ] && [ ! -L "$f" ] || refuse "Candidate file not regular"
  read -r size expected < <(jq -r --arg name "${f##*/}" '.artifacts[]|select(.name==$name)|[.size,.sha256]|@tsv' "$metadata")
  [ "$(stat -c %s "$f")" = "$size" ] &&
    [ "$(sha256sum "$f" | cut -d ' ' -f1)" = "$expected" ] ||
    refuse "Candidate file bytes disagree with receipt"
done

if [ -e /usr/bin/adea-desktop ] ||
  dpkg-query -W -f='${db:Status-Abbrev}' adea-desktop 2>/dev/null | grep -q '^ii'; then
  refuse "The Debian package must start from a clean host"
fi
[ "$(dpkg-deb -f "$deb" Package)" = adea-desktop ] &&
  [ "$(dpkg-deb -f "$deb" Architecture)" = arm64 ] &&
  [ "$(dpkg-deb -f "$deb" Version)" = "$version" ] || refuse "Debian control identity mismatch"

mkdir -- "$report"
sudo apt-get update
sudo apt-get install -y --no-install-recommends xvfb xauth xdotool dbus-x11 gnome-keyring libsecret-tools
package_inventory() {
  dpkg-query -W -f='${db:Status-Abbrev}\t${binary:Package}\t${Version}\n' |
    awk -F '\t' '$1 ~ /^ii/ {print $2 "\t" $3}' | LC_ALL=C sort
}
package_inventory > "$report/before.tsv"
if [ "$format" = deb ]; then
  sudo apt-get install -y --no-install-recommends "$deb"
  [ "$(dpkg-query -W -f='${Status} ${Version}' adea-desktop)" = "install ok installed $version" ]
  launcher=/usr/bin/adea-desktop
else
  # This is a separate VM. Install declared runtime prerequisites, never the Adea .deb.
  depends="$(dpkg-deb -f "$deb" Depends)"
  [ -n "$depends" ] && [ "${#depends}" -lt 4096 ] && [[ "$depends" != *$'\n'* ]]
  sudo apt-get satisfy -y --no-install-recommends "$depends"
  chmod u+x "$image"
  launcher="$image"
fi
package_inventory > "$report/runtime.tsv"
session="$(mktemp -d)"
trap 'rm -rf -- "$session"' EXIT
mkdir -m 700 "$session"/{home,runtime,config,data,cache,tmp}
# The allowlist excludes project credentials, real profiles and CI aliases from the application.
env -i PATH=/usr/bin:/bin LANGUAGE=C.UTF-8 LANG=C.UTF-8 HOME="$session/home" \
  XDG_RUNTIME_DIR="$session/runtime" XDG_CONFIG_HOME="$session/config" \
  XDG_DATA_HOME="$session/data" XDG_CACHE_HOME="$session/cache" TMPDIR="$session/tmp" \
  APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a dbus-run-session -- \
  bash scripts/desktop-linux-arm64-smoke-launch.sh "$launcher" 2>&1 | tee "$report/smoke.log"
if [ "$format" = deb ]; then
  sudo apt-get purge -y adea-desktop
fi
[ ! -e /usr/bin/adea-desktop ]
if dpkg-query -W -f='${db:Status-Abbrev}' adea-desktop 2>/dev/null | grep -q '^ii'; then
  refuse "The candidate left an installed Debian package"
fi
jq --arg format "$format" --arg job "$CIRCLE_BUILD_NUM" --arg workflow "$CIRCLE_WORKFLOW_ID" '
  {schema:"private-adea-linux-install-smoke/v1", releaseAuthorized:false, sourceSha, tag, platform,
   artifact: (.artifacts[] | select(.name | endswith(if $format == "deb" then ".deb" else ".AppImage" end))),
   jobNumber:$job, workflowId:$workflow, visibleWindow:true, rendererBridge:true,
   mode:(if $format == "deb" then "fresh-apt-install-launch-purge" else "extract-and-run-with-declared-runtime-prerequisites" end),
   appImageFuseVerified:false, upgradeVerified:false}
' "$metadata" > "$report/install-smoke.json"
