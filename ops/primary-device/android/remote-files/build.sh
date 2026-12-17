#!/usr/bin/env bash
# Builds an unsigned Android 13 helper. Sign it using the target image's managed key.
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
output=${1:?Usage: build.sh /absolute/path/to/waap-remote-unsigned.apk}
[[ $output = /* ]] || { echo 'Pass an absolute output path.' >&2; exit 2; }
android_jar=$sdk/platforms/android-33/android.jar
tools=$sdk/build-tools/${ANDROID_BUILD_TOOLS:-34.0.0}
for resource in "$android_jar" "$tools/aapt2" "$tools/d8" "$tools/zipalign"; do
  test -r "$resource" || { echo "Android SDK resource missing $resource" >&2; exit 1; }
done
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/classes" "$scratch/dex"
mapfile -d '' sources < <(rg --files --null --glob '*.java' "$here/src")
javac --release 11 -classpath "$android_jar" -d "$scratch/classes" "${sources[@]}"
jar cf "$scratch/helper.jar" -C "$scratch/classes" .
"$tools/d8" --min-api 33 --lib "$android_jar" --output "$scratch/dex" "$scratch/helper.jar"
"$tools/aapt2" link -I "$android_jar" --manifest "$here/AndroidManifest.xml" -o "$scratch/helper.apk"
zip -q -j "$scratch/helper.apk" "$scratch/dex/classes.dex"
"$tools/zipalign" -f 4 "$scratch/helper.apk" "$output"
