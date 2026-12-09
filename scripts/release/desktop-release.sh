#!/usr/bin/env bash
# Desktop release from a release-tag pipeline (.circleci/config.yml, workflow desktop-release). It builds,
# ad-hoc signs and publishes this machine's platform of a desktop release to the release feed
# (Cloudflare R2 bucket adea-releases, served at https://adea.dev/releases/), with the
# app-framework's local release mode, then links the published files on the GitLab release.
#
#   scripts/release/desktop-release.sh daily     build and publish the tag's daily (CI_COMMIT_TAG = v<version>)
#   scripts/release/desktop-release.sh advance   advance the Daily pointers once the tag's Daily is complete
#   scripts/release/desktop-release.sh formats   publish the tag's Linux .deb and AppImage (raw, unsigned)
#   scripts/release/desktop-release.sh stable    promote the newest qualified daily after the soak
#
# The same flow as `release-local.sh desktop` (adea-ai/misc/local-release lib/desktop.sh), which
# stays the fallback when CI cannot run. A second platform runner at the same tag adds its
# platform to the same release.
#
# Staged Daily (adea#290): with DESKTOP_RELEASE_HOLD_LIVE=<dir>, `daily` publishes only the
# tag's own versioned files (and the ledger), verifies them from the feed, and keeps the channel
# pointers and installers in <dir>/<platform> instead of uploading them. `advance` then runs the
# Daily gate (apps/desktop/scripts/daily-gate.mjs) on the tag's published release.json and the
# lane's evidence, and uploads the held pointers only when every required installer is there. A
# failed platform or check leaves the previous complete Daily in place for every reader.
# `formats` adds the .deb and AppImage that desktop-linux-formats.sh built from the tag's published
# Linux archive (DESKTOP_RELEASE_PACKAGES=<dir>) to the tag's release with the shared release tools'
# `publish-packages --local`, and holds its pointers in <dir>/linux-formats, which `advance` merges
# last. They are raw, unsigned packages: no update descriptor names them.
#
# The script reads GitLab's CI variable names and falls back to CircleCI's and GitHub Actions' own
# (tag, commit, run id), so the same script runs on any of them.
#
# Environment (CircleCI contexts release-feed, adea-desktop-release and release-please):
#   DESKTOP_UPDATE_SIGNING_KEY_B64   base64 of the Ed25519 update key PEM (daily; refused when missing)
#   CORTANA_ADDON_SIGNING_KEY_B64    base64 of Cortana's add-on key PEM (Cortana daily only)
#   CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   R2 S3 API token
#   R2_BUCKET (default adea-releases), STABLE_PROMOTION_HELD (true holds promotion)
#   DESKTOP_RELEASE_DRY_RUN=1        cut and plan only: builds, signs and uploads nothing
#   GITLAB_RELEASE_TOKEN             links the files on the GitLab release (CI_JOB_TOKEN on GitLab)
#   DESKTOP_RELEASE_HOLD_LIVE        daily: keep the live objects in this directory (see above)
#   DESKTOP_RELEASE_EVIDENCE         daily: write signing-<platform>.json here; advance: the gate's
#                                    evidence directory (signing and qualified-<platform>.json)
#   MACOS_SIGNING_P12_B64 and the rest of scripts/desktop/desktop-macos-signing.sh: Developer ID signing
#                                    and notarization on macOS (context adea-desktop-release)
# Secrets are decoded into the environment of the one process that needs each, never to disk.
set -euo pipefail
channel=${1:?daily|stable}
case "$channel" in daily|advance|stable|formats) ;; *) echo "channel must be daily, advance, stable or formats"; exit 2;; esac
dry=${DESKTOP_RELEASE_DRY_RUN:-}
bucket=${R2_BUCKET:-adea-releases}
say() { printf '%s\n' "$*"; }
if [ -z "${CI_COMMIT_TAG:-}" ]; then
  CI_COMMIT_TAG=${CIRCLE_TAG:-}
  [ -n "$CI_COMMIT_TAG" ] || [ "${GITHUB_REF_TYPE:-}" != tag ] || CI_COMMIT_TAG=${GITHUB_REF_NAME:-}
