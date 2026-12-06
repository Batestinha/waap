#!/bin/sh
# Builds the primary device's Wayland viewport for the host's Weston 14:
#   wabp-viewport.so       the Weston module (input seat, capture authority, clipboard)
#   wabp-viewport-bridge   the bridge the primary-device sidecar connects to
#   headless-backend.so    with WESTON_SRC: Weston 14.0.2's headless backend plus weston-headless/'s patch,
#                          which lets the output change size while it runs (the console's viewer picks it).
#                          Weston loads it in place of its own through WESTON_MODULE_MAP; nothing installed
#                          by the distribution is replaced.
#   kiosk-shell.so         with WESTON_SRC: Weston 14.0.2's kiosk-shell plus weston-kiosk-shell/'s patch, which
#                          keeps Waydroid's window on the output when that changes size and tells Waydroid
#                          every new size (see the patch). Loaded the same way, next to the backend.
#
# Needs gcc and the headers of libweston-14, libwayland (with wayland-scanner), libjpeg-turbo, pixman,
# xkbcommon and libdrm; the backend also needs cairo's headers, wayland-protocols and patch(1). The
# headers can come unpacked instead of installed:
#   mkdir sysroot debs && cd debs && apt-get download libweston-14-dev libwayland-dev libwayland-bin \
#     libjpeg-turbo8-dev libpixman-1-dev libxkbcommon-dev libdrm-dev libcairo2-dev wayland-protocols \
#     && for f in *.deb; do dpkg-deb -x "$f" ../sysroot; done
#   SYSROOT=$PWD/../sysroot WESTON_SRC=/path/to/weston-14.0.2 ./build.sh
# WESTON_SRC is the unpacked upstream tarball weston_14.0.2.orig.tar.xz, sha256
# b47216b3530da76d02a3a1acbf1846a9cd41d24caa86448f9c46f78f20b6e0ac (Ubuntu 26.04's 14.0.2-5 patches only
# Weston's build system, so its code is this). Another Weston needs the patch checked against it first.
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

built="$out/wabp-viewport.so $out/wabp-viewport-bridge"

if [ -n "${WESTON_SRC:-}" ]; then
  src=$WESTON_SRC
  protocol=$root/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml
  [ -e "$protocol" ] || protocol=/usr/share/wayland-protocols/stable/presentation-time/presentation-time.xml
  for need in "$src/libweston/backend-headless/headless.c" "$src/libweston/libweston-internal.h" "$protocol" \
      "$inc/cairo/cairo.h" "$lib/libpixman-1.so.0"; do
    [ -e "$need" ] || { echo "missing $need" >&2; exit 1; }
  done
  grep -q "^project('weston',\$" "$src/meson.build" && grep -q "version: '14.0.2'" "$src/meson.build" \
    || { echo "$src is not Weston 14.0.2" >&2; exit 1; }
  backend=$out/weston-headless
  rm -rf "$backend" && mkdir -p "$backend/libweston/backend-headless"
  cp "$src/libweston/backend-headless/headless.c" "$backend/libweston/backend-headless/"
  patch -s -d "$backend" -p1 < "$here/weston-headless/headless-switch-mode.patch"
  "$scanner" server-header "$protocol" "$backend/presentation-time-server-protocol.h"
  # Weston's own include order: its private headers, then the installed libweston-14 ones (version.h).
  backend_includes="-I$here/weston-headless -I$backend -I$src/libweston -I$src -I$src/include \
    -I$inc -I$inc/libweston-14 -I$inc/pixman-1 -I$inc/libdrm -I$inc/cairo -I$inc/x86_64-linux-gnu"
  # shellcheck disable=SC2086
  gcc -std=gnu11 -O2 -g -Wall -Wno-unused-parameter -Wno-missing-field-initializers -D_FORTIFY_SOURCE=2 \
    -fstack-protector-strong -fPIC -shared -fvisibility=hidden $backend_includes \
    -o "$out/headless-backend.so" "$backend/libweston/backend-headless/headless.c" \
    "$here/weston-headless/without-decorations.c" \
    $ldflags "$lib/libweston-14.so.0" "$lib/libwayland-server.so.0" "$lib/libpixman-1.so.0" -lm
  # wabp-primary-weston.sh loads it only for this exact Weston.
  echo 14.0.2 > "$out/headless-backend.so.weston-version"
  built="$built $out/headless-backend.so"

  [ -e "$lib/weston/libexec_weston.so.0" ] || { echo "missing $lib/weston/libexec_weston.so.0" >&2; exit 1; }
  shell=$out/weston-kiosk-shell
  rm -rf "$shell" && mkdir -p "$shell/kiosk-shell"
  for f in kiosk-shell.c kiosk-shell.h kiosk-shell-grab.c kiosk-shell-grab.h; do
    cp "$src/kiosk-shell/$f" "$shell/kiosk-shell/"
  done
  patch -s -d "$shell" -p1 < "$here/weston-kiosk-shell/kiosk-shell-waydroid-resize.patch"
  shell_includes="-I$here/weston-headless -I$shell/kiosk-shell -I$src -I$src/include \
    -I$inc -I$inc/libweston-14 -I$inc/pixman-1 -I$inc/libdrm -I$inc/x86_64-linux-gnu"
  # Weston's own kiosk-shell.so finds libexec_weston next to it ($ORIGIN); this one is elsewhere.
  # shellcheck disable=SC2086
  gcc -std=gnu11 -O2 -g -Wall -Wno-unused-parameter -Wno-missing-field-initializers -D_FORTIFY_SOURCE=2 \
    -fstack-protector-strong -fPIC -shared -fvisibility=hidden $shell_includes \
    -o "$out/kiosk-shell.so" "$shell/kiosk-shell/kiosk-shell.c" "$shell/kiosk-shell/kiosk-shell-grab.c" \
    $ldflags -Wl,-rpath,"$lib/weston" "$lib/weston/libexec_weston.so.0" "$lib/libweston-14.so.0" \
    "$lib/libwayland-server.so.0" -lm
  echo 14.0.2 > "$out/kiosk-shell.so.weston-version"
  built="$built $out/kiosk-shell.so"
fi

# shellcheck disable=SC2086
sha256sum $built
