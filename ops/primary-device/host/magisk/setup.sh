SRC=/system/etc/waydroid-magisk
TMP=/debug_ramdisk
BIN=/data/adb/magisk
BB=$SRC/busybox

say() { /system/bin/log -t waydroid-magisk "$*" 2>/dev/null; }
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
