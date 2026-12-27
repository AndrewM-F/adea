#!/bin/sh
# Installs Adea Desktop, or Adea Server (the headless `adea` command), from an Adea
# release on adea.dev on macOS or Linux. Needs only sh, tar, sha256sum or shasum, and curl
# or wget. Ported from T3 Code's installer (MIT, https://github.com/pingdotgg/t3code).
#
#   curl -fsSL https://adea.dev/install.sh | sh
#   curl -fsSL https://adea.dev/install.sh | ADEA_INSTALL=server sh
#
# Environment:
#   ADEA_INSTALL            what to install: desktop (Adea Desktop) or server (Adea Server)
#                           (default: desktop; cli, the old name for server, still works)
#   ADEA_CHANNEL            release to follow: stable or daily (default: stable,
#                           or daily while no Stable release exists yet)
#   ADEA_VERSION            exact release, such as v0.112.0 (overrides ADEA_CHANNEL)
#   ADEA_INSTALL_DIR        macOS only: where Adea.app goes
#                           (default: /Applications, or ~/Applications if it is not writable)
#   ADEA_NO_LAUNCH          macOS only: set to 1 to skip opening Adea after installing
#   ADEA_PROFILE            macOS only: install a second copy (a past release, for a test) beside
#                           your own Adea, in ~/Applications/Adea-<profile> unless ADEA_INSTALL_DIR
#                           says otherwise. It is never opened; the installer prints the command
#                           that runs it on its own data, Herdr Core session and keychain entries.
#   ADEA_RELEASE_URL        where releases are published (default: https://adea.dev/releases/adea)
#   ADEA_CLI_HOME           server only: where Adea Server releases are unpacked
#                           (default: ${XDG_DATA_HOME:-~/.local/share}/adea-cli-releases)
#   ADEA_BIN_DIR            server only: the PATH directory that gets the adea link
#                           (default: ~/.local/bin)
#
# Each release publishes one Adea Desktop build per platform: macOS on Apple silicon and
# Intel (the DMG's Adea.app) and Linux on x64 and ARM64 (the Setup tar.gz installer), plus the
# qualified Adea Server archive (adea-cli-<tag>-<platform>.tar.gz). Each release
# folder <tag>/ holds its files and a release.json that lists their SHA-256
# digests; channels/<channel>.json is a copy of the newest release.json on that
# channel. The download is checked against the digest the release lists.
set -eu

release_url="${ADEA_RELEASE_URL:-https://adea.dev/releases/adea}"
release_url="${release_url%/}"
# A release served over https is never fetched over plain http, even when redirected there.
case "$release_url" in https://*) redirects='=https' ;; *) redirects='=http,https' ;; esac

fail() {
  printf '\nadea install: %s\n' "$1" >&2
  exit 1
}

# ANSI stays on stderr, so `curl ... | sh` still gets progress.
interactive=false
if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then interactive=true; fi
reset= bold= muted= accent= green=
if "$interactive" && [ -z "${NO_COLOR:-}" ]; then
  reset="$(printf '\033[0m')"; bold="$(printf '\033[1m')"
  muted="$(printf '\033[2m')"; accent="$(printf '\033[94m')"; green="$(printf '\033[32m')"
fi
step() {
  if "$interactive"; then printf '\r\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else printf '  %s\n' "$1" >&2; fi
}
product="${ADEA_INSTALL:-desktop}"
case "$product" in
  desktop) title="Desktop installer"; label="Adea Desktop" ;;
  server | cli) product=server; title="Server installer"; label="Adea Server" ;;
  *) fail "ADEA_INSTALL must be desktop or server" ;;
esac
if "$interactive"; then
  printf '\n  %sAdea%s  %s%s%s\n\n' "$bold" "$reset" "$muted" "$title" "$reset" >&2
fi
step "Finding your release..."

