#!/bin/sh
# Starts the primary device's headless Weston (wabp-primary-compositor.service); the arguments go to weston.
#
# With the viewport's patched kiosk-shell and resizable headless backend installed (viewport/build.sh with
# WESTON_SRC, each copied with its .weston-version next to it) and built for exactly the Weston installed,
# Weston loads them in place of its own (WESTON_MODULE_MAP): the console's viewer can then change the
# display's size while it runs, and the shell keeps Waydroid's window right at every size. The backend is
# loaded only with that shell: with Weston's own kiosk-shell, Waydroid's frames come out offset after a
# resize. Otherwise, or after a Weston update, Weston's own modules run and the display keeps the size it
# starts with. Moving the .weston-version files aside and restarting the unit is the rollback.
set -eu
dir=/usr/local/lib/wabp-primary
running=$(/usr/bin/weston --version 2>/dev/null | sed -n 's/^weston //p')

built_for_running() {
  [ -r "$dir/$1" ] && [ -r "$dir/$1.weston-version" ] && [ -n "$running" ] \
    && [ "$(cat "$dir/$1.weston-version")" = "$running" ]
}

if built_for_running kiosk-shell.so; then
  map="kiosk-shell.so=$dir/kiosk-shell.so;"
  if built_for_running headless-backend.so; then
    map="${map}headless-backend.so=$dir/headless-backend.so;"
    echo "wabp-primary-weston: the patched kiosk-shell and resizable headless backend, built for Weston $running" >&2
  else
    echo "wabp-primary-weston: the patched kiosk-shell; Weston's own headless backend, the display keeps its size" >&2
  fi
  export WESTON_MODULE_MAP="$map"
else
  echo "wabp-primary-weston: Weston's own kiosk-shell and headless backend; the display keeps its size" >&2
fi
exec /usr/bin/weston "$@"
