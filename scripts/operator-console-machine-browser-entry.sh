#!/bin/sh
set -eu
umask 077

# The runner mounts only its approved reader credential and ephemeral memory here.
test "$(id -u)" -eq 0
test "$(stat -f -c '%T' /run/private)" = tmpfs
test -d /out
chmod 0711 /run/private
install -d -o pwuser -g pwuser -m 0700 /run/private/home /run/private/credentials
install -o pwuser -g pwuser -m 0400 /run/machine-credentials/wabp_monitor.json /run/private/credentials/wabp_monitor.json
chown pwuser:pwuser /out
chmod 0700 /out

exec setpriv --reuid=pwuser --regid=pwuser --clear-groups --no-new-privs \
  env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/run/private/home \
  PLAYWRIGHT_BROWSERS_PATH=/ms-playwright node /probe/operator-console-machine-browser.mjs
