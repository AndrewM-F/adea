#!/usr/bin/env bash
# Checks, signs and publishes Adea's Flatpak repository for the current Stable release (adea#501). It
# runs in the linux-package-feeds job, beside the APT, DNF and pacman repositories.
#
#   flatpak-repository.sh <new-output-dir> [--feed <https base>] [--tag <tag>] [--package <file>]
#
# flatpak-builder needs user namespaces, which our own jobs refuse, so the hosted workflow
# .github/workflows/flatpak-package.yml builds and installs the package and this script takes it from
# there (--package takes a local file instead). Before the signing key is used, the package must have
# exactly the permissions of the recipe in this checkout, and its copy of Adea must be, byte for byte,
# the release's own archive. The rest of it is a start script, a small helper and the tray libraries.
#
# The repository uploads only when its channel is `live` in channel-rollout.json,
# ADEA_CHANNELS_PUBLISH=1 and the feed credentials are set. Otherwise it is still built, signed and
# checked.
#
# Environment:
#   ADEA_PACKAGING_GPG_KEY_B64   base64 of the ASCII-armored packaging private key; without it this
#                                script stages nothing and succeeds
#   WINGET_GITHUB_TOKEN          reads the hosted package from the GitHub mirror
#   CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   release feed credentials
#   R2_BUCKET                    default adea-releases
#   ADEA_FEEDS_ROLLOUT           test override of the rollout policy file
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
rollout=${ADEA_FEEDS_ROLLOUT:-$root/apps/desktop/release-policy/channel-rollout.json}
recipe_tool="$root/scripts/release/flatpak-recipe.ts"
bucket=${R2_BUCKET:-adea-releases}
app=dev.adea.desktop
ref=app/$app/x86_64/stable
base=https://adea.dev/releases/flatpak
flathub=https://dl.flathub.org/repo/flathub.flatpakrepo
say() { printf '%s\n' "$*"; }
sha256() { sha256sum "$1" | cut -d' ' -f1; }
usage() { say 'usage: flatpak-repository.sh <new-output-dir> [--feed <base>] [--tag <tag>] [--package <file>]' >&2; exit 2; }

