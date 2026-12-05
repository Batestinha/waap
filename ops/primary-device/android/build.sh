#!/bin/sh
# Builds ui-helper.jar (dex) from UiHelper.java with a JDK and D8:
#   build.sh <d8 jar> <output jar>                compile against the stubs (the image does this)
#   build.sh <d8 jar> <output jar> --check <android.jar>
#                                                  also compile against a real android.jar and
#                                                  fail unless both dex outputs are identical
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
d8=$1 out=$2
# D8 also needs the JDK's own classes (java.*) as a library; android.jar carries them itself.
jdk=$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
dex() {
  # $1: classpath with the Android classes, $2: output jar
  rm -rf "$work/classes" && mkdir -p "$work/classes"
  javac --release 11 -nowarn -encoding UTF-8 -cp "$1" -d "$work/classes" "$here/UiHelper.java"
  java -cp "$d8" com.android.tools.r8.D8 --release --min-api 30 --lib "$1" --lib "$jdk" --output "$2" \
    $(find "$work/classes" -name '*.class' | sort)
}
mkdir -p "$work/stub-classes"
javac --release 11 -nowarn -encoding UTF-8 -d "$work/stub-classes" $(find "$here/stubs" -name '*.java' | sort)
(cd "$work/stub-classes" && jar --create --file "$work/stubs.jar" .)
dex "$work/stubs.jar" "$out"
if [ "${3:-}" = "--check" ]; then
  dex "$4" "$work/real.jar"
  unzip -p "$out" classes.dex > "$work/a.dex"
  unzip -p "$work/real.jar" classes.dex > "$work/b.dex"
  cmp "$work/a.dex" "$work/b.dex"
  echo "stubs match android.jar"
fi