fi
CI_COMMIT_SHA=${CI_COMMIT_SHA:-${CIRCLE_SHA1:-${GITHUB_SHA:-}}}
# The run id signs into the descriptors and must be a positive integer: CircleCI's build number,
# not its workflow id (a UUID).
CI_PIPELINE_ID=${CI_PIPELINE_ID:-${CIRCLE_BUILD_NUM:-${GITHUB_RUN_ID:-}}}
sha256() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }
b64d() { printf '%s' "$1" | base64 -d 2>/dev/null || printf '%s' "$1" | base64 -D; }

root=$(git rev-parse --show-toplevel)
cd "$root"
# upload, feed_fetch_manifest and the feed's other R2 steps.
# shellcheck source=scripts/release/desktop-release-feed.sh
source "$root/scripts/release/desktop-release-feed.sh"
# shellcheck source=scripts/desktop/desktop-macos-signing.sh
source "$root/scripts/desktop/desktop-macos-signing.sh"
sha=${CI_COMMIT_SHA:-}
[ -n "$sha" ] || sha=$(git rev-parse HEAD)
[ "$sha" = "$(git rev-parse HEAD)" ] || { say "refusing: checkout is not at $sha"; exit 1; }
# Provenance is checked against origin/main with a credential-free origin (the framework records
# the GitLab project as owner/name). The runner sets its own fetch URL again for the next job.
if [ -n "${CI_PROJECT_URL:-}" ]; then git remote set-url origin "$CI_PROJECT_URL.git"; fi
git fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main"
git merge-base --is-ancestor "$sha" refs/remotes/origin/main ||
  { say "refusing: $sha is not on origin/main"; exit 1; }
repo=${CI_PROJECT_NAME:-$(basename "$(git remote get-url origin)" .git)}
case "$repo" in
  adea) app_dir=apps/desktop renderer=per-platform ;;
  cortana) app_dir=apps/desktop-electrobun renderer=native ;;
  *) say "refusing: $repo has no desktop release"; exit 2 ;;
esac

bun install --frozen-lockfile
[ -z "$(git status --porcelain=v1 --untracked-files=all)" ] || { git status --short; say "refusing: install changed the checkout"; exit 1; }
cd "$app_dir"
cli=node_modules/@adea-ai/app-framework/dist/cli
# Framework keeps the public launchers, but local release runs in the separately pinned
# Release Tools package. Require both installed halves; never let the launcher fetch a fallback.
require_local_release_tools() {
  local command
  [ -s node_modules/@adea-ai/app-framework-release-tools/dist/cli.js ] ||
    { say "refusing: installed app-framework-release-tools CLI is missing"; return 1; }
  for command in cut descriptor-staging finalize promote publish; do
    [ -s "$cli/release-$command-cli.js" ] ||
      { say "refusing: installed app-framework release-$command launcher is missing"; return 1; }
  done
}
require_local_release_tools || exit 1
feed_app=$(bun -e 'const c=require("./release-config.json");if(!c.releaseFeed)process.exit(1);console.log(c.releaseFeed.app)') ||
  { say "refusing: release-config.json has no releaseFeed"; exit 1; }
[ "$feed_app" = "$repo" ] || { say "refusing: releaseFeed.app is $feed_app, not $repo"; exit 1; }

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) platform=macos-arm64 ;;
  Linux/x86_64) platform=linux-x64 ;;
  MINGW64_NT*/x86_64 | MSYS_NT*/x86_64) platform=windows-x64 ;;
  *) say "refusing: no release platform for $(uname -s)/$(uname -m)"; exit 1 ;;
esac
# Adea renders with the system webview on macOS and Windows and CEF on Linux
# (shell/src/desktop-renderer.ts); qualification checks the packaged build.json for the renderer
# named here.
if [ "$renderer" = per-platform ]; then
  case "$platform" in
    macos-arm64) renderer=native ;;
    windows-x64) renderer=native ;;
    linux-x64) renderer=cef ;;
  esac
fi

# Fail before a long build, not at upload, when the runner cannot publish.
if [ -z "$dry" ]; then
  command -v aws >/dev/null || { say "refusing: aws CLI is not on this runner's PATH"; exit 1; }
  for v in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    [ -n "${!v:-}" ] || { say "refusing: CI variable $v is not set"; exit 1; }
  done
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/desktop-release-$repo-XXXX")
out="$work/out"
# The Linux build's Hutch/Cottontail preflight needs a run-owned RUNNER_TEMP, which only GitHub
# Actions sets.
export RUNNER_TEMP="${RUNNER_TEMP:-$work/runner-temp}"
mkdir -p "$RUNNER_TEMP"