out=${1:-}
[[ "$out" = /* ]] || usage
shift
feed=https://adea.dev/releases/adea tag='' package=''
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --feed) feed=${2%/} ;;
    --tag) tag=$2 ;;
    --package) package=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ "$feed" = https://* ]] || usage

if [ -z "${ADEA_PACKAGING_GPG_KEY_B64:-}" ]; then
  say 'skipped: ADEA_PACKAGING_GPG_KEY_B64 is not set'
  exit 0
fi
read -r state fingerprint < <(bun -e '
  const { channels } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
  const row = channels.find((channel) => channel.id === "flatpak")
  if (!/^[A-F0-9]{40}$/.test(row.keyFingerprint ?? "")) throw new Error("no pinned key")
  console.log(row.state, row.keyFingerprint)' "$rollout") ||
  { say 'refusing: the rollout policy does not pin the packaging key'; exit 1; }
live=
if [ "$state" = live ] && [ "${ADEA_CHANNELS_PUBLISH:-}" = 1 ]; then live=1; fi

for tool in bun curl flatpak gpg ostree tar zstd; do
  command -v "$tool" >/dev/null || { say "refusing: $tool is not installed"; exit 1; }
done
if [ -n "$live" ]; then
  for name in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    [ -n "${!name:-}" ] || { say "refusing: a live repository needs $name"; exit 1; }
  done
  command -v aws >/dev/null || { say 'refusing: a live repository needs the aws CLI'; exit 1; }
fi

# Read from the pipe, so a wrong key fails here without reaching the disk.
primary=$(printf '%s' "$ADEA_PACKAGING_GPG_KEY_B64" | base64 -d |
  gpg --batch --with-colons --show-keys 2>/dev/null |
  awk -F: '$1=="sec" {want=1; next} want && $1=="fpr" {print $10; want=0}') || true
[ "$primary" = "$fingerprint" ] ||
  { say "refusing: the packaging key is ${primary:-unreadable}, not the pinned $fingerprint"; exit 1; }

mkdir "$out"
# GnuPG's agent socket needs a short path.
work=$(mktemp -d /tmp/adea-flatpak-repo.XXXXXX)
export GNUPGHOME="$work/gnupg"
cleanup() {
  gpgconf --kill all >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fetch() { # <key> <file>; exit 44 when the feed has no such file
  local status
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
name="Adea-$tag-linux-x64"
fix="run the Flatpak package workflow on the GitHub mirror with the tag $tag"

if [ -z "$package" ]; then
  found=0
  bun "$recipe_tool" fetch "$tag" "$work/hosted" || found=$?
  if [ "$found" = 44 ]; then
    [ -z "$live" ] || { say "refusing: there is no built Flatpak of $tag; $fix"; exit 1; }
    say "there is no built Flatpak of $tag; nothing to sign"
    exit 0
  fi
  [ "$found" = 0 ] || { say 'refusing: could not read the built Flatpak'; exit 1; }
  package="$work/hosted/$name.flatpak"
  (cd "$work/hosted" && sha256sum --check --strict --quiet "$name.flatpak.sha256") ||
    { say 'refusing: the built Flatpak differs from its digest'; exit 1; }
fi
[ -f "$package" ] || { say "refusing: $package is not a file"; exit 1; }

# What the package must be: this checkout's recipe for the release's exact archive.
fetch "$tag/release.json" "$work/release.json" || { say "refusing: could not read $tag/release.json"; exit 1; }
bun "$recipe_tool" stage "$work/release.json" "$work/recipe" "$feed/" "$tag"
read -r size digest published < <(bun -e '
  const [path, name] = process.argv.slice(1)
  const { assets, publishedAt } = JSON.parse(require("node:fs").readFileSync(path, "utf8"))
  const asset = assets.find((row) => row.name === name)
  console.log(asset.size, asset.sha256, publishedAt)' "$work/release.json" "$name.tar.zst")
fetch "$tag/$name.tar.zst" "$work/release.tar.zst" || { say "refusing: could not fetch $name.tar.zst"; exit 1; }
[ "$(stat -c %s "$work/release.tar.zst")" = "$size" ] && [ "$(sha256 "$work/release.tar.zst")" = "$digest" ] ||
  { say "refusing: $name.tar.zst differs from the release manifest"; exit 1; }

hosted="$work/hosted-repo"
ostree --repo="$hosted" init --mode=bare-user-only
flatpak build-import-bundle --no-update-summary "$hosted" "$package" >/dev/null
[ "$(ostree --repo="$hosted" refs)" = "$ref" ] || { say "refusing: the package is not $ref"; exit 1; }
ostree --repo="$hosted" fsck --quiet >/dev/null
ostree --repo="$hosted" checkout --user-mode "$ref" "$work/built"

bun "$recipe_tool" check-metadata "$work/recipe/$app.json" "$work/built/metadata" ||
  { say "refusing: the package does not have the recipe's permissions; $fix"; exit 1; }
mkdir "$work/release"
tar --zstd -xf "$work/release.tar.zst" -C "$work/release"
[ "$(cat "$work/release/Adea/Resources/app/.adea-linux-package" 2>/dev/null || true)" != flatpak ] ||
  { say 'refusing: the release already carries the Flatpak marker'; exit 1; }
printf 'flatpak\n' > "$work/release/Adea/Resources/app/.adea-linux-package"
listing() { (cd "$1" && find . -printf '%P\t%y\t%l\n' | LC_ALL=C sort; find . -type f -perm /111 -printf 'x\t%P\n' | LC_ALL=C sort); }
diff -r --brief --no-dereference "$work/release/Adea" "$work/built/files/lib/adea" >&2 &&
  diff <(listing "$work/release/Adea") <(listing "$work/built/files/lib/adea") >&2 ||
  { say "refusing: the package's Adea is not the published $tag"; exit 1; }
# Everything this repository's own files put on the computer, or that starts a program.
for pair in "adea-flatpak:files/bin/adea" \
  "$app.desktop:files/share/applications/$app.desktop" \
  "$app.desktop:export/share/applications/$app.desktop"; do
  cmp "$work/recipe/${pair%%:*}" "$work/built/${pair#*:}" ||
    { say "refusing: ${pair#*:} differs from the recipe; $fix"; exit 1; }
done
# The release's date may be written again when it becomes Stable.
undated() { sed 's/ date="[0-9-]*"//' "$1"; }
for copy in files export; do
  cmp <(undated "$work/recipe/$app.metainfo.xml") <(undated "$work/built/$copy/share/metainfo/$app.metainfo.xml") ||
    { say "refusing: the $copy description differs from the recipe; $fix"; exit 1; }
done
unexpected=$(cd "$work/built" && find . ! -type d -printf '%P\n' | grep -vxE \
  "metadata|files/manifest\.json|files/lib/adea/.*|files/bin/adea|files/libexec/adea-host-spawn|files/lib/lib(ayatana-[a-z0-9.-]+|dbusmenu-[a-z0-9]+)\.so\.[0-9.]+|files/share/licenses/(ayatana-ido|libayatana-indicator|libayatana-appindicator|libdbusmenu)/COPYING[A-Za-z0-9.-]*|(files|export)/share/(applications/$app\.desktop|metainfo/$app\.metainfo\.xml|icons/hicolor/512x512/apps/$app\.png)|files/share/app-info/(xmls/$app\.xml\.gz|icons/flatpak/(64x64|128x128)/$app\.png)" || true)
[ -z "$unexpected" ] || { printf '%s\n' "$unexpected"; say 'refusing: the package has files the recipe does not make'; exit 1; }
say "the package holds the published $tag and the recipe's permissions"

# The commit takes the release's own time. Flatpak refuses to go back in time, so a package that was
# built again later must not look newer than the release after it.
repo="$out/flatpak/adea"
mkdir "$out/flatpak"
ostree --repo="$repo" init --mode=archive
flatpak build-commit-from --no-update-summary --src-repo="$hosted" --timestamp="$published" \
  --subject="Adea $tag" "$repo" "$ref" >/dev/null

mkdir -m 700 "$GNUPGHOME"
printf '%s' "$ADEA_PACKAGING_GPG_KEY_B64" | base64 -d | gpg --batch --quiet --import
unset ADEA_PACKAGING_GPG_KEY_B64
gpg --batch --export "$fingerprint" > "$work/key.gpg"

sign=(--gpg-sign="$fingerprint" --gpg-homedir="$GNUPGHOME")
flatpak build-sign "${sign[@]}" "$repo" "$app" stable
flatpak build-update-repo "${sign[@]}" --title=Adea --homepage=https://adea.dev \
  --default-branch=stable "$repo" >/dev/null

key=$(base64 -w0 "$work/key.gpg")
cat > "$out/flatpak/adea.flatpakrepo" <<REPO
[Flatpak Repo]
Title=Adea
Url=$base/adea/
Homepage=https://adea.dev
GPGKey=$key
REPO
cat > "$out/flatpak/$app.flatpakref" <<REF
[Flatpak Ref]
Title=Adea
Name=$app
Branch=stable
Url=$base/adea/
SuggestRemoteName=adea
Homepage=https://adea.dev
IsRuntime=false
RuntimeRepo=$flathub
GPGKey=$key
REF

# A client pulls from the repository as it will be served and trusts only the pinned key, for the
# summary and for the commit.
ostree --repo="$work/client" init --mode=bare-user-only
ostree --repo="$work/client" remote add --set=gpg-verify=true --set=gpg-verify-summary=true \
  --gpg-import="$work/key.gpg" adea "file://$repo"
ostree --repo="$work/client" pull --commit-metadata-only adea "$ref" >/dev/null ||
  { say 'refusing: a client that trusts only the pinned key cannot read the repository'; exit 1; }
say "staged the Flatpak repository for $tag"

# Everything a client reads through a name comes after what it names; the summary is last. Files
# named by their content are left to publish_objects.
bun -e '
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
  const [out] = process.argv.slice(1)
  const rank = (key) =>
    /\/objects\//.test(key) ? (key.endsWith(".commitmeta") ? 0 : 1)
    : /\/refs\//.test(key) ? 2
    : /\/summaries\//.test(key) ? 3
    : /\/summary/.test(key) ? (key.endsWith(".sig") ? 4 : 5)
    : /\.flatpak(repo|ref)$/.test(key) ? 6 : 2
  const keys = fs.readdirSync(path.join(out, "flatpak"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(out, path.join(entry.parentPath, entry.name)))
    .filter((key) => /^flatpak\/(adea\/(config$|objects\/|refs\/|summar(y|ies))|[^/]+$)/.test(key))
    .toSorted()
  const content = keys.filter((key) => /\/objects\/.*\.(filez|dirtree|dirmeta)$/.test(key))
  const objects = keys.filter((key) => !content.includes(key))
    .toSorted((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))
    .map((key) => {
      const bytes = fs.readFileSync(path.join(out, key))
      const immutable = /\/objects\/.*\.commit$/.test(key)
      return { key, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        contentType: "application/octet-stream",
        cacheControl: immutable ? "public, max-age=31536000, immutable" : "no-cache" }
    })
  fs.writeFileSync(path.join(out, "upload-plan.json"), JSON.stringify({ objects }, null, 2) + "\n")
  fs.writeFileSync(path.join(out, "content-objects.txt"), content.map((key) => key + "\n").join(""))' "$out"

dry=
# shellcheck source=scripts/release/desktop-release-feed.sh
source "$root/scripts/release/desktop-release-feed.sh"

stored_objects() { # <file>; "<key>\t<size>" of every content object the feed has
  feed_s3 list-objects-v2 --prefix flatpak/adea/objects/ --query 'Contents[].[Key,Size]' |
    grep -E '^flatpak/' > "$1" || [ "${PIPESTATUS[0]}" = 0 ]
}
# Uploads the content objects the feed lacks, many at a time. Their names are the digests of their
# uncompressed content, which every client checks, so an existing one is left alone: another version
# of zlib may have compressed the same file to other bytes.
publish_objects() {
  local key missing="$work/missing"
  stored_objects "$work/stored.tsv"
  cut -f1 "$work/stored.tsv" | LC_ALL=C sort > "$work/stored.txt"
  LC_ALL=C sort "$out/content-objects.txt" | LC_ALL=C comm -23 - "$work/stored.txt" > "$work/missing.txt"
  say "$(wc -l < "$work/missing.txt") of $(wc -l < "$out/content-objects.txt") content objects are new"
  [ -s "$work/missing.txt" ] || return 0
  while read -r key; do
    mkdir -p "$missing/${key%/*}"
    cp -- "$out/$key" "$missing/$key"
  done < "$work/missing.txt"
  AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required \
    aws s3 cp --recursive --only-show-errors --content-type application/octet-stream \
    --cache-control 'public, max-age=31536000, immutable' "$missing/" "s3://$bucket/" \
    --endpoint-url "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com"
  stored_objects "$work/stored.tsv"
  while read -r key; do
    printf '%s\t%s\n' "$key" "$(stat -c %s "$out/$key")"
  done < "$work/missing.txt" | LC_ALL=C sort > "$work/sent.tsv"
  LC_ALL=C sort "$work/stored.tsv" | LC_ALL=C comm -13 - "$work/sent.tsv" > "$work/lost.tsv"
  [ ! -s "$work/lost.tsv" ] || { cat "$work/lost.tsv"; say 'refusing: some content objects did not arrive'; exit 1; }
}
if [ -n "$live" ]; then
  publish_objects
  upload content
  say "published the Flatpak repository for $tag"
else
  say "flatpak is $state; built and checked, nothing uploaded"
fi
mv -- "$out/upload-plan.json" "$out/upload-plan-flatpak.json"
