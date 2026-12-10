#!/bin/sh
# Builds Silver Rabbit, a Zygisk module for Waydroid's x86_64 zygote: a modified build of a GPL-3.0-or-later
# program (see LICENSE and NOTICES in the zip), from a pinned source commit with this folder's seven patches.
# Needs git, python3, patch, rustup's nightly toolchain with the x86_64-linux-android and i686-linux-android
# targets (rustup target add --toolchain nightly x86_64-linux-android i686-linux-android: the second is for
# Waydroid's 32-bit zygote), cargo-ndk (cargo install cargo-ndk --locked)
# and an Android NDK in ANDROID_NDK_HOME. The release build is fat LTO: expect one link step of 1-2 GB.
# SOURCE_REPO may name a copy of the source repository; the build checks that it has the pinned commit.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$here/build}
jobs=${JOBS:-2}
repo=${SOURCE_REPO:-https://github.com/Seyud/device_faker.git}
tag=v1.7.0
commit=9ce1894f346a1ba60000a870df7904458fa1bc18
platform=31
patches="prop-backend-aarch64-only.patch silver-rabbit-names.patch silver-rabbit-random.patch silver-rabbit-hold.patch silver-rabbit-direct.patch silver-rabbit-assign.patch silver-rabbit-gpu.patch silver-rabbit-reservation-lock.patch"
# module.prop's version, set by silver-rabbit-reservation-lock.patch
version=v1.7.0-wabp.8

[ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "$ANDROID_NDK_HOME" ] || { echo "set ANDROID_NDK_HOME to an Android NDK" >&2; exit 1; }
for need in git python3 patch rustup cargo; do
  command -v "$need" >/dev/null || { echo "missing $need" >&2; exit 1; }
done
for target in x86_64-linux-android i686-linux-android; do
  rustup target list --installed --toolchain nightly 2>/dev/null | grep -qx "$target" \
    || { echo "missing: rustup target add --toolchain nightly $target" >&2; exit 1; }
done
cargo ndk --version >/dev/null 2>&1 || { echo "missing: cargo install cargo-ndk --locked" >&2; exit 1; }

mkdir -p "$out"
src=$out/silver-rabbit-src
rm -rf "$src"
git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" "$repo" "$src"
[ "$(git -C "$src" rev-parse HEAD)" = "$commit" ] || { echo "$tag in $repo is not $commit" >&2; exit 1; }
for p in $patches; do
  patch -s -d "$src" -p1 < "$here/$p"
done

idle="nice -n 10"
command -v ionice >/dev/null && idle="$idle ionice -c3"
(cd "$src" && RUSTFLAGS="-C default-linker-libraries" $idle \
  cargo +nightly ndk --platform "$platform" -t x86_64 -t x86 build --release --locked -j "$jobs")
so=$src/target/x86_64-linux-android/release/libzygisk.so
so32=$src/target/i686-linux-android/release/libzygisk.so
for f in "$so" "$so32"; do
  [ -f "$f" ] || { echo "the build did not produce $f" >&2; exit 1; }
done

result=$out/silver_rabbit-$version-x86_64.zip
python3 -I - "$src" "$so" "$so32" "$result.part" "$commit" "$patches" <<'EOF'
import pathlib
import sys
import zipfile

src, so, so32, target, commit, patches = sys.argv[1:]
src = pathlib.Path(src)
module = src / 'module'
note = f'''Silver Rabbit is a modified version of the program named in NOTICES, which is free software
under the GNU General Public License version 3 or later (see LICENSE). Its copyright notice is in
NOTICES and stays with every copy.

Changes, made for WABP's primary device in December 2026:
- renamed: module id silver_rabbit, data in /data/adb/silver_rabbit;
- built for x86_64 and x86 (zygisk/x86_64.so, zygisk/x86.so), with the property-backend decoder, which reads AArch64
  machine code, turned off there so that the existing in-place copy-on-write fallback is used;
- a random device for the apps use.toml's [random] apps names (any installed package that runs
  as an app's uid), or for every user app, that config.toml does not name, picked by the companion
  when the app's first process starts and kept in random.json; an app whose random device
  cannot be applied in full does not start;
- each spoofed app gets private copies of the property files and build.prop files in a mount
  namespace of its own, mapped over its existing ones too, with the properties that tell of
  Waydroid or LineageOS removed; Build.TYPE, TAGS, HOST, USER and TIME follow its properties;
- each spoofed app's identity is its device and its exit (a WireGuard tunnel on the host, which
  the host's silver-rabbit-net brings up), recorded together in random.json; the
  companion routes the app's uid into its exit before the app starts, and an app whose exit
  cannot be given does not start; identities the host names direct keep Android's own network, and one the host assigns an exit gets
  that exit;
- each identity also sees a machine of its own, set up in its app's process before the app runs:
  its own network namespace (behind its exit), hostname, boot id and boot time (a time
  namespace), kernel version, processor and memory, a /proc that hides other processes and the
  machine's files, and a /sys with only the processors, cgroups, BPF maps and GPU;
- each identity's app starts at its own time in the first minutes after Android starts, and is
  sent the boot it missed then, so that the apps do not all come up in the same seconds;
- the arm64 library and the WebUI are left out.

Corresponding source: commit {commit} of the original program, with
{", ".join(patches.split())} from WABP's ops/primary-device/host/silver-rabbit applied.
'''
skip = {'.gitignore', 'zygisk/arm64-v8a.so'}
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as out:
    for path in sorted(module.rglob('*')):
        name = path.relative_to(module).as_posix()
        if path.is_file() and name not in skip:
            out.write(path, name)
    out.write(so, 'zygisk/x86_64.so')
    out.write(so32, 'zygisk/x86.so')
    out.write(src / 'LICENSE', 'LICENSE')
    out.write(src / 'NOTICES', 'NOTICES')
    out.writestr('SILVER-RABBIT.txt', note)
EOF
mv "$result.part" "$result"
sha256sum "$result"
