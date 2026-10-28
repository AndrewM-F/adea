#!/bin/sh
# Installs the Adea desktop app from a GitHub Release on macOS or Linux. Needs
# only sh, tar, sha256sum or shasum, and curl or wget. Ported from T3 Code's
# installer (MIT, https://github.com/pingdotgg/t3code).
#
#   curl -fsSL https://adea.dev/install.sh | sh
#
# Environment:
#   ADEA_CHANNEL            release to follow: stable or daily (default: stable)
#   ADEA_VERSION            exact release, such as v2026.10.28 (overrides ADEA_CHANNEL)
#   ADEA_INSTALL_DIR        macOS only: where Adea.app goes
#                           (default: /Applications, or ~/Applications if it is not writable)
#   ADEA_NO_LAUNCH          macOS only: set to 1 to skip opening Adea after installing
#   ADEA_RELEASE_API_URL    GitHub API for the repository (default: api.github.com)
#   ADEA_RELEASE_BASE_URL   mirror for releases/download (default: GitHub)
#
# Each release publishes one build per platform: macOS Apple silicon (the
# DMG's Adea.app) and Linux x64 (the Setup tar.gz installer). The download is
# checked against the SHA-256 digest GitHub records for the release asset.
set -eu

repo="adea-ai/adea"
api_url="${ADEA_RELEASE_API_URL:-https://api.github.com/repos/${repo}}"
base_url="${ADEA_RELEASE_BASE_URL:-https://github.com/${repo}/releases/download}"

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
if "$interactive"; then
  printf '\n  %sAdea%s  %sdesktop installer%s\n\n' "$bold" "$reset" "$muted" "$reset" >&2
fi
step "Finding your release..."

# Exit 44 on a 404 so callers can tell "no such release" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    status="$(curl -sSL -H "Accept: ${3:-*/*}" -H 'User-Agent: adea-install' -w '%{http_code}' "$1" -o "$2")" || return 1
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
    curl -fsSL -D "$2.headers" "$1" -o "$2" 2>"$2.errors" &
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

# The release matrix ships macOS ARM64 and Linux x64; Windows uses install.ps1.
os="$(uname -s)"
machine="$(uname -m)"
case "$os" in
  Darwin)
    case "$machine" in
      arm64 | aarch64) build="macos-arm64.dmg" ;;
      *) fail "Adea for macOS needs an Apple silicon Mac; there is no Intel build" ;;
    esac
    ;;
  Linux)
    case "$machine" in
      x86_64 | amd64) build="linux-x64-Setup.tar.gz" ;;
      *) fail "Adea for Linux is built for x64 only; there is no ${machine} build" ;;
    esac
    ;;
  *) fail "unsupported operating system ${os}; on Windows run: irm https://adea.dev/install.ps1 | iex" ;;
esac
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
# Calendar tags such as v2026.10.28; source versions such as v0.108.0 are not app releases.
plain_tag='v[0-9][0-9][0-9][0-9]\.[0-9][0-9]*\.[0-9][0-9]*'

channel="${ADEA_CHANNEL:-stable}"
version="${ADEA_VERSION:-}"
release="${staging}/release.json"
if [ -n "$version" ]; then
  case "$version" in v*) ;; *) version="v${version}" ;; esac
  fetch_status=0
  fetch "${api_url}/releases/tags/${version}" "$release" application/vnd.github+json || fetch_status=$?
  [ "$fetch_status" -ne 44 ] || fail "there is no Adea release ${version}"
  [ "$fetch_status" -eq 0 ] || fail "could not look up release ${version}"
else
  case "$channel" in
    stable)
      # The promoter marks only a qualified all-platform daily as Latest.
      fetch "${api_url}/releases/latest" "$release" application/vnd.github+json || fail "could not find the latest Stable release"
      ;;
    daily)
      # Dailies carry plain calendar tags; per-commit -dev.N builds are macOS-only.
      index="${staging}/releases.json"
      fetch "${api_url}/releases?per_page=50" "$index" application/vnd.github+json || fail "could not list Adea releases"
      version="$(json_lines "$index" | sed -n "s/^ *\"tag_name\": *\"\(${plain_tag}\)\" *\$/\1/p" | head -n 1)"
      [ -n "$version" ] || fail "could not find a Daily release; set ADEA_VERSION"
      fetch "${api_url}/releases/tags/${version}" "$release" application/vnd.github+json || fail "could not look up release ${version}"
      ;;
    *) fail "ADEA_CHANNEL must be stable or daily" ;;
  esac
fi
tag="$(json_lines "$release" | sed -n 's/^ *"tag_name": *"\([^"]*\)" *$/\1/p' | head -n 1)"
[ -n "$tag" ] || fail "the release lookup returned no tag"
asset="Adea-${tag}-${build}"
# The asset's own object holds its name and digest; the uploader object has neither.
expected="$(json_lines "$release" | awk -v name="\"${asset}\"" '
  /^ *"name":/ { found = (index($0, name) > 0); next }
  found && /^ *"digest":/ { sub(/^ *"digest": *"sha256:/, ""); sub(/".*$/, ""); print; exit }
')"
[ -n "$expected" ] || fail "release ${tag} has no ${build} build with a published checksum"

if "$interactive"; then printf '\r\033[2K' >&2; fi
printf '  %sInstalling%s Adea %s%s%s\n\n' "$muted" "$reset" "$bold" "$tag" "$reset" >&2
step "Downloading..."
download "${base_url}/${tag}/${asset}" "${staging}/${asset}" || fail "could not download ${asset}"

step "Verifying the download..."
actual="$(checksum "${staging}/${asset}")"
[ "$actual" = "$expected" ] || fail "checksum mismatch for ${asset}"

case "$build" in
  *.dmg)
    step "Copying Adea.app..."
    target="${ADEA_INSTALL_DIR:-/Applications}"
    if [ -z "${ADEA_INSTALL_DIR:-}" ] && [ ! -w "$target" ]; then target="$HOME/Applications"; fi
    mkdir -p "$target"
    mount="${staging}/mount"
    mkdir "$mount"
    hdiutil attach -quiet -readonly -nobrowse -mountpoint "$mount" "${staging}/${asset}" || fail "could not open the disk image"
    rm -rf "${target}/Adea.app"
    ditto "${mount}/Adea.app" "${target}/Adea.app" || fail "could not copy Adea.app to ${target}"
    hdiutil detach -quiet "$mount" || true
    mount=
    if "$interactive"; then printf '\r\033[2K' >&2; fi
    printf '  %sInstalled Adea %s%s in %s\n\n' "$green" "$tag" "$reset" "$target" >&2
    # The app finishes unpacking itself on its first launch.
    if [ "${ADEA_NO_LAUNCH:-}" = 1 ]; then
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
    printf '  %sInstalled Adea %s%s\n\n' "$green" "$tag" "$reset" >&2
    ;;
esac