# Exit 44 on a 404 so callers can tell "no such release" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    status="$(curl -sSL --proto-redir "$redirects" -H "Accept: ${3:-*/*}" -H 'User-Agent: adea-install' -w '%{http_code}' "$1" -o "$2")" || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "$1" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q --server-response --header="Accept: ${3:-*/*}" --header='User-Agent: adea-install' "$1" -O "$2" 2>"$2.headers" && rm -f "$2.headers" && return 0
    if grep -q ' 404 ' "$2.headers" 2>/dev/null; then rm -f "$2.headers"; return 44; fi
    cat "$2.headers" >&2; rm -f "$2.headers"; return 1
  else
    fail "curl or wget is required"
  fi
}

mb() {
  tenths=$((($1 * 10 + 524288) / 1048576))
  printf '%s.%s' "$((tenths / 10))" "$((tenths % 10))"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto-redir "$redirects" -D "$2.headers" "$1" -o "$2" 2>"$2.errors" &
  else
    wget -q --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
  previous=-1
  cr="$(printf '\r')"
  while kill -0 "$download_pid" 2>/dev/null; do
    bytes=0; total=0
    if [ -f "$2" ]; then bytes="$(wc -c < "$2")"; fi
    if [ -f "$2.headers" ]; then
      while read -r key value; do
        case "$key" in
          HTTP/*) total=0 ;;
          [Cc]ontent-[Ll]ength:) total="${value%"$cr"}" ;;
        esac
      done < "$2.headers"
    fi
    case "$total" in ''|*[!0-9]*) total=0 ;; esac
    if [ "$bytes" -ne "$previous" ]; then
      if [ "$total" -gt 0 ]; then
        percent=$((bytes * 100 / total)); [ "$percent" -le 100 ] || percent=100
        filled=$((percent * 32 / 100)); bar=; rest=; n=0
        while [ "$n" -lt 32 ]; do
          if [ "$n" -lt "$filled" ]; then bar="${bar}■"; else rest="${rest}·"; fi
          n=$((n + 1))
        done
        printf '\r\033[2K  %s%s%s%s%s %3d%%  %s%s / %s MB%s' "$accent" "$bar" "$reset$muted" "$rest" "$reset" "$percent" "$muted" "$(mb "$bytes")" "$(mb "$total")" "$reset" >&2
      else
        printf '\r\033[2K  %sDownloading%s  %s MB' "$muted" "$reset" "$(mb "$bytes")" >&2
      fi
      previous="$bytes"
    fi
    sleep 0.1
  done
  result=0; wait "$download_pid" || result=$?
  download_pid=
  if [ "$result" -ne 0 ]; then
    printf '\n' >&2
    if [ -f "$2.errors" ]; then cat "$2.errors" >&2; else cat "$2.headers" >&2; fi
    return "$result"
  fi
  size="$(mb "$(wc -c < "$2")")"
  printf '\r\033[2K  %s■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■%s 100%%  %s%s / %s MB%s\n' "$accent" "$reset" "$muted" "$size" "$size" "$reset" >&2
  rm -f "$2.headers" "$2.errors"
}

# The release matrix ships macOS and Linux on ARM64 and x64; Windows uses install.ps1.
os="$(uname -s)"
machine="$(uname -m)"
case "$os" in
  Darwin)
    case "$machine" in
      arm64 | aarch64) platform="macos-arm64"; build="macos-arm64.dmg" ;;
      x86_64)
        platform="macos-x64"; build="macos-x64.dmg"
        # A shell running under Rosetta reports x86_64 on an Apple silicon Mac, which gets its own build.
        if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then
          platform="macos-arm64"; build="macos-arm64.dmg"
        fi
        ;;
      *) fail "Adea for macOS is built for Apple silicon and Intel; there is no ${machine} build" ;;
    esac
    ;;
  Linux)
    case "$machine" in
      x86_64 | amd64) platform="linux-x64"; build="linux-x64-Setup.tar.gz" ;;
      aarch64 | arm64) platform="linux-arm64"; build="linux-arm64-Setup.tar.gz" ;;
      *) fail "Adea for Linux is built for x64 and ARM64; there is no ${machine} build" ;;
    esac
    ;;
  *) fail "unsupported operating system ${os}; on Windows run: irm https://adea.dev/install.ps1 | iex" ;;
esac
# A profile keeps a side-by-side copy off the default install's data (desktop-profile.ts): the
# same name rules, so a name the app would refuse is refused here before anything is installed.
profile="${ADEA_PROFILE:-}"
if [ -n "$profile" ]; then
  [ "$product" = desktop ] || fail "ADEA_PROFILE installs Adea Desktop only"
  [ "$os" = Darwin ] || fail "ADEA_PROFILE is for macOS only"
  case "$profile" in
    -* | *[!a-z0-9-]*) fail "ADEA_PROFILE must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit" ;;
    default | adea | dev-runtime | pi-device | local-content) fail "ADEA_PROFILE=${profile} is reserved" ;;
  esac
  [ "${#profile}" -le 32 ] || fail "ADEA_PROFILE must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit"
  if expr "$profile" : 'd[0-9a-f]\{12\}$' >/dev/null; then fail "ADEA_PROFILE=${profile} is reserved"; fi
fi
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

staging="$(mktemp -d "${TMPDIR:-/tmp}/adea-install-XXXXXX")"
download_pid=
mount=
trap '[ -z "$download_pid" ] || { kill "$download_pid" 2>/dev/null || true; wait "$download_pid" 2>/dev/null || true; }; [ -z "$mount" ] || hdiutil detach -quiet "$mount" 2>/dev/null || true; rm -rf "$staging"' EXIT
trap 'printf "\n" >&2; exit 130' INT
trap 'printf "\n" >&2; exit 143' TERM

# One key per line, whether or not the API pretty-prints its JSON.
json_lines() { tr ',{}[' '\n\n\n\n' < "$1"; }

# The tag of the most recently published release in the ledger (index.json), or nothing.
newest_published() {
  json_lines "$1" | awk '
    /^ *"tag": *"/ { tag = $0; sub(/^ *"tag": *"/, "", tag); sub(/".*$/, "", tag) }
    /^ *"publishedAt": *"/ {
      at = $0; sub(/^ *"publishedAt": *"/, "", at); sub(/".*$/, "", at)
      if (tag != "" && at > best) { best = at; newest = tag }
      tag = ""
    }
    END { print newest }
  ' | sed -n '/^v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\(-dev\.[0-9][0-9]*\)\{0,1\}$/p'
}

channel="${ADEA_CHANNEL:-stable}"
version="${ADEA_VERSION:-}"
release="${staging}/release.json"
fetch_status=0
if [ -n "$version" ]; then
  case "$version" in v*) ;; *) version="v${version}" ;; esac
  case "$version" in */* | *..*) fail "ADEA_VERSION must be a release tag such as v0.112.0" ;; esac
  fetch "${release_url}/${version}/release.json" "$release" application/json || fetch_status=$?
  [ "$fetch_status" -ne 44 ] || fail "there is no Adea release ${version}"
  [ "$fetch_status" -eq 0 ] || fail "could not look up release ${version}"
