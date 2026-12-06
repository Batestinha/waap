#!/bin/sh
# Starts the primary device's headless Weston (wabp-primary-compositor.service); the arguments go to weston.
#
# With the viewport's resizable headless backend installed (viewport/build.sh with WESTON_SRC, copied with
# its .weston-version next to it) and built for exactly the Weston installed, Weston loads it in place of
# its own (WESTON_MODULE_MAP): the console's viewer can then change the display's size while it runs.
# Otherwise, or after a Weston update, Weston's own backend runs and the display keeps the size it starts
# with. Removing the backend file and restarting the unit is the rollback.
set -eu
backend=/usr/local/lib/wabp-primary/headless-backend.so
running=$(/usr/bin/weston --version 2>/dev/null | sed -n 's/^weston //p')
if [ -r "$backend" ] && [ -r "$backend.weston-version" ] && [ -n "$running" ] \
    && [ "$(cat "$backend.weston-version")" = "$running" ]; then
  export WESTON_MODULE_MAP="headless-backend.so=$backend"
  echo "wabp-primary-weston: the resizable headless backend, built for Weston $running" >&2
else
  echo "wabp-primary-weston: Weston's own headless backend; the display keeps its size" >&2
fi
exec /usr/bin/weston "$@"
