#!/usr/bin/env bash
# Publishes this machine's platform for the release before the pipeline's tag when that release's
# own lane never published it (.circleci/config.yml, job desktop-daily-linux-catch-up).
#
# A tag's desktop-release workflow can end before its Linux daily ran or finished: v0.137.0,
# v0.137.1 and v0.138.1 have no linux-x64 files because their workflows were cancelled while
# desktop-daily-linux was queued or building (adea#17, adea#36). desktop-release.sh daily is
# idempotent per platform, so the next tag's lane builds the missing platform of the release
# before it from that release's own commit, with that commit's own release script. Only the
# release directly before the tag is caught up: one extra build at most, and only when needed.
#
#   scripts/release/desktop-release-catch-up.sh    (in a tag pipeline, after this tag's daily)
#
# The previous release keeps its channel pointers as they are: a release only rewrites the
# pointers it holds (a newer tag holds daily), and a stable one gets this platform added and its
# missingPlatforms entry dropped.
set -euo pipefail
say() { printf '%s\n' "$*"; }
tag=${CI_COMMIT_TAG:-${CIRCLE_TAG:-}}
[ -n "$tag" ] || { say "refusing: catch-up runs only in a release tag pipeline"; exit 1; }
case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) platform=macos-arm64 ;;
  Linux/x86_64) platform=linux-x64 ;;
  *) say "refusing: no release platform for $(uname -s)/$(uname -m)"; exit 1 ;;
esac
root=$(git rev-parse --show-toplevel)
cd "$root"
app=$(bun -e 'console.log(require("./apps/desktop/release-config.json").releaseFeed.app)')
feed="https://adea.dev/releases/$app"

# The newest daily or stable release older than this tag, from the feed's ledger.
prev=$(curl -fsS --retry 3 "$feed/index.json" | bun -e '
  const tag = process.argv[1], ledger = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
  const v = (t) => t.slice(1).split(".").map(Number)
  const older = (a, b) => { const x = v(a), y = v(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] }
  const entry = ledger.releases.find((r) => r.kind !== "dev" && older(r.tag, tag) < 0)
  if (entry) console.log(entry.tag, entry.sourceSha)' "$tag")
[ -n "$prev" ] || { say "no release before $tag; nothing to catch up"; exit 0; }
read -r prev_tag prev_sha <<< "$prev"

if curl -fsS --retry 3 "$feed/$prev_tag/release.json" |
  PLATFORM="$platform" bun -e '
    const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    process.exit(r.assets.some((a) => a.name.includes(`-${process.env.PLATFORM}`)) ? 0 : 1)'; then
  say "$prev_tag already publishes $platform; nothing to catch up"
  exit 0
fi

git fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main"
# The feed binds a release to the commit it was cut from; a commit no longer on main (history
# rewritten since) cannot be released again from here. release-local.sh desktop stays the fallback.
if ! git cat-file -e "$prev_sha^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$prev_sha" refs/remotes/origin/main; then
  say "skipping: $prev_tag lacks $platform, but its source commit $prev_sha is not on origin/main"
  exit 0
fi

say "$prev_tag lacks $platform: publishing it from $prev_sha"
tree=$(mktemp -d "${TMPDIR:-/tmp}/desktop-release-catch-up-XXXX")
git worktree add --quiet --detach "$tree" "$prev_sha"
trap 'git -C "$root" worktree remove --force "$tree" >/dev/null 2>&1 || true' EXIT
# The previous release's own script, with its tag and commit in GitLab's names (which it reads first).
(cd "$tree" && CI_COMMIT_TAG="$prev_tag" CI_COMMIT_SHA="$prev_sha" bash scripts/release/desktop-release.sh daily)
