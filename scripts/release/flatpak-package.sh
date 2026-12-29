#!/usr/bin/env bash
# Builds Adea's Flatpak from a published release, to prove the recipe (adea#501). It publishes,
# signs and uploads nothing: the Flatpak channel stays deferred in channel-rollout.json.
#
#   flatpak-package.sh <new-output-dir> [--feed <https base>] [--tag <tag>]
#
# Without --tag it takes the newest Daily. The release's own linux-x64 archive is the payload, checked
# against its release.json. The recipe is staged by the same code that stages it for a release.
# flatpak-builder needs user namespaces, so .github/workflows/flatpak-package.yml runs it.
#
# It writes Adea-<tag>-linux-x64.flatpak, its .sha256, the staged recipe/ and build.log.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
recipe="$root/apps/desktop/release-policy/flatpak"
app=dev.adea.desktop
say() { printf '%s\n' "$*"; }
usage() { say 'usage: flatpak-package.sh <new-output-dir> [--feed <base>] [--tag <tag>]' >&2; exit 2; }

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
[[ "$feed" = https://* ]] || usage
[ -z "$tag" ] || [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { say "refusing: invalid release tag $tag"; exit 1; }

for tool in bun curl flatpak flatpak-builder bwrap; do
  command -v "$tool" >/dev/null || { say "refusing: $tool is not installed"; exit 1; }
done
bwrap --unshare-user --unshare-net --ro-bind / / --proc /proc --dev /dev true ||
  { say 'refusing: this machine does not allow user namespaces, which flatpak-builder needs'; exit 1; }

mkdir "$out"
work=$(mktemp -d "${TMPDIR:-/tmp}/adea-flatpak.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
fetch() { curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' -o "$2" "$feed/$1"; }

if [ -z "$tag" ]; then
  fetch channels/daily.json "$work/daily.json"
  tag=$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).tag)' "$work/daily.json")
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { say "refusing: invalid release tag $tag"; exit 1; }
fi
fetch "$tag/release.json" "$work/release.json"

# The recipe names the archive by its public address, size and digest. flatpak-builder checks those.
(cd "$root/apps/desktop" && bun -e '
  import { stageFlatpakRecipe } from "@adea-ai/app-framework-release-tools"
  const [manifest, target, recipe, base, tag, app] = process.argv.slice(1)
  const release = await Bun.file(manifest).json()
  if (release.tag !== tag) throw new Error("release.json does not describe " + tag)
  const rows = release.assets.filter((asset) => asset.name === `Adea-${tag}-linux-x64.tar.zst`)
  if (rows.length !== 1) throw new Error("the release has no linux-x64 archive")
  const { name, size, sha256 } = rows[0]
  await stageFlatpakRecipe(target, recipe, base, tag, { name, size, sha256 }, {}, app)
' "$work/release.json" "$out/recipe" "$recipe" "$feed/" "$tag" "$app")

say "building the Flatpak of $tag"
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak-builder --user --install-deps-from=flathub --disable-rofiles-fuse --force-clean \
  --repo="$work/repo" --state-dir="$work/state" "$work/build" "$out/recipe/$app.json" \
  > "$out/build.log" 2>&1 || { tail -n 40 "$out/build.log"; say 'refusing: flatpak-builder failed'; exit 1; }

bundle="Adea-$tag-linux-x64.flatpak"
flatpak build-bundle "$work/repo" "$out/$bundle" "$app"
(cd "$out" && sha256sum "$bundle" > "$bundle.sha256")
say "built $bundle ($(stat -c %s "$out/$bundle") bytes); nothing was published"
