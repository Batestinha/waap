#!/bin/sh
# Builds the primary device's Wayland viewport for the host's Weston 14:
#   wabp-viewport.so       the Weston module (input seat, capture authority, clipboard)
#   wabp-viewport-bridge   the bridge the primary-device sidecar connects to
#
# Needs gcc and the headers of libweston-14, libwayland (with wayland-scanner), libjpeg-turbo, pixman,
# xkbcommon and libdrm. They can come unpacked instead of installed:
#   mkdir sysroot debs && cd debs && apt-get download libweston-14-dev libwayland-dev libwayland-bin \
#     libjpeg-turbo8-dev libpixman-1-dev libxkbcommon-dev libdrm-dev && for f in *.deb; do dpkg-deb -x "$f" ../sysroot; done
#   SYSROOT=$PWD/../sysroot ./build.sh
# It links against the host's own runtime libraries, so build it on the host that runs Weston.
# Output goes to $OUT (default ./build next to this script).
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$here/build}
root=${SYSROOT:-}
inc=$root/usr/include
lib=/usr/lib/x86_64-linux-gnu
scanner=$root/usr/bin/wayland-scanner
[ -x "$scanner" ] || scanner=$(command -v wayland-scanner)
xml=$root/usr/share/libweston-14/protocols/weston-output-capture.xml

for need in "$inc/libweston-14/libweston/libweston.h" "$inc/jpeglib.h" "$inc/wayland-client.h" "$xml" \
    "$lib/libweston-14.so.0" "$lib/libwayland-server.so.0" "$lib/libwayland-client.so.0" "$lib/libjpeg.so.8"; do
  [ -e "$need" ] || { echo "missing $need" >&2; exit 1; }
done

mkdir -p "$out"
"$scanner" client-header "$xml" "$out/weston-output-capture-client-protocol.h"
"$scanner" private-code "$xml" "$out/weston-output-capture-protocol.c"

cflags="-std=gnu11 -O2 -g -Wall -Wextra -Wno-unused-parameter -Werror -D_FORTIFY_SOURCE=2 -fstack-protector-strong"
includes="-I$here -I$out -I$inc -I$inc/libweston-14 -I$inc/pixman-1 -I$inc/libdrm -I$inc/x86_64-linux-gnu"
ldflags="-Wl,-z,relro,-z,now -Wl,--as-needed"

# shellcheck disable=SC2086
gcc $cflags -fPIC -shared $includes -o "$out/wabp-viewport.so" "$here/wabp-viewport-module.c" \
  $ldflags "$lib/libweston-14.so.0" "$lib/libwayland-server.so.0" -lpthread -lm
# shellcheck disable=SC2086
gcc $cflags -fPIE -pie $includes -o "$out/wabp-viewport-bridge" "$here/wabp-viewport-bridge.c" \
  "$out/weston-output-capture-protocol.c" $ldflags "$lib/libwayland-client.so.0" "$lib/libjpeg.so.8"

sha256sum "$out/wabp-viewport.so" "$out/wabp-viewport-bridge"