else
  case "$channel" in
    stable) name="Stable" ;;
    daily) name="Daily" ;;
    *) fail "ADEA_CHANNEL must be stable or daily" ;;
  esac
  # The release scripts write the channel pointer last, after every file is uploaded.
  fetch "${release_url}/channels/${channel}.json" "$release" application/json || fetch_status=$?
  if [ "$fetch_status" -eq 44 ] && [ -z "${ADEA_CHANNEL:-}" ]; then
    # Before the first Stable, a plain install takes the Daily, which passed its own channel's
    # gate. A channel asked for by name is never swapped for another.
    fetch_status=0
    fetch "${release_url}/channels/daily.json" "$release" application/json || fetch_status=$?
    if [ "$fetch_status" -eq 0 ]; then
      name="Daily"
      if "$interactive"; then printf '\r\033[2K' >&2; fi
      printf '  There is no Stable release yet, so this installs the newest Daily.\n' >&2
    fi
  fi
  if [ "$fetch_status" -eq 44 ]; then
    # A build becomes the channel's only once it passes that channel's gate, so a missing pointer
    # is never filled in from the ledger; the newest published build is named for ADEA_VERSION.
    newest=
    if fetch "${release_url}/index.json" "${staging}/index.json" application/json 2>/dev/null; then
      newest="$(newest_published "${staging}/index.json")"
    fi
    if [ -n "$newest" ]; then
      fail "there is no ${name} release yet; the newest published build is ${newest}: set ADEA_VERSION=${newest}"
    fi
    fail "there is no ${name} release yet; set ADEA_VERSION"
  fi
  [ "$fetch_status" -eq 0 ] || fail "could not find the latest ${name} release"
