# Magisk on the primary device

Root for the primary device's Android (Waydroid, LineageOS 20 / Android 13, x86_64) with the official
Magisk release, pinned by SHA-256. Waydroid's system and vendor images are not modified.

## How it works

Waydroid mounts `/var/lib/waydroid/overlay` over its read-only system image (`mount_overlays = True` in
`waydroid.cfg`). `wabp-primary-magisk install` puts three things there:

- `/system/etc/wabp-magisk/`: Magisk's x86_64 binaries (`magisk`, `magiskpolicy`, `magiskboot`,
  `magiskinit`, `busybox`), the 32-bit `magisk32`, the app's `*.sh` assets and `setup.sh`;
- `/system/etc/init/wabp-magisk.rc`: the boot triggers that magiskinit injects on a phone.

At every boot, init runs `setup.sh` at `post-fs-data` under Magisk's static busybox. It does what magiskinit
does from a patched boot image:

- a tmpfs on `/debug_ramdisk` (the first place the daemon looks) with the binaries and applet links;
- the daemon's private dirs with magiskinit's modes;
- `/data/adb/magisk`, without which `post-fs-data` aborts.

Then init runs `magisk --post-fs-data`, `--service` and `--boot-complete`, which is the v31.1 rc. The daemon
adds `su` to the smallest bin directory on `PATH` (Magisk's usual bind mount), so the adb shell finds it.

What does not apply here, compared with upstream's `scripts/avd_setup.sh`:

- **No SELinux policy.** The host runs AppArmor; Android runs with SELinux disabled.
- **No preinit device.** It only carries module sepolicy rules.
- **No zygote stop/start.** On this device a framework soft reboot leaves Waydroid without network until a
  full restart, so a live root is not an option.

`setup.sh` always exits 0. If a step fails, Android boots without root.

**Superuser.** Magisk v31.1 removed the interactive su prompt: a uid gets root only with a policy row.
`install` grants the adb shell user (uid 2000) by default, with no logging and no toast on the device's
display. That is the user the sidecar and the host kit's `adbw` use. Zygisk and DenyList stay off.

**The app.** The Magisk app is optional (`--with-app`, user 0 only). su and modules work without it, and
v31.1 no longer reinstalls it. Do not use its "Install" or "Uninstall" buttons: they patch or restore boot
images, and this device has none. Use this tool.

## Install

As root on the host:

1. Copy this directory to `/usr/local/lib/wabp-primary/magisk/` (root-owned; `wabp-primary-magisk` 0755).
2. Download `Magisk-v31.1.apk` from <https://github.com/topjohnwu/Magisk/releases/tag/v31.1>. The tool
   refuses any APK whose SHA-256 is not in `KNOWN`.
3. Run `wabp-primary-magisk install --apk <apk> --dry-run`, then without `--dry-run`.

`install` refuses while the device is in use: the sidecar stopped or busy, an operator in control of the
display, or host I/O pressure. It first runs `wabp-primary-backup snapshot --if-changed`. Then it opens one
window:

1. Stop the sidecar and Android.
2. Write the files, the rc last.
3. Start Android and wait for `sys.boot_completed` and an address on `eth0`.
4. Check that `magisk -V` matches and that the daemon answers.
5. Grant shell root and prove it with `su -c id` as uid 2000.
6. Start the sidecar.

Android is down for about 30 s plus its boot. Linked devices, and so the bots, keep running. The console moves
Primary viewers to WhatsApp Web while the sidecar is stopped.

If a check fails, the tool takes the files out, restarts Android without them and exits 1.

## Use

- `wabp-primary-magisk status`: the overlay files, the install record (`/var/lib/wabp-primary-magisk`), and
  inside Android the version, the daemon socket, su policies and settings.
- `wabp-primary-magisk shell-root on|off`: grant or revoke the adb shell's root. No restart.
- From the host kit: `adbw shell su -c id`. From root on the host: `waydroid shell -u 2000 -- su -c id`.
  Plain `waydroid shell` is already root (lxc-attach) and does not need Magisk.

## Remove

Run `wabp-primary-magisk remove [--purge]`. It uninstalls the app if present, then restarts Android in the
same window without the overlay files. `--purge` also deletes Magisk's data: `/data/adb/magisk`, `magisk.db`,
module dirs and `/data/cache/magisk.log`.

To recover by hand, as root:

1. `systemctl stop topomare-wabp-primary-device wabp-primary-session waydroid-container`.
2. `rm -rf /var/lib/waydroid/overlay/system/etc/wabp-magisk /var/lib/waydroid/overlay/system/etc/init/wabp-magisk.rc`.
3. `systemctl start wabp-primary-session topomare-wabp-primary-device`.

## Pitfalls

- **Never change overlay files while Waydroid runs.** They are an overlayfs lower layer. That is why install
  and remove stop Android first.
- **Upgrading.** Add the new APK's SHA-256 and version code to `KNOWN`, then `remove` and `install` (two
  restarts). Check the new release's rc in `native/src/init/rootdir.rs` and `scripts/avd_setup.sh` against
  `wabp-magisk.rc` and `setup.sh` first.
- **Backups.** Android data snapshots include `/data/adb` (Magisk's database and binaries). A restored
  snapshot keeps its su policies.
- **`/debug_ramdisk` is in Waydroid's system image.** It is an empty directory there. If a future image drops
  it, `setup.sh` logs "no tmpfs" and Android boots without root.