# Adea's installer scripts ship beside each daily and stable release, before the pointers.
add_installers() { # <released sha>
  [ "$repo" = adea ] || return 0
  mkdir -p "$out/adea/install"
  for f in install.sh install.ps1; do
    git show "$1:scripts/$f" > "$out/adea/install/$f" ||
      { say "refusing: scripts/$f is missing at $1"; exit 1; }
  done
  bun -e '
    const fs = require("node:fs"), crypto = require("node:crypto"), out = process.argv[1]
    const path = out + "/upload-plan.json", plan = JSON.parse(fs.readFileSync(path, "utf8"))
    const extra = ["install.sh", "install.ps1"].map((name) => {
      const bytes = fs.readFileSync(`${out}/adea/install/${name}`)
      return { key: `adea/install/${name}`, size: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        contentType: "text/plain", cacheControl: "no-cache" }
    })
    const at = plan.objects.findIndex((item) => item.key.startsWith("adea/channels/"))
    plan.objects.splice(at === -1 ? plan.objects.length : at, 0, ...extra)
    fs.writeFileSync(path, JSON.stringify(plan, null, 2) + "\n")' "$out"
}

# Links every published file of <tag> on its GitLab release (creating the release when release
# tooling has not), pointing at the feed. Links that already exist are kept.
link_release() { # <tag>
  local header= token=
  if [ -n "${CI_JOB_TOKEN:-}" ]; then header=JOB-TOKEN token=$CI_JOB_TOKEN
  elif [ -n "${GITLAB_RELEASE_TOKEN:-}" ]; then header=PRIVATE-TOKEN token=$GITLAB_RELEASE_TOKEN; fi
  [ -z "$dry" ] && [ -n "$header" ] || { say "GitLab release links skipped"; return 0; }
  # An already-published daily retried in a fresh process staged nothing: read what was published.
  [ -f "$out/$repo/$1/release.json" ] || feed_fetch_manifest "$repo" "$1" || exit 1
  # The token reaches bun through its environment, never its arguments.
  LINK_TOKEN="$token" LINK_HEADER="$header" NOTES_FILE="${RELEASE_NOTES:-}" bun -e '
    const [api, project, tag, base, app, outDir] = process.argv.slice(1)
    const auth = { [process.env.LINK_HEADER]: process.env.LINK_TOKEN }
    const fs = require("node:fs")
    const release = JSON.parse(fs.readFileSync(`${outDir}/${app}/${tag}/release.json`, "utf8"))
    const url = `${api}/projects/${project}/releases/${encodeURIComponent(tag)}`
    const call = (method, path, body) => fetch(url + path, { method,
      headers: { ...auth, "content-type": "application/json" },
      body: body && JSON.stringify(body) })
    let res = await call("GET", "")
    if (res.status === 404) {
      res = await fetch(`${api}/projects/${project}/releases`, { method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ tag_name: tag, name: tag, description: `Desktop release ${tag}.` }) })
      if (!res.ok) throw new Error(`creating release ${tag}: ${res.status} ${await res.text()}`)
      res = await call("GET", "")
    }
    if (!res.ok) throw new Error(`reading release ${tag}: ${res.status}`)
    const current = await res.json()
    // The download list from the Daily gate (adea#290) goes under the release notes once.
    if (process.env.NOTES_FILE && !(current.description ?? "").includes("## Downloads")) {
      const notes = fs.readFileSync(process.env.NOTES_FILE, "utf8")
      const description = [(current.description ?? "").trimEnd(), notes].filter(Boolean).join("\n\n")
      const put = await call("PUT", "", { description })
      if (!put.ok) throw new Error(`adding the download list to ${tag}: ${put.status}`)
      console.log("  added the download list")
    }
    const have = new Set(current.assets.links.map((link) => link.name))
    const files = [...release.assets.map((a) => a.name), "release.json"]
    for (const name of files) {
      if (have.has(name)) continue
      const link = await call("POST", "/assets/links", { name, url: `${base}${app}/${tag}/${name}`,
        link_type: /\.(json)$/.test(name) ? "other" : "package" })
      if (!link.ok) throw new Error(`linking ${name}: ${link.status} ${await link.text()}`)
      console.log(`  linked ${name}`)
    }' "${CI_API_V4_URL:-https://gitlab.com/api/v4}" "${CI_PROJECT_ID:-adea-ai%2Fade%2F$repo}" "$1" \
    "https://adea.dev/releases/" "$repo" "$out"
}

