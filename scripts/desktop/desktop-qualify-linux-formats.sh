#!/usr/bin/env bash
# Qualifies a release tag's Linux x64 .deb, AppImage and `adea` CLI from the release feed
# (adea#290, adea#36, adea#17).
#
#   scripts/desktop/desktop-qualify-linux-formats.sh <tag> <evidence-dir>
#
# For each format it downloads the exact published file, checks its size and SHA-256 against the
# tag's release.json, checks the package's own version, then launches the app from it on the
# current X display (xvfb-run in CI) with a fresh HOME and XDG profile, offline when the host
# allows a private network namespace. It passes when the Adea window appears and the app's local
# renderer serves the Adea document. It then stops the app.
#
# The .deb is installed with dpkg when this runs as root (CI containers and disposable VMs) and
# removed afterwards; otherwise it is unpacked with dpkg-deb -x and launched from there, and the
# receipt says so. The AppImage is extracted (--appimage-extract) because CI containers have no
# FUSE; native FUSE launch stays a device check.
#
# The CLI is installed the way users install it: the checked-in scripts/install.sh with
# ADEA_INSTALL=cli and ADEA_VERSION=<tag>, into the fresh profile. It passes when `adea --version`
# is the tag's version and `adea serve`, signed out, reports itself running in `adea status --json`.
#
# On success it writes <evidence-dir>/qualified-linux-x64-deb.json,
# qualified-linux-x64-appimage.json and qualified-linux-x64-cli.json, which the Daily gate
# (apps/desktop/scripts/daily-gate.mjs) requires. A format that fails writes no receipt and the
# script exits 1.
#
# ADEA_RELEASE_URL overrides the feed (default https://adea.dev/releases/adea).
set -euo pipefail
tag=${1:?usage: desktop-qualify-linux-formats.sh <tag> <evidence-dir>}
evidence=${2:?usage: desktop-qualify-linux-formats.sh <tag> <evidence-dir>}
[[ "$tag" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "not a release tag: $tag"; exit 2; }
version=${BASH_REMATCH[1]}
base=${ADEA_RELEASE_URL:-https://adea.dev/releases/adea}/$tag
[ -n "${DISPLAY:-}" ] || { echo "refusing: no X display (run under xvfb-run)"; exit 2; }
for tool in curl jq sha256sum dpkg-deb; do
  command -v "$tool" >/dev/null || { echo "refusing: $tool is missing"; exit 2; }
done

work=$(mktemp -d "${TMPDIR:-/tmp}/adea-linux-formats.XXXXXXXX")
installed_deb=""
cleanup() {
  if [ -n "$installed_deb" ]; then dpkg -r adea-desktop >/dev/null 2>&1 || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$evidence"
rm -f -- "$evidence/qualified-linux-x64-deb.json" "$evidence/qualified-linux-x64-appimage.json" \
  "$evidence/qualified-linux-x64-cli.json"
here=$(cd "$(dirname "$0")" && pwd)

curl -fsS --retry 3 -o "$work/release.json" "$base/release.json"
[ "$(jq -r .tag "$work/release.json")" = "$tag" ] || { echo "release.json does not describe $tag"; exit 1; }

# Downloads one published file and checks it against release.json. Prints its SHA-256.
fetch() { # <name>
  local name=$1 size sha
  size=$(jq -r --arg n "$name" '.assets[] | select(.name == $n) | .size' "$work/release.json")
  sha=$(jq -r --arg n "$name" '.assets[] | select(.name == $n) | .sha256' "$work/release.json")
  [ -n "$size" ] && [ -n "$sha" ] || { echo "$name is not on release $tag" >&2; return 1; }
  curl -fsSL --retry 3 -o "$work/$name" "$base/$name"
  [ "$(stat -c %s "$work/$name")" = "$size" ] || { echo "$name: size differs from release.json" >&2; return 1; }
  echo "$sha  $work/$name" | sha256sum -c --status - || { echo "$name: SHA-256 differs from release.json" >&2; return 1; }
  printf '%s' "$sha"
}

# A private network namespace with only loopback, when the host allows one (root or user
# namespaces). Otherwise the launch runs with the host network and the receipt says offline=false.
offline=false
if unshare -n -r true 2>/dev/null; then offline=true; fi

# Launches <command...> with a fresh profile and waits for the window and the renderer.
launch() { # <label> <command...>
  local label=$1 && shift
  local home="$work/profile-$label" port=$((20000 + RANDOM % 20000)) log="$work/$label.log"
  mkdir -p "$home"/{home,data,config,cache,state,run}
  chmod 700 "$home/run"
  cat > "$work/launch-$label.sh" <<EOF
#!/usr/bin/env bash
set -u
if [ "$offline" = true ]; then ip link set lo up 2>/dev/null || true; fi
export HOME='$home/home' XDG_DATA_HOME='$home/data' XDG_CONFIG_HOME='$home/config' \
  XDG_CACHE_HOME='$home/cache' XDG_STATE_HOME='$home/state' XDG_RUNTIME_DIR='$home/run' \
  ADEA_SHELL_PORT='$port'
"\$@" > '$log' 2>&1 &
app=\$!
window=false renderer=false
for _ in \$(seq 1 90); do
  sleep 1
  kill -0 "\$app" 2>/dev/null || break
  if [ "\$window" = false ] && command -v xwininfo >/dev/null &&
    xwininfo -root -tree 2>/dev/null | grep -q '"ADEA": ("Adea"'; then window=true; fi
  if [ "\$renderer" = false ] && curl -fsS -m 5 "http://127.0.0.1:$port/" 2>/dev/null | grep -qi '<html'; then
    renderer=true
  fi
  if [ "\$renderer" = true ] && { [ "\$window" = true ] || ! command -v xwininfo >/dev/null; }; then break; fi
done
alive=false; kill -0 "\$app" 2>/dev/null && alive=true
pkill -TERM -P "\$app" 2>/dev/null; kill -TERM "\$app" 2>/dev/null
for _ in \$(seq 1 10); do kill -0 "\$app" 2>/dev/null || break; sleep 1; done
kill -KILL "\$app" 2>/dev/null; pkill -KILL -P "\$app" 2>/dev/null
printf '%s %s %s\n' "\$alive" "\$window" "\$renderer"
EOF
  chmod +x "$work/launch-$label.sh"
  local result
  if [ "$offline" = true ]; then
    result=$(unshare -n -r "$work/launch-$label.sh" "$@" | tail -1)
  else
    result=$("$work/launch-$label.sh" "$@" | tail -1)
  fi
  read -r alive window renderer <<<"$result"
  echo "$label: alive=$alive window=$window renderer=$renderer offline=$offline"
  if [ "$alive" != true ] || [ "$renderer" != true ] ||
    { command -v xwininfo >/dev/null && [ "$window" != true ]; }; then
    echo "$label: the app did not come up; its log:"
    tail -40 "$log" || true
    return 1
  fi
  launched_window=$window
}

receipt() { # <format> <name> <sha256> <mode>
  jq -n --arg tag "$tag" --arg format "$1" --arg name "$2" --arg sha "$3" --arg mode "$4" \
    --argjson offline "$offline" --argjson window "$launched_window" \
    --arg run "${CI_PIPELINE_ID:-0}" \
    '{tag: $tag, platform: "linux-x64", format: $format, asset: $name, sha256: $sha, mode: $mode,
      offline: $offline, window: $window, renderer: true, passed: true, runId: $run}' \
    > "$evidence/qualified-linux-x64-$1.json"
  echo "qualified $2 ($4)"
}

status=0

# .deb
deb="Adea-$tag-linux-x64.deb"
if deb_sha=$(fetch "$deb"); then
  if [ "$(dpkg-deb -f "$work/$deb" Package)" != adea-desktop ] ||
    [ "$(dpkg-deb -f "$work/$deb" Version)" != "$version" ] ||
    [ "$(dpkg-deb -f "$work/$deb" Architecture)" != amd64 ]; then
    echo "$deb: package identity is not adea-desktop $version amd64"
    status=1
  elif [ "$(id -u)" = 0 ] && command -v dpkg >/dev/null && ! dpkg -s adea-desktop >/dev/null 2>&1; then
    if dpkg -i "$work/$deb" >"$work/dpkg.log" 2>&1; then
      installed_deb=1
      if [ "$(dpkg-query -W -f '${Version}' adea-desktop)" = "$version" ] &&
        launch deb /usr/bin/adea-desktop; then
        receipt deb "$deb" "$deb_sha" installed
      else status=1; fi
      dpkg -r adea-desktop >/dev/null 2>&1 && installed_deb="" || { echo "$deb: dpkg -r failed"; status=1; }
    else
      echo "$deb: dpkg -i failed:"; tail -20 "$work/dpkg.log"; status=1
    fi
  else
    dpkg-deb -x "$work/$deb" "$work/deb-root"
    if ADEA_LINUX_PACKAGE_FORMAT=deb launch deb "$work/deb-root/usr/lib/adea-desktop/bin/launcher"; then
      receipt deb "$deb" "$deb_sha" unpacked
    else status=1; fi
  fi
else
  status=1
fi

# AppImage
appimage="Adea-$tag-linux-x64.AppImage"
if appimage_sha=$(fetch "$appimage"); then
  chmod +x "$work/$appimage"
  if (cd "$work" && "./$appimage" --appimage-extract >/dev/null 2>&1) &&
    [ "$(jq -r .version "$work/squashfs-root/usr/lib/adea-desktop/Resources/version.json")" = "$version" ]; then
    if launch appimage "$work/squashfs-root/AppRun"; then
      receipt appimage "$appimage" "$appimage_sha" extracted
    else status=1; fi
  else
    echo "$appimage: could not extract it, or its version.json is not $version"
    status=1
  fi
else
  status=1
fi

# CLI, through the one-command installer
cli="adea-cli-$tag-linux-x64.tar.gz"
if cli_sha=$(fetch "$cli"); then
  root="$work/profile-cli"
  mkdir -p "$root"/{home,data,config,state,cache}
  cli_env=(HOME="$root/home" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config"
    XDG_STATE_HOME="$root/state" XDG_CACHE_HOME="$root/cache" ADEA_SECRET_STORE=file)
  adea="$root/home/.local/bin/adea"
  cli_port=$((20000 + RANDOM % 20000))
  if env "${cli_env[@]}" ADEA_INSTALL=cli ADEA_VERSION="$tag" ADEA_RELEASE_URL="${base%/"$tag"}" \
    sh "$here/install.sh" >"$work/cli-install.log" 2>&1 &&
    [ "$(env "${cli_env[@]}" "$adea" --version)" = "$version" ]; then
    env "${cli_env[@]}" "$adea" serve --port "$cli_port" >"$work/cli-serve.log" 2>&1 &
    serve=$!
    serving=false
    for _ in $(seq 1 30); do
      sleep 1
      kill -0 "$serve" 2>/dev/null || break
      if env "${cli_env[@]}" "$adea" status --json 2>/dev/null |
        jq -e '.serve | startswith("running")' >/dev/null; then serving=true; break; fi
    done
    kill -TERM "$serve" 2>/dev/null; wait "$serve" 2>/dev/null || true
    echo "cli: version=$version serve=$serving"
    if [ "$serving" = true ]; then
      # Online (the installer downloads the release), and no window or renderer: serve is the check.
      jq -n --arg tag "$tag" --arg name "$cli" --arg sha "$cli_sha" --arg run "${CI_PIPELINE_ID:-0}" \
        '{tag: $tag, platform: "linux-x64", format: "cli", asset: $name, sha256: $sha,
          mode: "installer", offline: false, serve: true, passed: true, runId: $run}' \
        > "$evidence/qualified-linux-x64-cli.json"
      echo "qualified $cli (installer)"
    else
      echo "cli: adea serve did not report running; its log:"; tail -20 "$work/cli-serve.log"; status=1
    fi
  else
    echo "cli: install.sh failed or adea --version is not $version:"; tail -20 "$work/cli-install.log"
    status=1
  fi
else
  status=1
fi

exit "$status"
