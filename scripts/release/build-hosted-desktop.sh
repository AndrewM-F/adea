#!/usr/bin/env bash
set -euo pipefail
root=$(git rev-parse --show-toplevel)
cd "$root"
case "$DESKTOP_PLATFORM/$(uname -s)/$(uname -m)" in
  linux-x64/Linux/x86_64) renderer=cef; appimage_arch=x86_64 ;;
  linux-arm64/Linux/aarch64) renderer=cef; appimage_arch=aarch64 ;;
  macos-arm64/Darwin/arm64 | macos-x64/Darwin/x86_64) renderer=native ;;
  windows-x64/MINGW64_NT*/x86_64 | windows-x64/MSYS_NT*/x86_64) renderer=native ;;
  *) echo 'Desktop build host does not match its matrix platform' >&2; exit 1 ;;
esac
for name in DESKTOP_UPDATE_SIGNING_KEY_B64 MACOS_SIGNING_P12_B64 ADEA_GITHUB_RELEASE_TOKEN \
  GITHUB_TOKEN R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
  [ -z "${!name:-}" ] || { echo "Forbidden credential in build environment: $name" >&2; exit 1; }
done

bun scripts/release/hosted-desktop-evidence.mjs preflight
output="$root/desktop-hosted-output"
[ ! -e "$output" ] || { echo 'Output must be new' >&2; exit 1; }
if [[ "$DESKTOP_PLATFORM" == windows-x64 ]]; then
  # Git Bash cannot apply the POSIX mode to a new NTFS directory.
  mkdir -- "$output"
else
  mkdir -m 700 -- "$output"
fi
bun install --frozen-lockfile
if [[ "$DESKTOP_PLATFORM" == windows-x64 ]]; then
  ADEA_TERMINAL_REQUIRE_POWERSHELL=1 bun test apps/desktop/tests/terminal-windows-shell.test.ts
fi
git diff --exit-code HEAD --
[ -z "$(git ls-files --others --exclude-standard)" ] || {
  echo 'Dependency install created unexpected untracked files' >&2; exit 1;
}
# Linux: static bwrap, socat and rg for the sandbox around downloaded apps' background processes,
# built from pinned sources in Alpine (scripts/release/sandbox-tools). The shell build stages the
# archive (apps/desktop/scripts/sandbox-tools.ts). If this step fails, the release still ships,
# and the app then uses the system's own tools.
if [[ "$DESKTOP_PLATFORM" == linux-* ]]; then
  tools=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/adea-sandbox-tools.XXXXXXXX")
  if timeout 1200 docker run --rm -v "$root/scripts/release/sandbox-tools:/src:ro" -v "$tools:/out" \
    docker.io/library/alpine:3.22 sh -c 'apk add -q build-base meson ninja libcap-dev \
      libcap-static linux-headers file tar coreutils xz wget && \
      DIST=/out CACHE=/tmp/cache sh /src/build.sh "$(uname -m)"' \
    && archive=$(ls "$tools"/adea-sandbox-tools-*.tar.gz 2>/dev/null) && [ -f "$archive" ]; then
    export ADEA_SANDBOX_TOOLS_ARCHIVE="$archive"
  else
    echo '::warning::Sandbox tools were not built; this release ships without them'
  fi
fi
export ADEA_APP_RELEASE_VERSION="${RELEASE_TAG#v}" ADEA_APP_RENDERER="$renderer"
cd "$root/apps/desktop"
printf '%s\n' 'Hosted desktop: build'
bun run build:release
printf '%s\n' 'Hosted desktop: stage and inspect'
case "$DESKTOP_PLATFORM" in
  linux-*)
    work=$(mktemp -d "${RUNNER_TEMP:?}/adea-linux-format.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    curl -fsSL --retry 3 --max-time 120 --proto '=https' --proto-redir '=https' \
      --max-filesize 30000000 -o "$work/appimagetool" \
      "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-$appimage_arch.AppImage"
    curl -fsSL --retry 3 --max-time 120 --proto '=https' --proto-redir '=https' \
      --max-filesize 3000000 -o "$work/runtime" \
      "https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-$appimage_arch"
    bun scripts/stage-github-preview.ts "$output" "$work/appimagetool" "$work/runtime" "$work/formats"
    cp -- "$work/formats/Adea-$RELEASE_TAG-$DESKTOP_PLATFORM.deb" "$output/"
    cp -- "$work/formats/Adea-$RELEASE_TAG-$DESKTOP_PLATFORM.AppImage" "$output/"
    ;;
  *) bun scripts/stage-github-preview.ts "$output" ;;
esac
printf '%s\n' 'Hosted desktop: run installer smoke'
case "$DESKTOP_PLATFORM" in
  linux-*) xvfb-run -a bun scripts/smoke-github-preview.ts "$output" ;;
  *) bun scripts/smoke-github-preview.ts "$output" ;;
esac
cd "$root"
printf '%s\n' 'Hosted desktop: seal verified output'
bun scripts/release/hosted-desktop-evidence.mjs seal "$output"