# Publish this release as the app's AUR package when release-config.json tracks this channel. The
# channel pointer is live by now, so the package pins exactly the bytes the feed serves.
publish_arch() { # <tag> <channel>
  local configured result
  configured=$(bun -e 'const c=require("./release-config.json");process.stdout.write(c.archPackage ? (c.archPackage.channel ?? "stable") : "")')
  [ "$configured" = "$2" ] || { say "AUR: release-config.json does not publish the $2 channel"; return 0; }
  if [ ! -f "$cli/release-arch-cli.js" ]; then
    say "AUR: the installed framework has no publish-arch; skipping until the pin is bumped"
    return 0
  fi
  if [ -z "${AUR_SSH_PRIVATE_KEY_B64:-}" ]; then
    say "AUR: AUR_SSH_PRIVATE_KEY_B64 is not set; skipping the AUR package"
    return 0
  fi
  result=$(bun "$cli/release-arch-cli.js" release-config.json "$1")
  say "AUR: $result"
}

# Build and publish the package and repository database for a release the feed now serves.
publish_pacman_repo() { # <tag>
  local framework_dir result
  framework_dir=$(cd "$(dirname "$cli")/.." && pwd)
  if [ ! -f "$framework_dir/ci/pacman-repo.sh" ]; then
    say "pacman: the installed framework has no pacman-repo.sh; skipping until the pin is bumped"
    return 0
  fi
  result=$(bash "$framework_dir/ci/pacman-repo.sh" "$1" "$cli")
  say "pacman: $result"
}

if [ "$channel" = stable ]; then
  result=$(bun "$cli/release-promote-cli.js" --local release-config.json "$out")
  say "promotion: $result"
  tag=$(printf '%s' "$result" | bun -e 'const r=JSON.parse(require("node:fs").readFileSync(0,"utf8"));console.log(r.status==="stable"?r.tag:"")')
  [ -n "$tag" ] || { say "nothing to promote"; exit 0; }
  released=$(bun -e 'const l=require(process.argv[1]);console.log(l.releases.find(r=>r.tag===process.argv[2]).sourceSha)' "$out/$repo/index.json" "$tag")
  # A release cut before the move to GitLab names a source commit this history lacks, or one from
  # before the installers existed; the feed then keeps the installers the newest daily uploaded.
  if release_has_installers "$released"; then add_installers "$released"
  else say "installers: $released does not carry them; keeping the feed's current installers"; fi
  upload content
  [ -n "$dry" ] || bun "$cli/release-finalize-cli.js" --local release-config.json "$tag"
  upload live
  if [ -n "$dry" ]; then
    say "dry run: nothing published to the AUR or the pacman repository"
  elif [ "$platform" = linux-x64 ]; then
    publish_arch "$tag" stable
    publish_pacman_repo "$tag"
  fi
  exit 0
fi

if [ "$channel" = advance ]; then
  tag=${CI_COMMIT_TAG:-}
  [ -n "$tag" ] || { say "refusing: advance runs only in a release tag pipeline"; exit 1; }
  held=${DESKTOP_RELEASE_HOLD_LIVE:?DESKTOP_RELEASE_HOLD_LIVE names the held live objects}
  evidence=${DESKTOP_RELEASE_EVIDENCE:?DESKTOP_RELEASE_EVIDENCE names the lane evidence}
  feed_fetch_manifest "$repo" "$tag" || exit 1
  gate="$work/gate"
  # The gate's verdict and download list are kept beside the evidence for the job's artifacts.
  if ! bun scripts/daily-gate.mjs release-config.json "$tag" "$out/$repo/$tag/release.json" "$evidence" "$gate"; then
    cp "$gate/gate.json" "$evidence/gate.json" 2>/dev/null || true
    exit 1
  fi
  cp "$gate/gate.json" "$gate/downloads.md" "$evidence/"
  dirs=()
  # linux-formats last: its pointer was staged after every platform's and also names the packages.
  for p in macos-arm64 windows-x64 linux-x64 linux-formats; do [ ! -d "$held/$p" ] || dirs+=("$held/$p"); done
  merge_held_live "${dirs[@]}" || exit 1
  upload live
  if [ -n "$dry" ]; then
    say "dry run: nothing published to the AUR or the pacman repository"
  elif [ "$platform" = linux-x64 ]; then
    publish_arch "$tag" daily
    publish_pacman_repo "$tag"
  fi
  RELEASE_NOTES="$gate/downloads.md" link_release "$tag"
  say "advanced the Daily to $tag"
  exit 0
