#!/bin/sh
# Builds static bwrap + socat for one Linux arch inside Alpine and packs them with the official
# ripgrep musl binary as adea-sandbox-tools-<version>-linux-<arch>.tar.gz (bwrap, socat, rg,
# SHA256SUMS, VERSIONS, LICENSES/). The Linux release build (scripts/release/build-hosted-desktop.sh)
# runs it in alpine:3.22, and apps/desktop/scripts/sandbox-tools.ts stages the archive for the
# sandbox around downloaded apps' background processes. Every source is sha256-pinned in
# versions.env. Usage: build.sh <x86_64|aarch64>; DIST and CACHE choose the output and download
# folders (default: dist/ and cache/ beside this script).
set -eu
ARCH=$1
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/versions.env"
WORK=$(mktemp -d)
OUT="$WORK/out"
DIST=${DIST:-$HERE/dist}
CACHE=${CACHE:-$HERE/cache}
mkdir -p "$OUT/LICENSES" "$DIST" "$CACHE"

fetch() { # url sha256 file
  [ -f "$CACHE/$3" ] || { wget -q -O "$CACHE/$3.part" "$1"; mv "$CACHE/$3.part" "$CACHE/$3"; }
  echo "$2  $CACHE/$3" | sha256sum -c -
}

fetch "$BWRAP_URL" "$BWRAP_SHA256" "bubblewrap-$BWRAP_VERSION.tar.xz"
fetch "$SOCAT_URL" "$SOCAT_SHA256" "socat-$SOCAT_VERSION.tar.gz"
case "$ARCH" in
  x86_64) RG_SHA256=$RG_SHA256_X86_64 ;;
  aarch64) RG_SHA256=$RG_SHA256_AARCH64 ;;
  *) echo "unknown arch $ARCH" >&2; exit 2 ;;
esac
fetch "https://github.com/BurntSushi/ripgrep/releases/download/$RG_VERSION/ripgrep-$RG_VERSION-$ARCH-unknown-linux-musl.tar.gz" "$RG_SHA256" "ripgrep-$RG_VERSION-$ARCH.tar.gz"

if [ "$ARCH" = "$(uname -m)" ]; then
  CC=gcc; CROSS=""
else
  # Cross build: an Alpine sysroot for the target arch, compiled with clang + lld.
  SYSROOT="$WORK/sysroot"
  apk add -q -U --root "$SYSROOT" --arch "$ARCH" --initdb --keys-dir "/usr/share/apk/keys/$ARCH" \
    --repositories-file /etc/apk/repositories --no-scripts \
    musl-dev libcap-dev libcap-static linux-headers gcc
  TRIPLE="$ARCH-alpine-linux-musl"
  CC="clang --target=$TRIPLE --sysroot=$SYSROOT -fuse-ld=lld"
  CROSS="$WORK/cross.ini"
  cat > "$CROSS" <<INI
[binaries]
c = ['clang', '--target=$TRIPLE', '--sysroot=$SYSROOT', '-fuse-ld=lld']
pkg-config = 'pkg-config'
[properties]
sys_root = '$SYSROOT'
pkg_config_libdir = '$SYSROOT/usr/lib/pkgconfig'
[host_machine]
system = 'linux'
cpu_family = '$ARCH'
cpu = '$ARCH'
endian = 'little'
INI
fi

cd "$WORK"
tar --no-same-owner -xf "$CACHE/bubblewrap-$BWRAP_VERSION.tar.xz"
cd "bubblewrap-$BWRAP_VERSION"
CC="$CC" LDFLAGS="-static -s" meson setup build --buildtype=release --default-library=static \
  --prefer-static -Dselinux=disabled -Dman=disabled -Dtests=false -Dbash_completion=disabled \
  -Dzsh_completion=disabled ${CROSS:+--cross-file "$CROSS"}
ninja -C build bwrap
cp build/bwrap "$OUT/bwrap"
cp COPYING "$OUT/LICENSES/bubblewrap-COPYING"

cd "$WORK"
tar --no-same-owner -xzf "$CACHE/socat-$SOCAT_VERSION.tar.gz"
cd "socat-$SOCAT_VERSION"
if [ -n "$CROSS" ]; then
  # socat's configure runs test programs (type sizes, termios shifts) and has no cross answers,
  # so while it runs, each linked program is run through qemu user emulation (static binaries).
  cat > "$WORK/cc-qemu" <<SH
#!/bin/sh
out=a.out; prev=
for a in "\$@"; do [ "\$prev" = -o ] && out=\$a; prev=\$a; done
$CC "\$@" || exit
case " \$* " in *" -c "*|*" -E "*) exit 0 ;; esac
[ -f "\$out" ] || exit 0
mv "\$out" "\$out.real"
case "\$out" in /*) real=\$out.real ;; *) real=\$(pwd)/\$out.real ;; esac
printf '#!/bin/sh\nexec qemu-$ARCH "%s" "\$@"\n' "\$real" > "\$out"
chmod +x "\$out"
SH
  chmod +x "$WORK/cc-qemu"
  CC="$WORK/cc-qemu" LDFLAGS="-static -s" ./configure --disable-openssl --disable-readline \
    --disable-libwrap --disable-fips >/dev/null
else
  CC="$CC" LDFLAGS="-static -s" ./configure --disable-openssl --disable-readline \
    --disable-libwrap --disable-fips >/dev/null
fi
make -j"$(nproc)" CC="$CC" socat >/dev/null
cp socat "$OUT/socat"
cp COPYING "$OUT/LICENSES/socat-COPYING"

cd "$WORK"
tar --no-same-owner -xzf "$CACHE/ripgrep-$RG_VERSION-$ARCH.tar.gz"
cp "ripgrep-$RG_VERSION-$ARCH-unknown-linux-musl/rg" "$OUT/rg"
cp "ripgrep-$RG_VERSION-$ARCH-unknown-linux-musl/LICENSE-MIT" "$OUT/LICENSES/ripgrep-LICENSE-MIT"
cp "ripgrep-$RG_VERSION-$ARCH-unknown-linux-musl/UNLICENSE" "$OUT/LICENSES/ripgrep-UNLICENSE"

cd "$OUT"
chmod 0755 bwrap socat rg
for f in bwrap socat; do
  file "$f" | grep -q 'statically linked\|static-pie linked' || { file "$f"; echo "$f is not static" >&2; exit 1; }
done
sha256sum bwrap socat rg > SHA256SUMS
cat > VERSIONS <<V
bubblewrap $BWRAP_VERSION
socat $SOCAT_VERSION
ripgrep $RG_VERSION
V
NAME="adea-sandbox-tools-$TOOLS_VERSION-linux-$ARCH.tar.gz"
# Reproducible: fixed order, owner and mtime.
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -cf - bwrap socat rg SHA256SUMS VERSIONS LICENSES | gzip -n9 > "$DIST/$NAME"
cd "$DIST" && sha256sum "$NAME" | tee "$NAME.sha256"
rm -rf "$WORK"
