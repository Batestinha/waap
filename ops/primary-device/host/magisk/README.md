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

## Zygisk and Xposed modules: not on this host

Zygisk does not work on this Waydroid, so no Xposed framework or module (LSPosed, Vector, XPL-EX) can run.
`zygisk on` refuses.

**Why.** Magisk's daemon serves Zygisk only to a client whose SELinux peer context (`SO_PEERSEC`) is
`u:r:zygote:s0`. strongsidecar's kernel runs AppArmor, not SELinux, so Android has no SELinux and that check
never passes. With `zygisk=1`, Magisk's log shows `Accessed denied` from system_server and every app, and
nothing is injected.

**What happened on 12-07.** The user asked for
[XPL-EX-NEXT](https://github.com/Mobilelegends74/XPL-EX) and its dependencies: Zygisk plus
[Vector](https://github.com/JingMatrix/Vector) v2.2, the maintained LSPosed with libxposed API 102.

1. Zygisk was turned on, Vector installed and XPL-EX installed on user 0, then Android restarted at 12:25Z.
2. Zygisk was denied 63 times. Vector's daemon could not inject into system_server and asked init to
   `ctl.restart zygote_secondary`. That service has `onrestart restart zygote`, which would be a soft reboot
   (it has broken Waydroid's network before).
3. init's SIGKILL of the 32-bit zygote's process group did not take, so the service hung in `stopping` with the
   old process alive.
4. Everything was taken out (Vector `remove` file, `pm uninstall eu.faircode.xlua`, `zygisk off`) and Android
   restarted at 12:31Z. It came back clean: both zygotes running, no `Accessed denied`.

**Other Zygisk implementations, checked 12-07:**

- **NeoZygisk v2.4** (JingMatrix): its daemon must write `u:r:zygote:s0` to `/proc/thread-self/attr/sockcreate`
  before creating its socket, and treats a failure as fatal.
- **ReZygisk v1.0.0** (PerformanC): ptrace-based, with no SELinux check in its daemon. But
  [#398](https://github.com/PerformanC/ReZygisk/issues/398), open, reports no injection on Waydroid 1.6.3. A
  Waydroid user on Magisk from waydroid_script confirmed the same on a newer CI build (11-08).
- **Kitsune Mask's own Zygisk** does inject on Waydroid, but Vector then hooks system_server and never an app
  ([Vector#987](https://github.com/JingMatrix/Vector/issues/987), open). It would also replace official Magisk.

**What was vetted** stays pinned in `THIRD_PARTY`, for a host where Zygisk works:

| File | SHA-256 |
| :--- | :--- |
| `Vector-v2.2-3080-Release.zip` | `9ee83235…` |
| `XPL-EX-NEXT-1.6.7.apk` | `e97a3212…` |

- **Who built them.** Both releases were built and uploaded by `github-actions[bot]` from public commits:
  Vector 88f8e1fa, XPL-EX 3c2093a9 (workflow run 40097289766).
- **XPL-EX's repository.** It is not a GitHub fork but a re-upload, made 2026-08, of 0bbedCode/XPL-EX by an
  account with no followers.
- **XPL-EX source at 3c2093a9:**
  - Its only network code is the update check, a GET to the repository's latest release when the app opens.
  - No dynamic code loading.
  - Its exec calls are local helpers.
  - Dependencies come from Google, Maven Central and JitPack (libsu).
  - The Gradle wrapper jar is the official 2.10 one.
- **Vector's module scripts:** read in full.
  - Its daemon runs `/data/local/tmp/daemon.apk` as root if that file exists (an upstream debug hook). Never
    stage a file of that name.
  - It keeps its data in `/data/adb/lspd`. Its `uninstall.sh` deletes that.
  - When it cannot inject into system_server, it restarts a zygote.

`module-install`, `apk-install` and `restart` work as described in the tool's help. To take a module out, put
a `remove` file in `/data/adb/modules/<id>/` and `restart`.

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