fi

if [ "$channel" = formats ]; then
  tag=${CI_COMMIT_TAG:-}
  [ -n "$tag" ] || { say "refusing: formats runs only in a release tag pipeline"; exit 1; }
  [ "$platform" = linux-x64 ] || { say "refusing: the Linux packages publish from Linux x64"; exit 1; }
  packages=${DESKTOP_RELEASE_PACKAGES:?DESKTOP_RELEASE_PACKAGES names the .deb and AppImage directory}
  held=${DESKTOP_RELEASE_HOLD_LIVE:?DESKTOP_RELEASE_HOLD_LIVE stages formats for the Daily gate}
  # The pinned framework tools verify that the feed's Linux archive is from this exact tag and commit.
  RELEASE_TAG="$tag" SOURCE_SHA="$sha" \
    bun node_modules/@adea-ai/app-framework-release-tools/dist/cli.js publish-packages --local "$packages" release-config.json "$out"
  upload content
  hold_live "$held/linux-formats"
  say "$tag .deb and AppImage are published (raw, unsigned); their Daily pointers wait for the Daily gate"
  exit 0
fi

[ -n "${CI_COMMIT_TAG:-}" ] || { say "refusing: a daily publishes only from a release tag pipeline"; exit 1; }
[ -n "${DESKTOP_UPDATE_SIGNING_KEY_B64:-}" ] || { say "refusing: DESKTOP_UPDATE_SIGNING_KEY_B64 is not set"; exit 1; }
key_id=$(bun -e 'const k=Object.keys(require("./release-config.json").releaseSigningKeys||{});if(k.length!==1)process.exit(1);console.log(k[0])') ||
  { say "refusing: release-config.json must list exactly one releaseSigningKeys entry"; exit 1; }

cut=$(bun "$cli/release-cut-cli.js" --local daily release-config.json "$sha")
say "cut: $cut"
read -r tag status < <(printf '%s' "$cut" | bun -e 'const r=JSON.parse(require("node:fs").readFileSync(0,"utf8"));console.log(r.tag, r.status)')
[ "$tag" = "$CI_COMMIT_TAG" ] || { say "refusing: the daily at $sha is $tag, not the pipeline's tag $CI_COMMIT_TAG"; exit 1; }
if [ "$status" != dispatched ]; then
  say "$tag already publishes $platform; nothing to build"
  link_release "$tag"
  exit 0
fi
say "desktop $repo $tag at $sha: building $platform"
macos_signed=false
if [ "$platform" = macos-arm64 ] && macos_signing_configured; then
  macos_signing_preflight || exit 1
  trap macos_signing_cleanup EXIT
  macos_signing_import || exit 1
  macos_signed=true
fi

if [ "$repo" = cortana ]; then
  [ -n "${CORTANA_ADDON_SIGNING_KEY_B64:-}" ] || { say "refusing: CORTANA_ADDON_SIGNING_KEY_B64 is not set"; exit 1; }
  CORTANA_ADDON_SIGNING_KEY="$(b64d "$CORTANA_ADDON_SIGNING_KEY_B64")" bun ../../scripts/sign-addon-manifest.mjs --check
fi

export RELEASE_TAG="$tag" SOURCE_SHA="$sha" ADEA_APP_RELEASE_VERSION="${tag#v}" ADEA_APP_RENDERER="$renderer"
staged="$work/staged"
if [ -n "$dry" ]; then say "dry run: would build, sign, stage and upload $tag for $platform"; exit 0; fi
bun run build:release
if [ "$macos_signed" = true ]; then
  bunx --bun adea-release verify-macos-signing "shell/build/stable-macos-arm64/Adea.app" --hardened
