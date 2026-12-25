#!/usr/bin/env bash
# Builds, signs and publishes Adea's APT and DNF repositories for the current Stable release
# (adea#291). It runs in a Fedora container (the linux-package-feeds job), which has rpmbuild,
# createrepo_c and dpkg-deb in one place.
#
#   linux-package-feeds.sh <new-output-dir> [--feed <https base or local directory>] [--tag <tag>]
#
# The release's exact .deb and portable archive come from the feed and must match its release.json.
# The .deb goes into the APT repository unchanged. The RPM repackages the portable archive from the
# spec the shared planner renders; rpmbuild gets neither the signing key nor a feed credential.
# A version's RPM is published once: a rerun reuses the published file after checking its signature,
# because rpmbuild output is not byte-stable.
#
# Each repository uploads only when its channel is `live` in channel-rollout.json,
# ADEA_CHANNELS_PUBLISH=1 and the feed credentials are set. A staged channel is still built, signed
# and checked, so the lane is proved before it opens. Rerunning for an unchanged Stable refreshes
# the APT metadata, which expires after 30 days.
#
# Environment:
#   ADEA_PACKAGING_GPG_KEY_B64   base64 of the ASCII-armored packaging private key; without it this
#                                script stages nothing and succeeds
#   CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   release feed credentials
#   R2_BUCKET                    default adea-releases
#   ADEA_FEEDS_ROLLOUT           test override of the rollout policy file
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
policy="$root/apps/desktop/release-policy"
rollout=${ADEA_FEEDS_ROLLOUT:-$policy/channel-rollout.json}
cli="$root/apps/desktop/node_modules/@adea-ai/app-framework-release-tools/dist/cli.js"
bucket=${R2_BUCKET:-adea-releases}
say() { printf '%s\n' "$*"; }
sha256() { sha256sum "$1" | cut -d' ' -f1; }
usage() { say 'usage: linux-package-feeds.sh <new-output-dir> [--feed <base>] [--tag <tag>]' >&2; exit 2; }

