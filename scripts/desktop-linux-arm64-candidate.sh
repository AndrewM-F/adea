#!/usr/bin/env bash
# Builds compiler-native candidate packages, not a release, on disposable hosted CircleCI.
set -euo pipefail
set +x
unset CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY DESKTOP_UPDATE_SIGNING_KEY_B64
unset GITLAB_RELEASE_TOKEN GITLAB_EVIDENCE_TOKEN NPM_ID_TOKEN NPM_TOKEN
refuse() { printf '%s\n' "$*" >&2; exit 1; }

[ "${CIRCLECI:-}" = true ] &&
  [ "${CIRCLE_BRANCH:-}" = main ] &&
  [ -z "${CIRCLE_TAG:-}" ] &&
  [[ "${CIRCLE_SHA1:-}" =~ ^[0-9a-f]{40}$ ]] &&
  [ "$(uname -s)/$(uname -m)" = Linux/aarch64 ] ||
  refuse "Linux ARM64 candidate production requires native CircleCI on protected main"
[ "$(git rev-parse HEAD)" = "$CIRCLE_SHA1" ] &&
  git merge-base --is-ancestor "$CIRCLE_SHA1" refs/remotes/origin/main ||
  refuse "Candidate checkout does not match the protected CircleCI source"
[ -z "$(git status --porcelain --untracked-files=all)" ] ||
  refuse "Candidate source checkout is not clean"

output=/tmp/adea-linux-arm64-candidate
[ ! -e "$output" ] || refuse "Expected a fresh candidate output directory"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export RUNNER_TEMP="$scratch"
export SOURCE_SHA="$CIRCLE_SHA1"
export ADEA_APP_RENDERER=cef
ADEA_APP_RELEASE_VERSION="$(node -p 'require("./apps/desktop/package.json").version')"
[[ "$ADEA_APP_RELEASE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "Invalid product version for candidate"
export ADEA_APP_RELEASE_VERSION
export RELEASE_TAG="v$ADEA_APP_RELEASE_VERSION"

bun install --frozen-lockfile
(cd apps/desktop && bun run build:release)
archive="$PWD/apps/desktop/shell/artifacts/stable-linux-arm64-Adea.tar.zst"
[ -f "$archive" ] && [ ! -L "$archive" ] || refuse "Expected the exact native Adea ARM64 archive"
bun -e 'import { verifyReleasePayload } from "./apps/desktop/scripts/verify-release-payload.mjs"; console.log(JSON.stringify(verifyReleasePayload("linux-arm64", process.argv[1])));' "$archive"

# The packaged Framework producer verifies both tool digests from the exact protected tree
# before running either input, and enforces native ELF architecture and the build identity.
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 \
  -o "$scratch/appimagetool" \
  https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-aarch64.AppImage
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 \
  -o "$scratch/runtime" \
  https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-aarch64

(
  cd apps/desktop
  bun node_modules/@adea-ai/app-framework-release-tools/dist/private-linux-format-producer.js \
    "$CIRCLE_SHA1" "$archive" "$(stat -c %s "$archive")" "$(sha256sum "$archive" | cut -d' ' -f1)" \
    "$scratch/appimagetool" "$scratch/runtime" "$output"
)
