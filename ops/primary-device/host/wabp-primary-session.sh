#!/bin/sh
# Runs inside dbus-run-session as wabp-primary: start the Waydroid session, show Android's
# full UI on the headless display once it is running, then live as long as the session.
set -eu
waydroid session start &
pid=$!
i=0
until waydroid status 2>/dev/null | grep -q 'Session:.*RUNNING'; do
    kill -0 "$pid" 2>/dev/null || exit 1
    i=$((i + 1)); [ "$i" -le 90 ] || { kill "$pid"; exit 1; }
    sleep 2
done
waydroid show-full-ui || echo "show-full-ui failed; Android keeps running" >&2
wait "$pid"