out=${1:-}
[[ "$out" = /* ]] || usage
shift
feed=https://adea.dev/releases/adea tag=
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --feed) feed=${2%/} ;;
    --tag) tag=$2 ;;
    *) usage ;;
  esac
  shift 2
done

if [ -z "${ADEA_PACKAGING_GPG_KEY_B64:-}" ]; then
  say 'skipped: ADEA_PACKAGING_GPG_KEY_B64 is not set'
  exit 0
fi
# Both repositories are signed with one packaging key, pinned in the rollout policy.
read -r apt_state rpm_state fingerprint < <(bun -e '
  const { channels } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const [apt, rpm] = ["apt", "rpm"].map((id) => channels.find((row) => row.id === id))
  if (!/^[A-F0-9]{40}$/.test(apt.keyFingerprint ?? "") || apt.keyFingerprint !== rpm.keyFingerprint)
    throw new Error("apt and rpm must pin the same packaging key fingerprint")
  console.log(apt.state, rpm.state, apt.keyFingerprint)' "$rollout") ||
  { say 'refusing: the rollout policy does not pin the packaging key'; exit 1; }

for tool in bun curl gpg dpkg-deb rpmbuild rpmsign rpmkeys createrepo_c; do
  command -v "$tool" >/dev/null || { say "refusing: $tool is not installed"; exit 1; }
done

# Read from the pipe, so a wrong key fails here without reaching the disk.
primary=$(printf '%s' "$ADEA_PACKAGING_GPG_KEY_B64" | base64 -d |
  gpg --batch --with-colons --show-keys 2>/dev/null |
  awk -F: '$1=="sec" {want=1; next} want && $1=="fpr" {print $10; want=0}') || true
[ "$primary" = "$fingerprint" ] ||
  { say "refusing: the packaging key is ${primary:-unreadable}, not the pinned $fingerprint"; exit 1; }

mkdir "$out"
# GnuPG's agent socket needs a short path.
work=$(mktemp -d /tmp/adea-feeds.XXXXXX)
export GNUPGHOME="$work/gnupg"
cleanup() {
  gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fetch() { # <key> <file>; exit 44 when the feed has no such file
  local status
  if [[ "$feed" != https://* ]]; then
    [ -f "$feed/$1" ] || return 44
    cp -- "$feed/$1" "$2"
    return
  fi
  status=$(curl -sSL --retry 3 --proto '=https' --proto-redir '=https' -o "$2" -w '%{http_code}' "$feed/$1") || return 1
  case "$status" in 200) ;; 404) return 44 ;; *) say "feed $1: HTTP $status" >&2; return 1 ;; esac
}

if [ -z "$tag" ]; then
  found=0
  fetch channels/stable.json "$work/stable.json" || found=$?
  [ "$found" != 44 ] || { say 'the feed has no Stable release yet; nothing to publish'; exit 0; }
  [ "$found" = 0 ] || { say 'refusing: could not read the Stable pointer'; exit 1; }
  tag=$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).tag)' "$work/stable.json")
fi
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { say "refusing: invalid release tag $tag"; exit 1; }
version=${tag#v}
deb="Adea-$tag-linux-x64.deb" archive="Adea-$tag-linux-x64.tar.zst"

mkdir -p "$work/sources"
fetch "$tag/release.json" "$work/published.json" || { say "refusing: could not read $tag/release.json"; exit 1; }
# The repositories follow Stable, and a promoted release may keep the Daily manifest it was cut with.
bun -e '
  const fs = require("node:fs"), [input, output, tag, ...names] = process.argv.slice(1)
  const manifest = JSON.parse(fs.readFileSync(input, "utf8"))
  if (manifest.tag !== tag) throw new Error("release.json does not describe " + tag)
  fs.writeFileSync(output, JSON.stringify({ ...manifest, channel: "stable" }))
  for (const name of names) {
    const rows = manifest.assets.filter((asset) => asset.name === name)
    if (rows.length !== 1) throw new Error(name + " is not in the release")
    console.log([name, rows[0].size, rows[0].sha256].join("\t"))
  }' "$work/published.json" "$work/release.json" "$tag" "$deb" "$archive" > "$work/assets.tsv"
while IFS=$'\t' read -r name size digest; do
  fetch "$tag/$name" "$work/sources/$name" || { say "refusing: could not fetch $name"; exit 1; }
  [ "$(stat -c %s "$work/sources/$name")" = "$size" ] && [ "$(sha256 "$work/sources/$name")" = "$digest" ] ||
    { say "refusing: $name differs from the release manifest"; exit 1; }
done < "$work/assets.tsv"

dry=
# shellcheck source=scripts/release/desktop-release-feed.sh
source "$root/scripts/release/desktop-release-feed.sh"
credentials=1
for name in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
  [ -n "${!name:-}" ] || credentials=
done
publishes() { [ "$1" = live ] && [ "${ADEA_CHANNELS_PUBLISH:-}" = 1 ]; }
if publishes "$apt_state" || publishes "$rpm_state"; then
  [ -n "$credentials" ] && command -v aws >/dev/null ||
    { say 'refusing: a live feed needs the aws CLI and the feed credentials'; exit 1; }
fi

rpm_name="adea-$version-1.x86_64.rpm"
rpm_prefix=rpm/adea/stable/x86_64
rpm_repo="$out/$rpm_prefix"
mkdir -p "$rpm_repo"
# Only these channels are planned: another platform missing from the release does not hold it back.
bun -e '
  const fs = require("node:fs"), [input, output] = process.argv.slice(1)
  const { downloads: _, ...policy } = JSON.parse(fs.readFileSync(input, "utf8"))
  fs.writeFileSync(output, JSON.stringify(policy))' "$policy/package-channels.json" "$work/policy.json"
bun "$cli" package-channels "$work/policy.json" "$work/release.json" "$work/plan" apt rpm > "$work/plan.log"
[ -f "$work/plan/rpm/adea.spec" ] && [ -f "$work/plan/apt/adea-desktop.sources" ] ||
  { say "refusing: the repositories were not planned: $(cat "$work/plan.log")"; exit 1; }
grep -qxF "baseurl=https://adea.dev/releases/rpm/adea/stable/\$basearch/" "$work/plan/rpm/adea.repo" ||
  { say 'refusing: adea.repo does not point at the published repository'; exit 1; }

# Build before the private key is on disk, with an empty environment.
reused=
if publishes "$rpm_state"; then
  existing=$(feed_object_head "$rpm_prefix/$rpm_name")
  if [ -n "$existing" ]; then
    feed_s3 get-object --key "$rpm_prefix/$rpm_name" "$rpm_repo/$rpm_name" >/dev/null
    reused=1
    say "reusing the published $rpm_name"
  fi
fi
if [ -z "$reused" ]; then
  say "building $rpm_name"
  env -i PATH="$PATH" HOME="$work" LANG=C.UTF-8 rpmbuild -bb \
    --define "_topdir $work/rpm" --define "_sourcedir $work/sources" \
    --define "_binary_payload w19T0.zstdio" \
    "$work/plan/rpm/adea.spec" > "$out/rpmbuild.log" 2>&1 ||
    { tail -30 "$out/rpmbuild.log"; say 'refusing: rpmbuild failed'; exit 1; }
  mv -- "$work/rpm/RPMS/x86_64/$rpm_name" "$rpm_repo/"
  rm -rf -- "$work/rpm"
fi

mkdir -m 700 "$GNUPGHOME"
printf '%s' "$ADEA_PACKAGING_GPG_KEY_B64" | base64 -d | gpg --batch --quiet --import
unset ADEA_PACKAGING_GPG_KEY_B64
gpg --batch --armor --export "$fingerprint" > "$work/key.asc"

signed_by_pin() { # <signature> [<file>]
  gpg --batch --status-fd 1 --verify "$@" 2>/dev/null |
    awk -v pin="$fingerprint" '$2=="VALIDSIG" {seen++; if ($NF==pin) good++} END {exit !(seen==1 && good==1)}'
}

# DNF: the signed RPM, its metadata, the detached metadata signature and the armored key.
[ -n "$reused" ] || rpmsign --define "_gpg_name $fingerprint" --addsign "$rpm_repo/$rpm_name" >/dev/null
rpmkeys --dbpath "$work/rpmdb" --import "$work/key.asc"
rpmkeys --dbpath "$work/rpmdb" --define '_pkgverify_level all' --checksig "$rpm_repo/$rpm_name" >/dev/null ||
  { say "refusing: $rpm_name is not signed by the pinned key"; exit 1; }
[ "$(rpm --dbpath "$work/rpmdb" -qp --qf '%{NAME}|%{VERSION}|%{ARCH}' "$rpm_repo/$rpm_name")" = "adea|$version|x86_64" ] ||
  { say "refusing: $rpm_name does not describe $tag"; exit 1; }
createrepo_c -q "$rpm_repo"
gpg --batch --yes --local-user "$fingerprint" --armor --detach-sign "$rpm_repo/repodata/repomd.xml"
signed_by_pin "$rpm_repo/repodata/repomd.xml.asc" "$rpm_repo/repodata/repomd.xml" ||
  { say 'refusing: the RPM metadata is not signed by the pinned key'; exit 1; }
cp -- "$work/plan/rpm/adea.repo" "$work/key.asc" "$out/rpm/adea/"
mv -- "$out/rpm/adea/key.asc" "$out/rpm/adea/adea.gpg"
say "staged the DNF repository for $tag"

# APT: the shared stager. apt reads a .gpg keyring only in binary form.
bun -e '
  const fs = require("node:fs"), [input, output, tag] = process.argv.slice(1)
  const policy = JSON.parse(fs.readFileSync(input, "utf8"))
  const assetName = policy.assetName.replace("{tag}", tag)
  fs.writeFileSync(output, JSON.stringify({ ...policy, assetName, suite: "stable" }))' \
  "$policy/apt-repository.json" "$work/apt.json" "$tag"
mkdir -p "$out/apt"
bun "$cli" stage-apt-repository "$tag" "$work/apt.json" "$work/release.json" "$work/sources/$deb" \
  "$out/apt/adea" "$GNUPGHOME" "$fingerprint" >/dev/null
signed_by_pin "$out/apt/adea/dists/stable/InRelease" ||
  { say 'refusing: the APT metadata is not signed by the pinned key'; exit 1; }
rm -f -- "$out/apt/adea/STAGED"
cp -- "$work/plan/apt/adea-desktop.sources" "$out/apt/adea/"
gpg --batch --export "$fingerprint" > "$out/apt/adea/adea.gpg"
say "staged the APT repository for $tag"

# Packages and content-addressed files first, then what names them, the signed index last.
plan_uploads() { # <apt|rpm>
  bun -e '
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
    const [out, id] = process.argv.slice(1)
    const immutable = (key) => /\/by-hash\/|\.deb$|\.rpm$|\/repodata\/[0-9a-f]{64}-[^/]+$/.test(key)
    const last = ["Release", "Release.gpg", "InRelease", "repomd.xml.asc", "repomd.xml"]
    const rank = (key) => (immutable(key) ? 0 : 1 + last.indexOf(path.basename(key)) + 1)
    const keys = fs.readdirSync(path.join(out, id), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(out, path.join(entry.parentPath, entry.name)))
      .toSorted((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))
    const objects = keys.map((key) => {
      const hash = crypto.createHash("sha256"), file = fs.openSync(path.join(out, key), "r")
      const chunk = Buffer.alloc(1 << 20)
      let size = 0
      for (let n; (n = fs.readSync(file, chunk)) > 0; size += n) hash.update(chunk.subarray(0, n))
      fs.closeSync(file)
      return { key, size, sha256: hash.digest("hex"), contentType: "application/octet-stream",
        cacheControl: immutable(key) ? "public, max-age=31536000, immutable" : "no-cache" }
    })
    fs.writeFileSync(path.join(out, "upload-plan.json"), JSON.stringify({ objects }, null, 2) + "\n")' "$out" "$1"
}
publish() { # <apt|rpm> <state>
  plan_uploads "$1"
  if publishes "$2"; then
    upload content
    say "published the $1 repository for $tag"
  else
    say "$1 is $2; built and checked, nothing uploaded"
  fi
  mv -- "$out/upload-plan.json" "$out/upload-plan-$1.json"
}
publish apt "$apt_state"
publish rpm "$rpm_state"
