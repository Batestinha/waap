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

## Zygisk, Vector and XPL-EX-NEXT

On top of Magisk, the device can run Xposed modules:

- **Zygisk:** Magisk's own, from the database setting.
- **[Vector](https://github.com/JingMatrix/Vector):** JingMatrix's maintained successor of LSPosed, a Zygisk
  module with libxposed API 102.
- **[XPL-EX-NEXT](https://github.com/Mobilelegends74/XPL-EX):** a per-app device-profile spoofing module,
  derived from 0bbedCode/XPL-EX and M66B/XPrivacyLua. Package `eu.faircode.xlua`, libxposed API 101,
  default scope System Framework.

Both third-party files are pinned in `THIRD_PARTY` by their GitHub release digests:

| File | SHA-256 |
| :--- | :--- |
| `Vector-v2.2-3080-Release.zip` | `9ee83235…` |
| `XPL-EX-NEXT-1.6.7.apk` | `e97a3212…` |

What was checked before pinning (12-07):

- **Who built them.** Both releases were built and uploaded by `github-actions[bot]` from public commits:
  Vector 88f8e1fa, XPL-EX 3c2093a9 (workflow run 40097289766, which signs with the project's key from
  secrets).
- **XPL-EX source at 3c2093a9:**
  - Its only network code is the update check, a GET to `api.github.com/repos/Mobilelegends74/XPL-EX/releases/latest`
    when the app is opened, at most every 12 h.
  - No dynamic code loading.
  - Its exec calls are local helpers: `getprop`, `ls`, `cp`, and `chown`/`chmod`/`rm` on its own database.
  - Dependencies come from Google, Maven Central and JitPack (libsu).
  - The Gradle wrapper jar is the official 2.10 one.
- **Vector's module scripts:** read in full.
  - It installs only x86_64/x86 binaries here.
  - Its daemon runs `/data/local/tmp/daemon.apk` as root if that file exists (an upstream debug hook). The
    shell user can write there, but already has root here, so this adds nothing. Never stage a file of that
    name.

Steps, as root on the host (each `restart` is the same window as `install`):

1. `wabp-primary-magisk zygisk on`
2. `wabp-primary-magisk module-install Vector-v2.2-3080-Release.zip`
3. `wabp-primary-magisk apk-install XPL-EX-NEXT-1.6.7.apk --user 0`
4. `wabp-primary-magisk restart`. Zygisk and Vector start.
5. Configure through Vector's CLI, in `waydroid shell`:
   - `/data/adb/modules/zygisk_vector/cli config set status-notification false`, so nothing new appears on
     the device's display;
   - `/data/adb/modules/zygisk_vector/cli modules enable eu.faircode.xlua`;
   - `/data/adb/modules/zygisk_vector/cli scope set eu.faircode.xlua system/0`.
6. `wabp-primary-magisk restart`. XPL-EX's system_server part loads.

**Scope.** Only System Framework is in scope. No app is hooked until an app is added to XPL-EX's scope
(`cli scope add eu.faircode.xlua <pkg>/<user>`) and configured in XPL-EX. WhatsApp and WhatsApp Business hold
every account's registration: spoofing their device profile changes what WhatsApp sees of the device, so add
them only deliberately, one account at a time.

**If Android does not boot after a `restart`,** the tool turns Zygisk off and puts a `disable` file in every
module, from the host with Android stopped, and boots again with Magisk only. Magisk's own counter also
disables modules after two boots that never complete.

## Remove

Run `wabp-primary-magisk remove [--purge]`. It uninstalls the app if present, then restarts Android in the
same window without the overlay files. `--purge` also deletes Magisk's data: `/data/adb/magisk`, `magisk.db`,
module dirs, Vector's `/data/adb/lspd` and `/data/cache/magisk.log`.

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