fi
bun run release:stage-build "$platform" "$staged"
if [ "$macos_signed" = true ]; then
  dmg=$(find "$staged" -name "*-$tag-macos-arm64.dmg" -type f | head -1)
  [ -n "$dmg" ] || { say "refusing: no staged macOS DMG to notarize"; exit 1; }
  macos_notarize "$dmg" || exit 1
fi
bun run release:inspect --local "$platform" "$staged"
# The private key reaches only the signing process, through its environment.
ADEA_RELEASE_SIGNING_KEY="$(b64d "$DESKTOP_UPDATE_SIGNING_KEY_B64")" ADEA_RELEASE_SIGNING_KEY_ID="$key_id" \
  RELEASE_RUN_ID="${CI_PIPELINE_ID:-$(date -u +%Y%m%d%H%M%S)}" \
  bun "$cli/release-descriptor-staging-cli.js" --local "$staged" release-config.json
bun "$cli/release-publish-cli.js" --local "$staged" release-config.json "$out"
# Command artifacts (Adea's CLI) ride the same release: their archive and cli-daily/stable
# descriptors must be in the plan before anything is uploaded.
bun -e '
  const [plan, cfg, app, tag, platform] = process.argv.slice(1)
  const keys = new Set(JSON.parse(require("node:fs").readFileSync(plan, "utf8")).objects.map((o) => o.key))
  const config = require(cfg), channels = ["daily", "stable"]
  const missing = Object.values(config.commandArtifacts ?? {}).flatMap((artifact) => [
    artifact.platforms[platform].replace("{tag}", tag),
    ...channels.flatMap((channel) => config[`${channel}DiscoveryAssets`].filter((name) =>
      config.descriptors[name].allowedPayloads.includes(artifact.platforms[platform]))),
  ]).filter((name) => !keys.has(`${app}/${tag}/${name}`))
  if (missing.length) { console.error("command artifacts missing from the plan: " + missing.join(", ")); process.exit(1) }' \
  "$out/upload-plan.json" "$PWD/release-config.json" "$repo" "$tag" "$platform"
add_installers "$sha"
# Cortana's App Library add-on joins the plan before release.json; Adea installs it from there.
if [ "$repo" = cortana ]; then
  CORTANA_ADDON_SIGNING_KEY="$(b64d "$CORTANA_ADDON_SIGNING_KEY_B64")" \
    bun ../../scripts/sign-addon-manifest.mjs "$tag" "$platform" "$out"
  bun -e '
    const [plan, tag, platform] = process.argv.slice(1)
    const keys = JSON.parse(require("node:fs").readFileSync(plan, "utf8")).objects.map((o) => o.key)
    const artifact = `cortana/${tag}/cortana-addon-${tag}-${platform}`
    const missing = [artifact, `${artifact}.addon.json`].filter((key) => !keys.includes(key))
    if (missing.length) { console.error("refusing: add-on missing from the plan: " + missing.join(", ")); process.exit(1) }' \
    "$out/upload-plan.json" "$tag" "$platform"
fi
upload content
verified=$(bun "$cli/release-finalize-cli.js" --local release-config.json "$tag")
say "verified from the feed: $verified"
if [ -n "${DESKTOP_RELEASE_EVIDENCE:-}" ]; then
  mkdir -p "$DESKTOP_RELEASE_EVIDENCE"
  printf '{"tag":"%s","platform":"%s","signed":%s,"notarized":%s}\n' "$tag" "$platform" \
    "$macos_signed" "$macos_signed" > "$DESKTOP_RELEASE_EVIDENCE/signing-$platform.json"
fi
if [ -n "${DESKTOP_RELEASE_HOLD_LIVE:-}" ]; then
  hold_live "$DESKTOP_RELEASE_HOLD_LIVE/$platform"
  say "$tag $platform is published; its Daily pointers wait for the Daily gate"
  exit 0
fi
upload live
if [ "$platform" = linux-x64 ]; then
  publish_arch "$tag" daily
  publish_pacman_repo "$tag"
fi
link_release "$tag"
