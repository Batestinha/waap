# Run by init (wabp-magisk.rc) at post-fs-data under Magisk's busybox, before `magisk --post-fs-data`.
#
# Does what magiskinit does on a phone, from the system overlay instead of a boot image:
#   - Magisk's binaries on a tmpfs at /debug_ramdisk, where the daemon looks for its tmp dir first;
#   - the daemon's private dirs (.magisk/device, a private tmpfs .magisk/worker, .magisk/config);
#   - /data/adb/magisk, which post-fs-data requires (busybox, the binaries, the app's scripts).
# Mirrors upstream scripts/avd_setup.sh (v31.1) minus what does not apply here: no zygote stop/start
# (init has not started it yet), no SELinux policy (the host has none), no preinit device (it only
# carries module sepolicy rules).
#
# Exits 0 whatever happens: a failed step leaves Android without root, never without a boot.
SRC=/system/etc/wabp-magisk
TMP=/debug_ramdisk
BIN=/data/adb/magisk
BB=$SRC/busybox

say() { /system/bin/log -t wabp-magisk "$*" 2>/dev/null; }
# init runs us with umask 077; the shell user's su must reach the daemon's socket dir.
umask 022

if [ -e "$TMP/.magisk" ]; then
    say "already set up"
    exit 0
fi
if ! $BB mount -t tmpfs -o mode=0755 magisk "$TMP"; then
    say "no tmpfs on $TMP: Magisk stays off"
    exit 0
fi
for f in magisk magisk32 magiskpolicy; do
    [ -f "$SRC/$f" ] && $BB cp "$SRC/$f" "$TMP/$f" && $BB chmod 0755 "$TMP/$f"
done
$BB ln -s ./magisk "$TMP/su"
$BB ln -s ./magisk "$TMP/resetprop"
$BB ln -s ./magiskpolicy "$TMP/supolicy"
# Modes as magiskinit's setup_tmp makes them.
$BB mkdir -m 0711 "$TMP/.magisk" "$TMP/.magisk/device"
$BB mkdir -m 0000 "$TMP/.magisk/worker"
$BB mount -t tmpfs -o mode=0755 magisk "$TMP/.magisk/worker" && $BB mount --make-private "$TMP/.magisk/worker"
$BB touch "$TMP/.magisk/config"

$BB mkdir -p "$BIN"
$BB chmod 0700 /data/adb
$BB chmod 0755 "$BIN"
for f in magisk magisk32 magiskpolicy magiskboot magiskinit busybox; do
    [ -f "$SRC/$f" ] && $BB cp "$SRC/$f" "$BIN/$f" && $BB chmod 0755 "$BIN/$f"
done
for f in "$SRC"/*.sh; do
    [ "$f" = "$SRC/setup.sh" ] || $BB cp "$f" "$BIN/"
done
say "ready: $("$TMP/magisk" -v 2>/dev/null)"
exit 0