fi
tag="$(json_lines "$release" | sed -n 's/^ *"tag": *"\([^"]*\)" *$/\1/p' | head -n 1)"
case "$tag" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) fail "the release lookup returned no tag; check the release manifest or set ADEA_VERSION to an exact published release" ;;
esac
case "$tag" in */* | *..*) fail "the release lookup returned no tag" ;; esac
if [ -n "$version" ] && [ "$tag" != "$version" ]; then
  fail "release manifest for ${version} names ${tag}; refusing to install a different release"
fi
if [ "$product" = server ]; then
  # The Adea Server archive holds one directory named after it: <root>/bin/adea runs it.
  build="${platform} Adea Server"
  root="adea-cli-${tag}-${platform}"
  asset="${root}.tar.gz"
else
  asset="Adea-${tag}-${build}"
fi
# Each asset object lists its name, size and sha256.
expected="$(json_lines "$release" | awk -v name="\"${asset}\"" '
  /^ *"name":/ { found = (index($0, name) > 0); next }
  found && /^ *"sha256":/ { sub(/^ *"sha256": *"/, ""); sub(/".*$/, ""); print; exit }
')"
case "$expected" in
  *[!0-9a-f]* | '') fail "release ${tag} has no ${build} build with a published checksum" ;;
esac
[ "${#expected}" -eq 64 ] || fail "release ${tag} has no ${build} build with a published checksum"

if "$interactive"; then printf '\r\033[2K' >&2; fi
printf '  %sInstalling%s %s %s%s%s\n\n' "$muted" "$reset" "$label" "$bold" "$tag" "$reset" >&2
step "Downloading..."
download "${release_url}/${tag}/${asset}" "${staging}/${asset}" || fail "could not download ${asset}"

step "Verifying the download..."
actual="$(checksum "${staging}/${asset}")"
[ "$actual" = "$expected" ] || fail "checksum mismatch for ${asset}"

case "$build" in
  *Server)
    step "Unpacking Adea Server..."
    tar -xzf "${staging}/${asset}" -C "$staging"
    [ -x "${staging}/${root}/bin/adea" ] || fail "${asset} has no adea launcher"
    reported="$("${staging}/${root}/bin/adea" --version 2>/dev/null)" || reported=
    [ "$reported" = "${tag#v}" ] || fail "the Adea Server in ${asset} does not run on this machine"
    releases="${ADEA_CLI_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/adea-cli-releases}"
    bin_dir="${ADEA_BIN_DIR:-$HOME/.local/bin}"
    mkdir -p "$releases" "$bin_dir"
    if [ -e "${bin_dir}/adea" ] && [ ! -L "${bin_dir}/adea" ]; then
      fail "${bin_dir}/adea exists and is not a link this installer made"
    fi
    # Move the verified tree in under a temporary name, then rename it into
    # place, so a release directory is either absent or complete.
    rm -rf "${releases}/.${root}.new"
    mv "${staging}/${root}" "${releases}/.${root}.new"
    rm -rf "${releases:?}/${root}"
    mv "${releases}/.${root}.new" "${releases}/${root}"
    previous=
    if [ -L "${bin_dir}/adea" ]; then previous="$(readlink "${bin_dir}/adea")"; fi
    # Switch the PATH link in one rename; a running adea serve keeps its own files.
    ln -s "${releases}/${root}/bin/adea" "${bin_dir}/.adea.new"
    mv -f "${bin_dir}/.adea.new" "${bin_dir}/adea"
    # Keep the release just replaced (a service may still run it) and drop older ones.
    for old in "${releases}"/adea-cli-*; do
      [ -d "$old" ] || continue
      case "$old" in "${releases}/${root}") continue ;; esac
      case "$previous" in "${old}/bin/adea") continue ;; esac
      rm -rf "$old"
    done
    if "$interactive"; then printf '\r\033[2K' >&2; fi
    printf '  %sInstalled Adea Server %s%s at %s\n\n' "$green" "$tag" "$reset" "${bin_dir}/adea" >&2
    case ":${PATH}:" in
      *":${bin_dir}:"*) printf '  Next: %sadea login%s, then %sadea serve%s.\n\n' "$bold" "$reset" "$bold" "$reset" ;;
      *) printf '  %s is not on your PATH yet. Add it, for example:\n\n    export PATH="%s:$PATH"\n\n  then run %sadea login%s.\n\n' "$bin_dir" "$bin_dir" "$bold" "$reset" ;;
    esac
    ;;
  *.dmg)
    step "Copying Adea.app..."
    target="${ADEA_INSTALL_DIR:-/Applications}"
    if [ -n "$profile" ]; then target="${ADEA_INSTALL_DIR:-$HOME/Applications/Adea-${profile}}"
    elif [ -z "${ADEA_INSTALL_DIR:-}" ] && [ ! -w "$target" ]; then target="$HOME/Applications"; fi
    mkdir -p "$target"
    mount="${staging}/mount"
    mkdir "$mount"
    hdiutil attach -quiet -readonly -nobrowse -mountpoint "$mount" "${staging}/${asset}" || fail "could not open the disk image"
    # Copy beside the installed app first, so a failed copy leaves that one in place.
    rm -rf "${target}/.Adea.app.new"
    if ! ditto "${mount}/Adea.app" "${target}/.Adea.app.new"; then
      rm -rf "${target}/.Adea.app.new"
      fail "could not copy Adea.app to ${target}"
    fi
    rm -rf "${target}/.Adea.app.old"
    if [ -e "${target}/Adea.app" ]; then mv "${target}/Adea.app" "${target}/.Adea.app.old"; fi
    if ! mv "${target}/.Adea.app.new" "${target}/Adea.app"; then
      if [ -e "${target}/.Adea.app.old" ]; then mv "${target}/.Adea.app.old" "${target}/Adea.app"; fi
      rm -rf "${target}/.Adea.app.new"
      fail "could not put Adea.app in ${target}"
    fi
    rm -rf "${target}/.Adea.app.old"
    hdiutil detach -quiet "$mount" || true
    mount=
    if "$interactive"; then printf '\r\033[2K' >&2; fi
    printf '  %sInstalled Adea Desktop %s%s in %s\n\n' "$green" "$tag" "$reset" "$target" >&2
    # The app finishes unpacking itself on its first launch.
    if [ -n "$profile" ]; then
      # Opening it would share the default install's data: it shares its bundle id, so only the
      # environment keeps it apart (docs/guides/packaged-desktop-acceptance-runbook.md).
      printf '  Run it beside your own Adea, on its own data:\n\n    ADEA_PROFILE=%s ADEA_DATA_DIR="$HOME/Library/Application Support/Adea-%s" ADEA_SHELL_PORT=4790 "%s/Adea.app/Contents/MacOS/launcher"\n\n' "$profile" "$profile" "$target"
    elif [ "${ADEA_NO_LAUNCH:-}" = 1 ]; then
      printf '  Open %sAdea%s from %s to finish setting it up.\n\n' "$bold" "$reset" "$target"
    else
      open "${target}/Adea.app" || printf '  Open %sAdea%s from %s to finish setting it up.\n\n' "$bold" "$reset" "$target"
    fi
    ;;
  *)
    step "Extracting the installer..."
    tar -xzf "${staging}/${asset}" -C "$staging"
    [ -x "${staging}/installer" ] || fail "${asset} has no installer"
    step "Running the installer..."
    if "$interactive"; then printf '\r\033[2K' >&2; fi
    # The installer places Adea under ${XDG_DATA_HOME:-~/.local/share}/dev.adea.desktop and opens it.
    (cd "$staging" && ./installer) || fail "the Adea installer did not finish"
    printf '  %sInstalled Adea Desktop %s%s\n\n' "$green" "$tag" "$reset" >&2
    ;;
esac
