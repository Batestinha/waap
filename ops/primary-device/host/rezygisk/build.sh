#!/bin/sh
# Builds ReZygisk v1.0.0 with WABP's fixes (rezygisk-wabp.patch: without them Android hangs at about one boot in
# eight here), a modified build of a GPL-3.0 program (see webroot/LICENSE and WABP-CHANGES.txt in the zip), from a
# pinned source commit. Needs git, make, patch, zip, python3 and Android NDK r29 in ANDROID_NDK_HOME (upstream's
# common.mk names 29.0.13113456). A small C build: seconds, little memory.
# SOURCE_REPO may name a copy of the source repository; the build checks that it has the pinned commit.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$here/build}
repo=${SOURCE_REPO:-https://github.com/PerformanC/ReZygisk.git}
tag=v1.0.0
commit=333d423cde1a959958d9fce380bd017cf6c1cf64
# Pinned by the commit above (git submodule status).
csoloader=4cf67b87a8d39e765073a63fea148e6d409e4554
plti=bc9319d1ca91fb9ca01f9e741e6a89cbf55115f7
version=v1.0.0-wabp.1
code=515

[ -n "${ANDROID_NDK_HOME:-}" ] && [ -x "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ] \
  || { echo "set ANDROID_NDK_HOME to an Android NDK (r29)" >&2; exit 1; }
for need in git make patch zip python3; do
  command -v "$need" >/dev/null || { echo "missing $need" >&2; exit 1; }
done

mkdir -p "$out"
src=$out/rezygisk-src
rm -rf "$src"
git -c advice.detachedHead=false clone -q --depth 1 --branch "$tag" "$repo" "$src"
[ "$(git -C "$src" rev-parse HEAD)" = "$commit" ] || { echo "$tag in $repo is not $commit" >&2; exit 1; }
git -C "$src" submodule --quiet update --init
[ "$(git -C "$src/loader/src/external/csoloader" rev-parse HEAD)" = "$csoloader" ] \
  && [ "$(git -C "$src/loader/src/external/plti" rev-parse HEAD)" = "$plti" ] \
  || { echo "the submodules are not at the pinned commits" >&2; exit 1; }
patch -s -d "$src" -p1 < "$here/rezygisk-wabp.patch"

idle="nice -n 10"
command -v ionice >/dev/null && idle="$idle ionice -c3"
short=$(git -C "$src" rev-parse --short=7 HEAD)
(cd "$src" && $idle make release NDK_PATH="$ANDROID_NDK_HOME" VER_NAME="$version" VER_CODE="$code" \
  COMMIT_HASH="$short" BUILD_DIR="$src/build")
built=$src/build/out/ReZygisk-$version-$code-$short-release.zip
[ -f "$built" ] || { echo "the build did not produce $built" >&2; exit 1; }

result=$out/ReZygisk-$version.zip
python3 -I - "$built" "$result.part" "$commit" "$here/rezygisk-wabp.patch" <<'EOF'
import sys
import zipfile

built, target, commit, patch = sys.argv[1:]
changes = open(patch).read().split('\ndiff --git', 1)[0].strip()
note = f'''This ReZygisk is a modified version of ReZygisk v1.0.0 by The PerformanC Organization, which is
free software under the GNU General Public License version 3 (see webroot/LICENSE).

Modified for WABP's primary device in December 2026:

{changes}

Corresponding source: commit {commit} of ReZygisk with rezygisk-wabp.patch, from WABP's
ops/primary-device/host/rezygisk, applied.
'''
with zipfile.ZipFile(built) as src, zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as out:
    for info in src.infolist():
        out.writestr(info, src.read(info.filename))
    out.writestr('WABP-CHANGES.txt', note)
    out.writestr('rezygisk-wabp.patch', open(patch).read())
EOF
mv "$result.part" "$result"
sha256sum "$result"
