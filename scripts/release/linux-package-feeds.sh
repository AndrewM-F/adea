#!/usr/bin/env bash
# Builds, signs and publishes Adea's APT, DNF and pacman repositories for the current Stable release
# (adea#291). It runs in a Fedora container (the linux-package-feeds job), which has rpmbuild,
# createrepo_c, dpkg-deb, makepkg and repo-add in one place.
#
#   linux-package-feeds.sh <new-output-dir> [--feed <https base or local directory>] [--tag <tag>]
#
# The release's exact .deb and portable archive come from the feed and must match its release.json.
# The .deb goes into the APT repository unchanged. The RPM repackages the portable archive from the
# spec the shared planner renders, and the Arch package does the same from the PKGBUILD publish-arch
# renders after checking the release's signed descriptor. Neither build gets the signing key or a feed
# credential. A version's RPM and Arch package are published once: a rerun reuses the published file
# after checking its signature, because their builds are not byte-stable.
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
# Every repository is signed with one packaging key, pinned in the rollout policy.
read -r apt_state rpm_state pacman_state fingerprint < <(bun -e '
  const { channels } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const rows = ["apt", "rpm", "pacman"].map((id) => channels.find((row) => row.id === id))
  const pin = rows[0].keyFingerprint ?? ""
  if (!/^[A-F0-9]{40}$/.test(pin) || rows.some((row) => row.keyFingerprint !== pin))
    throw new Error("apt, rpm and pacman must pin the same packaging key fingerprint")
  console.log(...rows.map((row) => row.state), pin)' "$rollout") ||
  { say 'refusing: the rollout policy does not pin the packaging key'; exit 1; }

for tool in bun curl gpg dpkg-deb rpmbuild rpmsign rpmkeys createrepo_c makepkg fakeroot repo-add setpriv; do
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
arch_build=$(mktemp -d /tmp/adea-arch.XXXXXX)
export GNUPGHOME="$work/gnupg"
cleanup() {
  gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf -- "$work" "$arch_build"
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

requested=$tag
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
fetch_listed() { # <key> <file>; retries transient HTTPS misses for manifest-listed assets
  if [[ "$feed" != https://* ]]; then
    fetch "$1" "$2"
    return
  fi
  local wait
  local -a retry_delays=()
  IFS=' ' read -r -a retry_delays <<< "${ADEA_FEEDS_RETRY_DELAYS:-2 5}"
  for wait in "${retry_delays[@]}" ''; do
    if fetch "$1" "$2"; then return 0; fi
    [ -n "$wait" ] || return 1
    sleep "$wait"
  done
}

while IFS=$'\t' read -r name size digest; do
  fetch_listed "$tag/$name" "$work/sources/$name" || { say "refusing: could not fetch $name"; exit 1; }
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
if publishes "$apt_state" || publishes "$rpm_state" || publishes "$pacman_state"; then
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

# Arch: the framework renders the PKGBUILD only for the current release of archPackage's channel, whose
# signed descriptor binds the archive. A tag named by hand is checked on the channel it was cut for.
arch_prefix=arch/adea/x86_64
arch_repo="$out/$arch_prefix"
arch_package="adea-bin-$version-1-x86_64.pkg.tar.zst"
mkdir -p "$arch_repo" "$work/arch"
bun -e '
  const fs = require("node:fs"), [config, release, output, requested] = process.argv.slice(1)
  const read = (path) => JSON.parse(fs.readFileSync(path, "utf8")), policy = read(config)
  if (requested) policy.archPackage.channel = read(release).channel ?? "daily"
  fs.writeFileSync(output, JSON.stringify(policy))' \
  "$root/apps/desktop/release-config.json" "$work/published.json" "$work/release-config.json" "$requested"
# publish-arch downloads the licence from GitLab without retrying a rate limit.
for wait in 20 60 ''; do
  if bun "$cli" publish-arch "$work/release-config.json" "$tag" --dry-run --print "$work/arch" > "$work/arch.log"; then break; fi
  [ -n "$wait" ] || { say 'refusing: the Arch package was not rendered'; exit 1; }
  sleep "$wait"
done
[ -f "$work/arch/PKGBUILD" ] && [ -f "$work/arch/install.sh" ] ||
  { say "refusing: the Arch package was not rendered: $(head -c 400 "$work/arch.log")"; exit 1; }
grep -qxF "Server = https://adea.dev/releases/arch/adea/\$arch" "$work/arch/pacman.conf" ||
  { say 'refusing: pacman.conf does not point at the published repository'; exit 1; }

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

# Arch: the same, from the rendered PKGBUILD.
arch_reused= arch_signed=
if publishes "$pacman_state"; then
  existing=$(feed_object_head "$arch_prefix/$arch_package")
  if [ -n "$existing" ]; then
    feed_s3 get-object --key "$arch_prefix/$arch_package" "$arch_repo/$arch_package" >/dev/null
    arch_reused=1
    say "reusing the published $arch_package"
    # An interrupted run may have stored the package without its signature.
    existing=$(feed_object_head "$arch_prefix/$arch_package.sig")
    if [ -n "$existing" ]; then
      feed_s3 get-object --key "$arch_prefix/$arch_package.sig" "$arch_repo/$arch_package.sig" >/dev/null
      arch_signed=1
    fi
  fi
fi
if [ -z "$arch_reused" ]; then
  say "building $arch_package"
  cp -- "$work/arch/PKGBUILD" "$work/sources/$archive" "$arch_build/"
  # Arch's own packaging options; Fedora's defaults differ.
  cat > "$arch_build/makepkg.conf" <<'CONF'
source /etc/makepkg.conf
CARCH=x86_64
CHOST=x86_64-pc-linux-gnu
OPTIONS=(strip docs !libtool !staticlibs emptydirs zipman purge !debug !lto !autodeps)
COMPRESSZST=(zstd -c -T0 -19 -)
PKGEXT=.pkg.tar.zst
CONF
  # makepkg refuses to run as root, so the CI container builds as an account that owns nothing else.
  as_builder=()
  if [ "$(id -u)" = 0 ]; then
    chown -R 65534:65534 "$arch_build"
    as_builder=(setpriv --reuid=65534 --regid=65534 --clear-groups)
  fi
  (cd "$arch_build" && "${as_builder[@]}" env -i PATH="$PATH" HOME="$arch_build" LANG=C.UTF-8 \
    PACKAGER='Adea <release at adea dot dev>' makepkg --config "$arch_build/makepkg.conf" --nodeps --noconfirm) \
    > "$out/makepkg.log" 2>&1 || { tail -30 "$out/makepkg.log"; say 'refusing: makepkg failed'; exit 1; }
  [ -f "$arch_build/$arch_package" ] && [ ! -L "$arch_build/$arch_package" ] ||
    { say "refusing: makepkg did not write $arch_package"; exit 1; }
  install -m 0644 -- "$arch_build/$arch_package" "$arch_repo/$arch_package"
  rm -rf -- "$arch_build"
fi
# repo-add reads the package, so the index is built before the private key is on disk too.
(cd "$arch_repo" && LC_ALL=C.UTF-8 repo-add --quiet adea.db.tar.gz "$arch_package" >/dev/null)
arch_listed=$(tar -xzOf "$arch_repo/adea.db.tar.gz" "adea-bin-$version-1/desc")
grep -qxF "$(sha256 "$arch_repo/$arch_package")" <<<"$arch_listed" ||
  { say "refusing: the pacman index does not list $arch_package"; exit 1; }
# The feed has no symlinks: store the indexes under the names pacman asks for.
for index in db files; do
  rm -f -- "$arch_repo/adea.$index"
  cp -- "$arch_repo/adea.$index.tar.gz" "$arch_repo/adea.$index"
done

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

# pacman: a detached signature for the package and for each index.
[ -n "$arch_signed" ] ||
  gpg --batch --local-user "$fingerprint" --output "$arch_repo/$arch_package.sig" --detach-sign "$arch_repo/$arch_package"
for index in adea.db adea.files; do
  gpg --batch --local-user "$fingerprint" --output "$arch_repo/$index.sig" --detach-sign "$arch_repo/$index"
  cp -- "$arch_repo/$index.sig" "$arch_repo/$index.tar.gz.sig"
done
for name in "$arch_package" adea.db adea.db.tar.gz adea.files adea.files.tar.gz; do
  signed_by_pin "$arch_repo/$name.sig" "$arch_repo/$name" ||
    { say "refusing: $name is not signed by the pinned key"; exit 1; }
done
cp -- "$work/arch/install.sh" "$work/arch/pacman.conf" "$arch_repo/"
cp -- "$work/key.asc" "$arch_repo/adea.gpg"
say "staged the pacman repository for $tag"

# Packages and content-addressed files first, then what names them, the signed index last.
plan_uploads() { # <apt|rpm|arch>
  bun -e '
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
    const [out, id] = process.argv.slice(1)
    const immutable = (key) => /\/by-hash\/|\.deb$|\.rpm$|\.pkg\.tar\.zst(?:\.sig)?$|\/repodata\/[0-9a-f]{64}-[^/]+$/.test(key)
    const last = ["Release", "Release.gpg", "InRelease", "repomd.xml.asc", "repomd.xml", "adea.db.sig", "adea.db"]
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
publish() { # <apt|rpm|arch> <state>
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
publish arch "$pacman_state"
