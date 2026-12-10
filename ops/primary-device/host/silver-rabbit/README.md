# Silver Rabbit on the primary device

Silver Rabbit is a Zygisk module that gives the apps it is set up for, on every Android user, an
identity of its own: a device model, a WireGuard exit (its IP address) and a machine (network,
kernel, boot, `/proc` and `/sys`), so that they cannot tell they share a device. This is its x86_64
build for Waydroid. Which apps is a setting (section 4), and any installed package can be named.
On the primary device it is WhatsApp (`com.whatsapp`) and WhatsApp Business (`com.whatsapp.w4b`),
each on each user; every other app, and Android itself, keeps Waydroid's device, and with exits on
its traffic goes as `system` (section 5). What that changes for the
accounts already on the device is in [../../README.md](../../README.md#identities-silver-rabbit);
read it before section 2.

Commands below run as root from `ops/primary-device/host/`. Three things stand between Silver Rabbit
and this device:

- Android has to be rooted with Magisk (section 0).
- Silver Rabbit does not run on Magisk's built-in Zygisk, so a separate Zygisk has to be installed (section 1).
- Zygisk loads modules into Waydroid's x86_64 zygote, which also runs the arm64 apps through
  Houdini, so the module needs an x86_64 library. `build.sh` makes one (section 2).

All three are installed with `wabp-primary-magisk`. Every install or removal restarts Android and
checks the result; an install is taken out again if Android does not boot or the check fails. It
runs only while the device is free, as a backup does: the sidecar runs and is not running a step of
its own, and the host is not under I/O pressure (`/run/topomare/pressure-state.json`); otherwise it
says why and changes nothing. It first snapshots Android's data with
`wabp-primary-backup snapshot --if-changed` (which restarts the sidecar) and waits up to 3 min for
the device to be free again, then stops the sidecar and Android, and starts both after.
`install`, `remove` and `module install|remove` have `--dry-run`.

## 0. Magisk

The tool roots Android from Waydroid's system overlay (`waydroid.cfg` needs `mount_overlays = True`)
with the files of the Magisk APK it knows by SHA-256: `Magisk-v31.1.apk` from
[topjohnwu/Magisk](https://github.com/topjohnwu/Magisk/releases/tag/v31.1) (sha256 `89cefac0…`).
It reads `setup.sh` and `waydroid-magisk.rc` from its own folder, so install the three together:

    install -d /usr/local/libexec/wabp-primary-magisk
    install -m 755 magisk/wabp-primary-magisk /usr/local/libexec/wabp-primary-magisk/
    install -m 644 magisk/setup.sh magisk/waydroid-magisk.rc /usr/local/libexec/wabp-primary-magisk/
    ln -sf /usr/local/libexec/wabp-primary-magisk/wabp-primary-magisk /usr/local/sbin/
    wabp-primary-magisk install --apk Magisk-v31.1.apk
    wabp-primary-magisk status

- **No Magisk app:** `--with-app` would install it on user 0, where every app could see that
  Android is rooted. Nothing here needs it.
- **No root for adb:** the sidecar drives Android over adb, as the shell user. The install denies
  that user root in Magisk's policy and checks that `su` fails for it; `--shell-root` (or
  `wabp-primary-magisk shell-root on`) would give the sidecar's container root on the device.
- **Its state** (what it installed, and Silver Rabbit's settings across a module upgrade) is in
  `/var/lib/wabp-primary-magisk/`. `wabp-primary-magisk remove` takes Magisk out again;
  `--purge` also deletes Magisk's and the modules' data in Android, Silver Rabbit's identities
  (`random.json`) included.

## 1. A Zygisk

Each Zygisk installs a module and starts a daemon, `zygiskd`. Only one can be installed at a
time. The one used here is ReZygisk, built from source by `rezygisk/build.sh`:

    OUT=/var/tmp/rezygisk ANDROID_NDK_HOME=... ../rezygisk/build.sh
    wabp-primary-magisk module install --zip /var/tmp/rezygisk/ReZygisk-v1.0.0-wabp.1.zip
    wabp-primary-magisk status

The build is ReZygisk v1.0.0 with `rezygisk/rezygisk-wabp.patch`; its zip says what changed
(`WABP-CHANGES.txt`). It is a small C build that takes seconds, needs Android NDK r29, and is
known by that notice and the version's `-wabp.` suffix, not by a hash.

**Why not the release.** With ReZygisk v1.0.0 as released, Android hung at about one boot in
eight: 8 of 60 in a sandbox, and once on the primary device on 12-08. Its two daemons start with
the two zygotes, and each sends the monitor its report as one datagram per field. When they send
in the same instant, the datagrams interleave. The monitor then reads a wrong length and waits
for ever for the rest, on a socket that does not block. All that time it keeps init stopped
under ptrace, so `system_server` waits on property_service and never starts its services. The
patch sends and reads each report as one datagram. With it, there were no hangs in 50 boots. It
also fixes the script's ABI test, which busybox expanded against the module folder's
`machikado.x86_64`, so an x86_64 Android started the 32-bit monitor. The tool refuses the
release zip.

**Replacing an installed ReZygisk.** `module install` with a newer build replaces an installed
ReZygisk (the release, or an older build) in place, at one restart. It does not remove it first,
because Android would then start without a Zygisk, and every app Silver Rabbit gives a device
would run as Waydroid. The installed module is copied to
`/var/lib/wabp-primary-magisk/rezygisk-previous` first. If the new one does not install, or its
daemons do not run after the restart, that copy is put back. `status` flags a ReZygisk as
released.

The other Zygisks the tool knows by SHA-256 are not used here. NeoZygisk v2.4's daemon calls
`reboot(2)`, which Waydroid's container policy (seccomp) answers by killing it, so its install
fails and the tool takes it out again. Zygisk Next is closed source. Both use the module id
`zygisksu`.

| Zip | Source | Module id |
| --- | --- | --- |
| `NeoZygisk-v2.4-289-release.zip` | [JingMatrix/NeoZygisk](https://github.com/JingMatrix/NeoZygisk/releases/tag/v2.4), open | `zygisksu` |
| `Zygisk-Next-1.5.3-880-22a1bf5-release.zip` | [Dr-TSNG/ZygiskNext](https://github.com/Dr-TSNG/ZygiskNext/releases/tag/v1.5.3), closed | `zygisksu` |

`status` lists each module with its description line; these Zygisks write their injection state
there. A running daemon is necessary, not proof that the zygote was injected. To try another:

    wabp-primary-magisk module remove rezygisk
    wabp-primary-magisk module install --zip Zygisk-Next-1.5.3-880-22a1bf5-release.zip

## 2. Silver Rabbit

    OUT=/var/tmp/silver-rabbit silver-rabbit/build.sh
    wabp-primary-magisk module install --zip /var/tmp/silver-rabbit/silver_rabbit-v1.7.0-wabp.7-x86_64.zip

Build it outside the checkout (`OUT`; the default is `silver-rabbit/build/`): the folder holds the
source and Cargo's build, several GB, and the sidecar image's build context is all of
`ops/primary-device`. The release link takes 1-2 GB of memory and a lot of disk I/O: build on a
workstation, not on the device's host, and copy the zip over.

`build.sh` fetches the pinned source commit, applies `silver-rabbit-names.patch` (module id,
data paths, log names, installer messages), `prop-backend-aarch64-only.patch`,
`silver-rabbit-random.patch` (random devices, private property files, exits and isolation, sections 4 to 6)
`silver-rabbit-hold.patch` (each identity's own start, section 7), `silver-rabbit-direct.patch`
(direct identities, section 5), `silver-rabbit-assign.patch` (assigned exits, section 5) and
`silver-rabbit-gpu.patch` (the GPU for isolated apps, section 6), builds the
x86_64 and 32-bit x86 libraries and packs the zip from the patched module files. `SOURCE_REPO` can point it at
another copy of the source repository; it checks the commit either way.

The patch to the property engine turns off a decoder that reads AArch64 machine code. On x86,
properties are then spoofed in the app's process through the engine's fallback, an in-place
copy-on-write mapping. That alone does not reach native code of arm64 apps running under Houdini,
which reads properties through Houdini's own libc, nor programs the app runs: the private property
files of section 4 do. Waydroid runs a 32-bit zygote next to the 64-bit one, so the zip carries
`zygisk/x86.so` as well as `zygisk/x86_64.so`, and the install refuses a zip without both. The zip
has no WebUI.

The configuration is `/data/adb/silver_rabbit/config/config.toml` in Android, which is
`/var/lib/wabp-primary/.local/share/waydroid/data/adb/silver_rabbit/config/config.toml` on
the host. After a change, restart the app; Android itself does not need a restart.

**A new version** goes over the installed one: `module install --zip` the new zip, at one restart.
The tool keeps a copy of the installed module and puts it back if Android does not come up with
the new one. Never remove it first: Android would then start without Silver Rabbit, and every
WhatsApp would reconnect as Waydroid's own device, on the host's network. The data directory
(`config.toml`, `use.toml`, `random.json`, `random-pool.json`, the library) is not the module's,
so every identity stays; the installer keeps an existing `config.toml`.

`module remove silver_rabbit` runs the module's uninstaller, which deletes that directory; the
tool first copies `config.toml`, `use.toml`, `random.json` and `random-pool.json` to
`/var/lib/wabp-primary-magisk/` (`silver_rabbit-config.toml`, ...), and the next `module install`
puts them back, then `silver-rabbit-templates sync` fetches the library again. To start afresh
instead, delete those copies before the install.

## 3. Template library

`silver-rabbit-templates` keeps a library of about 900 device templates in Android's data,
at `/data/adb/silver_rabbit/library/templates/<category>/<brand>/<name>.toml`, with the library's
`LICENSE-MIT` and a `SOURCE.json` naming the commit it came from. A timer runs it every 6 hours:
it asks for the latest commit that changed the templates, and downloads them again only when
that commit is new. It skips its run while the host is under I/O pressure (its pressure state, as
the backups read it), and does nothing while Silver Rabbit is not installed.

    install -m 755 silver-rabbit-templates /usr/local/libexec/
    ln -sf /usr/local/libexec/silver-rabbit-templates /usr/local/sbin/
    install -m 644 silver-rabbit-templates.service silver-rabbit-templates.timer /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable --now silver-rabbit-templates.timer
    silver-rabbit-templates sync

A template in the library does nothing until you name it in
`/data/adb/silver_rabbit/config/use.toml` (on the host, under
`/var/lib/wabp-primary/.local/share/waydroid/data/`), with the apps it applies to:

    pixel_9a = ["com.google.android.apps.photos"]
    "ipad_pro_11英寸_2018" = ["com.example.app@999"]

`silver-rabbit-templates apply` (and every sync) copies those templates into a section at the end
of `config.toml`, with your apps. Keep your own settings above that section: it is rewritten each
time, and removed when it would be empty. A few library templates carry their own app
lists (Google Play services, the Play Store, chat apps); those lists are never used, only yours.
Where your own `config.toml` already has a template of the same name, or already configures one
of the apps, your entry wins and the tool says so. `silver-rabbit-templates status` shows the
library's commit and what `use.toml` names. `SILVER_RABBIT_TEMPLATES_REPO` (owner/name) and
`SILVER_RABBIT_TEMPLATES_BRANCH` can point it at another copy of the template repository.

## 4. Random devices, and which apps get them

Every app in `[random] apps` that `config.toml` and `use.toml`'s templates do not name gets a
random device from the library, as `package@user`: the same app on two users gets two devices.
Silver Rabbit's companion picks it inside Android when the app's first process starts, before any
of the app's code runs, and the app keeps it until you re-roll it. An app never runs first as
Waydroid, and its processes never see two different devices.

- **Which apps:** `apps` in `use.toml`'s `[random]` table, a list of packages: `"package"` on every
  Android user (including users created later, work profiles and users that are not running), or
  `"package@user"` on one. Any installed package can be named, a system app too, except one that
  runs as one of Android's own uids (below 10000, such as Settings or Phone): its exit would take
  Android's own traffic, so it gets none, and Silver Rabbit's log says why. `apps = "user"` (also what
  a `[random]` table without `apps` means) gives a device to every user app instead: those that
  Android 13's `/data/system/packages.list` does not mark `@system` or `@product` (updated system apps
  keep that mark), and any app not in the list yet because it was installed seconds ago. On the
  primary device, the first `apply` writes `use.toml` with
  `apps = ["com.whatsapp", "com.whatsapp.w4b"]`.
- **Changing the apps:** an app that leaves `apps` loses its identity (device and exit) at the next
  `apply` or sync, and is stopped. An app that comes in gets its identity when it next starts:
  stop it (or restart Android) to give it one at once.
- **The pool:** every phone and tablet in the library, 762 today. 11 keep their real build; the
  others get a fake Android 13 build in the form their brand uses (Xiaomi `V14.0.x.0.T..CNXM`,
  vivo `compiler<date>`, OPPO epoch milliseconds, OnePlus `R.<hashes>`, Huawei and Honor
  `<version>C00`, ...), the same one every time for a template, with a matching security patch.
  Every device also gets a hardware and board name where its template has none. Apple devices, watches
  (the library keeps them with the phones) and the special-purpose `transcend` templates are left
  out.
- **Android version:** fake builds say 13, which matches Waydroid's API level. The 11 real builds
  say 14 to 16 while the API level stays 13: only identity and build fields are copied, never
  `sdk_int`, `android_version`, `dpi`, `characteristics`, `custom_props` or `companion_resetprop`.
- **The pick:** a random device among those used least so far. A re-rolled app does not get its
  previous device back. An app's record keeps a copy of its device's fields, so library updates
  never change the device of an app that already has one.
- **No device, no start:** when an app in `apps` should get a device but cannot (no pool yet, a
  `random.json` that does not read, a failed write), or its device cannot be applied in full (the
  `Build` fields, or its private property files, below), its process ends before any of
  its code runs: the app does not open, and Silver Rabbit's log says why. `apps` lives in the pool:
  until the first `silver-rabbit-templates sync` (section 3) writes it, Silver Rabbit does not know
  it yet, and every user app without a device does not start. The same goes for an app whose exit
  cannot be given (section 5).
- **One identity, device and exit together:** an app's record in `random.json` is its whole
  identity: its device, and its exit once exits are on (section 5). An app that `config.toml`
  names has a record too, for its exit. Whatever changes the device (`reroll`, an `exclude`,
  configuring the app yourself or no longer configuring it) drops the whole record, so the next
  start gets a new device and a new exit together: the same device never shows up from a new
  address, nor a new device from the old one.
- **Changes stop the app:** `reroll`, an `exclude`, configuring an app yourself, or turning random
  devices off changes the app's identity, so the tool force-stops the app on that user at the same
  time, and its next start gets the new identity. While the tool holds `random.lock`, an app in
  `apps` that is starting waits for it.
- **Uninstalled apps** lose their identity at the next `apply` or sync (it needs Android running),
  so a reinstall gets a new one.

`use.toml` ends with this table (template names go above it); after a change, run
`silver-rabbit-templates apply`. `exclude` leaves apps out of `apps`, and `enabled = false` turns
random devices off:

    [random]
    enabled = true
    apps = ["com.whatsapp", "com.whatsapp.w4b"]   # or "user": every user app
    exclude = []                                  # e.g. ["com.whatsapp@10"]

Re-roll and check:

    silver-rabbit-templates reroll com.example.app@0   # a package alone: all its users; --all: every app
    silver-rabbit-templates status                     # every identity, with its exit

The files are in `/data/adb/silver_rabbit/config/`:
- `random-pool.json`: the devices and the `[random]` settings (`enabled`, `apps`, `exclude`),
  written by `apply` and `sync`;
- `random.json`: every app's identity (its device, its exit, its uid), written by the companion at an
  app's first start, and by `reroll` and `apply`;
- `random.lock`.

If `random.json` stops reading, `reroll --all` sets it aside and stops every app in `apps`.

**The console chooses** with `apps = "console"`: the operator console's "Separate identities"
setting (never, until the pools run out, always) decides which apps that hold no account get an
identity of their own, and silver-rabbit-net applies its requests (section 5, `console`). The apps
it has chosen are in `console-apps.json` (format 1, `package@user` each). The first `apply` with
`apps = "console"` writes it with the apps that have a random device then, so switching changes
nothing by itself. From then on an app the console chooses joins the list and is stopped, so it
gets its identity at its next start; an app it chooses none for leaves it, and `apply` drops its
identity and stops it; an app asked to be fresh is re-rolled. Apps that hold an account are not
named in its requests and stay as they are, and so do direct and assigned identities, whatever it
asks. `status` shows the list.

    [random]
    enabled = true
    apps = "console"
    exclude = []

**Private property files.** Every spoofed app (random device or configured) gets its own copies of
the property files that hold its spoofed properties, and of the build.prop files, mounted for it
alone in a mount namespace of its own and mapped over the copies its process already had. So the
app's own code, arm64 native code under Houdini, `getprop` and other programs it runs, and a read
of `/system/build.prop` all see the same values. The copies also leave out read-only properties
that tell of Waydroid or LineageOS (`ro.lineage.*`, `ro.modversion`, any `ro.*` whose name or value
says waydroid or lineage, and build.prop comments that do), except `ro.hardware`,
`ro.board.platform`, `ro.arch` and `ro.hardware.*`, which pick graphics drivers inside the app.
Each device also brings its own build date (on every partition), description, flavor, host and
user, and `Build.TYPE`, `TAGS`, `HOST`, `USER` and `TIME` follow them. If these copies cannot be
made, an app with a random device does not start; a configured app starts with the in-process
spoofing only.

What an app can still see of Waydroid:
- the runtime switches `waydroid.*` and `persist.waydroid.*`, which Waydroid's own code in the app
  reads (mouse as touch, window sizes), so they stay;
- the machine itself: the x86_64 CPU and `Build.SUPPORTED_ABIS`, the GPU, the screen (section 6 gives
  every identity its own kernel, processor name and memory, but they stay x86);
- signs of the spoofing rather than of Waydroid: the extra mounts in `/proc/self/mountinfo`, and
  property files on a different device number;
- everything, if a Zygisk puts the app back in a clean mount namespace (its denylist): keep
  spoofed apps off the denylist.

## 5. An exit for every identity

With exits on, an identity is a device and an IP address: every app that has a device (a random
one, or one `config.toml` names) also gets a WireGuard exit of its own, picked by the companion at
the app's first start together with its device, before any of the app's code runs, and kept with
it in `random.json`. Every process of the app, and the DNS Android looks up for it, leaves through
that exit and nowhere else, until the app is re-rolled; then it gets a new device and a new exit.

The tunnels run on the host, not in Android: Android sees its usual Ethernet network, with no VPN
and no extra interface. `silver-rabbit-net` brings them up and keeps everything in place.
It needs `wg` (wireguard-tools, on strongsidecar since 12-08), `nft` (nftables), `ip`, `nsenter`
and `lxc-info`:

    apt install wireguard-tools
    install -m 755 silver-rabbit-net /usr/local/libexec/
    ln -sf /usr/local/libexec/silver-rabbit-net /usr/local/sbin/
    install -m 644 silver-rabbit-net.service /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable --now silver-rabbit-net.service

Its first start writes `/etc/topomare/wabp/silver-rabbit-net.toml` with `enabled = false`.
Put one wg-quick config per exit in `/etc/topomare/wabp/silver-rabbit-exits/<name>.conf`
(`chmod 600`: an exit that others can read is not used), a provider's or your own server's, then
set `enabled = true`:

    enabled = true
    when_full = "refuse"     # or "share"
    system = "block"         # or "host", or the name of an exit
    direct = []              # identities that keep the host's address (needs system = "host")
    identity_net = "10.254.241.0/24"

    [assign]                 # an identity's exit, by name
    "com.whatsapp@10" = "pt-lis-wg-201"

On strongsidecar (12-08): `system = "host"` and `direct = ["com.whatsapp@0", "com.whatsapp.w4b@0",
"com.whatsapp.w4b@10"]`: TB1, MAG and GIZ were registered before exits and keep the host's
address, as they always had. Identities made from then on get exits.

- **Mullvad exits:** `silver-rabbit-mullvad-exits` (as root) makes them from a Mullvad account
  whose number is alone in `silver-rabbit-exits/credentials` (`chmod 600`; never printed):
  `plan RELAY...` reads the account, `make RELAY...` registers one new device (a WireGuard key)
  per relay and writes `<relay>.conf`, `devices` lists the account's devices, and
  `remove NAME...` removes devices by exact name, never an exit made here. An account has 5
  devices at most. Relays are hostnames from Mullvad's list (`pt-lis-wg-201`); 12-08 there were
  only two active in Portugal. On strongsidecar: `pt-lis-wg-201`, `pt-lis-wg-202`, `es-mad-wg-101`
  and `es-mad-wg-203`.
- **AppArmor (Ubuntu 26.04):** `wg` and `wg-quick` have profiles that let them read files only
  in `/etc/wireguard`. `wg-quick` cannot read these configs (not used here), and `wg` reads
  them only through a pipe on `/dev/stdin`, which is how `silver-rabbit-net` feeds it.
- **An exit** is one config: an `[Interface]` with an IPv4 `Address` and a `DNS` server, and one
  `[Peer]` whose `AllowedIPs` includes `0.0.0.0/0`. Its name is the file's name. The endpoint's
  address is looked up once and kept, so a provider name that points at several servers never
  moves an exit; a new `Endpoint` in the file is looked up again. Anything else in the file
  (`PostUp`, `Table`, ...) is not used.
- **The pick:** a random exit no identity has and none is assigned to (`[assign]`), other than the
  app's previous one after a re-roll.
  Apps that share a uid share an exit.
- **when_full:** when every exit already has an identity, `refuse` leaves the new app unstarted
  until you add an exit (or re-roll or uninstall an app), and `share` gives it the exit with the
  fewest identities.
- **system:** traffic of everything without an identity: Android itself, Google Play services and
  the Play Store, the download manager, and every app outside `apps` (on the primary device,
  everything but WhatsApp and WhatsApp Business).
  `block` gives it no network at all (no Play Store, no app updates, no push messages); the name
  of an exit sends it through that exit, which no identity then gets; `host` lets it out from the
  host's address, as without exits (needed for `direct`). With `block` or an exit, the host's own
  address never leaves through Waydroid; with `host`, only Android's own traffic and the direct
  identities leave from it, and an identity with an exit still never does (the companion's rules
  in Android send its uid to its exit or nowhere). Android's check for a captive portal (a request to
  Google before it calls a network working) is turned off, so that apps do not report no internet
  (with `host` it stays as it was).
- **direct:** identities (`package@user`) that keep Android's own network, as before exits: no exit,
  no rules for their uid, and their traffic leaves from the host's address. For accounts that
  were registered before exits, whose address should not change. They need `system = "host"`
  (Android's own traffic then leaves from the host's address too, as without exits). The host
  publishes them in `exits.json` format 2, which a Silver Rabbit before wabp.5 refuses (its apps
  do not start) rather than give a direct identity an exit. A direct identity keeps the host's
  address after a re-roll; take it out of `direct` to give it an exit at its next start.
- **assign:** `[assign]` gives an identity (`package@user`) an exit by name. It gets it at its
  first start, or moves to it from the one it has at its app's next start (`am force-stop --user
  <user> <package>` in Android moves it at once). No other identity draws an assigned exit at
  random; two identities assigned the same exit share it. An identity whose assigned exit is not
  up does not start: it never falls back to another. An identity cannot be both direct and
  assigned, and the system exit cannot be assigned. Taking an assignment away leaves the identity
  on that exit.
- **No exit, no start:** an app whose recorded exit is gone (its config removed, or no longer
  usable), or that needs an exit when none is free under `refuse`, does not start, and
  Silver Rabbit's log says why. Put the exit back or re-roll the app. An exit that is down while
  the app runs leaves the app without a network, never on the host's address.
- **IPv6:** identities have none (apps fall back to IPv4), and Android's IPv6 is not forwarded.
- **Off:** `enabled = false` stops every app with an exit; from their next start they use Android's
  own network, from the host's address. Their exits stay recorded for when exits are on again.
  `systemctl disable --now silver-rabbit-net` followed by `silver-rabbit-net down` takes
  everything away.

    silver-rabbit-net status     # exits, their handshakes, and the identities on each

**The operator console** (`console = "<folder>"`, the folder beside the primary device's socket:
`/var/lib/topomare/docker/volumes/whatsapp-bot-platform_primary-device-ipc/_data` here) asks which
apps without an account get an identity of their own. After each pass the daemon reads the
console's `identity-policy.json` there and, when it names a request it has not applied and
use.toml has `[random] apps = "console"` (section 4), applies it with `silver-rabbit-templates
apply` and `reroll`. It reports back in `identity-status.json` (mode 644, at each change and every
45 s): the request applied, the exits up and free (up, named by no identity and assigned to none),
each app's identity (in scope, its device, its exit, direct, pinned) and a problem, if any. The
console's folder belongs to the console's user: the daemon reads and writes there without
following links, and takes only WhatsApp and WhatsApp Business on a user from a request. With
`system = "block"`, apps without an identity of their own leave as Android's own traffic and are
blocked, so the report says so when the console chooses none for an app. Without the setting (or
with `""`), nothing is read or written there.

**Exits from the console.** With `console` set, the console also manages exits, for any provider:
it writes requests to `exit-requests/<time>-<id>.json` in its folder, and the daemon takes each
once (read, removed, applied) and reports the result in `identity-status.json`:
- `key`: the host makes a WireGuard key for an exit name (kept in `/var/lib/silver-rabbit-net/keys`,
  root only) and reports its public key, to register with a provider that takes your own key;
- `add`: a wg-quick config, sealed by the console to the host's own key (`silver-rabbit-exits/.seal-key`,
  made at first use; X25519, HKDF-SHA256, AES-256-GCM, bound to the request), written as
  `<name>.conf` (mode 600). A config without `PrivateKey` gets the key the host made for that name.
  It must read as an exit (as any config here), and may not have `PreUp`, `PostUp`, `PreDown` or
  `PostDown`;
- `remove`: refused while an identity has the exit, it is assigned, or it is the system exit; the
  config moves to `silver-rabbit-exits/removed/`;
- `settings`: `when_full` and `[assign]` only (the rest of `silver-rabbit-net.toml`, `direct` and
  `system` among it, stays the host's); the file before is kept as
  `/var/lib/silver-rabbit-net/silver-rabbit-net.toml.before-console`.

The report lists every exit (up, last handshake to the minute, its identities, assigned to,
problem), the host's sealing key, the public keys of keys not used yet, the last 50 results, and the
settings. It never has a private key or a config's text. Configs dropped in by hand keep working.

How the traffic is told apart: the companion adds two rules for the app's uid in Android, ahead of
Android's own (`uidrange <uid> lookup <exit's table>`, and behind it `unreachable`). Android sends
the DNS it looks up for an app under the app's uid, so it follows the same rules. The exit's
table sends everything to the host from the exit's own address in `identity_net`; on the host,
that address is routed into that exit alone and its DNS goes to the exit's DNS server, and an
nftables table lets nothing from Android out by any other way. The host's `FORWARD` policy is
`DROP` (Docker's), but Waydroid's own rules accept everything in from and out to `waydroid0`, which
covers the `srx*` interfaces too. The sidecar's adb connection to Android is let through: the table
lets replies out, and nothing in Android ever starts a connection to the sidecar.

In Android's network namespace the daemon keeps an nftables table of its own: it gives each exit's
traffic the exit's address, and it lets an identity's network (section 6) forward out to the host
only, and back only the replies: not to Android, not to another identity, not from the host. These
rules are not in Android's `iptables`, which is the legacy one, and a host on nftables has no
legacy tables for it. `exits.json` names the Android whose table is in place, and the companion
gives an identity its network only in that Android: an app started in the first seconds after
Android starts, before the daemon has caught up, does not start; it does when started again. The
daemon loads the kernel modules it needs (`wireguard`, and nftables' NAT, masquerade and reject)
when it starts, because the kernel loads them by itself only for the host's network namespace.

Every identity also gets a network of its own (section 6): its traffic leaves its own network
namespace into its exit's table, and the companion and this daemon keep that wiring in place. With
exits off, identities have no network of their own.

What an identity still shares with the others here:
- Android's own network as Java's network APIs report it: Android's address on Waydroid's network
  (10.254.240.x here), the gateway and Waydroid's DNS server address are the same for every identity;
- with Private DNS turned on in Android's settings, DNS goes as Android's own traffic (`system`).

## 6. Nothing shared between identities

Android lets every app read things that are the same for every app on a device, and Waydroid lets
them read more: Android's own security policy is not loaded in the container (the kernel is the
host's), so apps can read the host's disk serial number, firmware (DMI) data, monitor EDID and USB
serial numbers, its kernel command line and boot id, every socket and interface counter in
`/proc/net`, the MAC address, and they can reach each other on `localhost`. Two apps that read the
same value, or reach each other, know they share a machine. So every identity, random or
configured, also gets a machine of its own, kept in its record in `random.json` until a re-roll,
and set up in its app's process before any of the app's code runs:

- **Its own network** (with exits on): a network namespace of its own, with its own address in
  192.168.x.0/24 (inside Android only: the host sees only `identity_net`), gateway and MAC addresses, its own `localhost` and abstract sockets, and its own
  `/proc/net`. Its traffic goes out to its exit; it reaches neither other identities, nor Android,
  nor the host. Android's DNS for the app still goes through the app's uid rules (section 5).
- **Its own kernel, processor and memory:** a kernel version and build of an Android 13 kernel
  (`/proc/version`, `/proc/sys/kernel/osrelease` and `version`, Java's `os.version`), a processor
  name and speed with only the flags common to x86-64 processors (`/proc/cpuinfo`), and a memory
  size (`/proc/meminfo`). The hostname is `localhost`, as on a phone.
- **Its own boot:** a boot id of its own, and a boot time up to `boot_spread_hours` earlier than the
  machine's (a time namespace: `SystemClock.elapsedRealtime()`, `/proc/uptime`, `btime`). Both
  change when the machine boots again, as a phone's do. Properties that hold values of this boot
  (`ro.boottime.*`, `ro.runtime.firstboot`, `sys.system_server.start_*`, service pids, the boot
  history, netd's IPv6 secret, serial numbers) are taken out of the app's property files.
- **A `/proc` of its own:** other apps' processes are hidden, as Android hides them, and the files
  that tell of the machine or count what every app does (the kernel command line, `/proc/stat`,
  disks, partitions, modules, interrupts, pressure, buses, sound cards) cannot be read.
- **A `/sys` with only what apps need:** the processors, cgroups, BPF maps, SELinux's files and the
  GPU the app draws with, without its monitors. No disks, firmware, USB, power supply or sensors.
  Its folders are 0755, made so on purpose (wabp.7): made with zygote's umask they were 0700, the
  app could not get to the GPU's folder, and Mesa drew every isolated app on the CPU (llvmpipe).
  To check an app: `cat /proc/<pid>/task/*/comm | grep -c llvmpipe` in Android is 0.

It is on by default. In `use.toml`, at the end, then `silver-rabbit-templates apply`:

    [isolation]
    enabled = true
    boot_spread_hours = 6     # 0 to 720

The boot time is a trade: apps that set an alarm by elapsed time since boot (`AlarmManager` with
`ELAPSED_REALTIME`) get it up to `boot_spread_hours` late, since Android keeps the machine's clock.
A longer spread hides the machine's boot better; `0` keeps the machine's boot time (the boot id
still differs). An app with an identity does not start if any of this cannot be set up, and
Silver Rabbit's log says why; `enabled = false` turns it all off.

What apps can still use to tell that two identities share a machine:
- **What Android's system services tell every app alike**, since Silver Rabbit changes only the
  app's own process: `ANDROID_ID` (already different for apps of different developers, but the
  same for apps signed by one developer, and unchanged by a re-roll); the other installed apps and
  their install times (for apps allowed to list them; the system's own packages were installed
  when Waydroid first started); storage size and free space; memory as `ActivityManager` reports
  it; the screen size and density; settings such as ringtones and the boot count; Android's own
  network address (section 5). These need code in the app's Java layer, or in Android's system
  server.
- **What the kernel answers native code directly:** `uname()` (the host's kernel version),
  `sysinfo()` (the machine's memory and uptime), `statfs()`, the processor itself (`CPUID`), and the
  GPU and its driver (OpenGL and Vulkan renderer names, WebGL in WebView).
- **`SystemClock.uptimeMillis()`** keeps the machine's clock: moving it would break touch input,
  which comes stamped with Android's clock. An app that compares it with `elapsedRealtime()` can
  work out the machine's boot time.
- **Signs of Silver Rabbit itself**, the same in every identity: the extra mounts in
  `/proc/self/mountinfo` (with the host's paths of Waydroid's data), and a `/sys` that holds little.
- **Behaviour:** they are used by the same person, and they all start again in the same few minutes
  after the machine boots (section 7 spreads them over those minutes, but a phone's restarts are
  its own).

## 7. Each identity starts at its own time

At every Android start, every app with an identity would start and reconnect to WhatsApp in the
same few seconds, as no separate phones do. So, in the first minutes after Android starts, each
identity has a time of its own, and until then no process of its app starts. At its time, the
companion sends the app the `BOOT_COMPLETED` broadcast that Android sent while it was held (as
root, to the app's own receivers on its user only, with Android's flags and its user), and the app
starts as it would have at boot.

- **The times:** the window (60 to 600 s after Android's start by default) has a slot for each
  identity in `random.json`, in an order each Android start draws again, and each identity's time
  is somewhere in the middle half of its slot. So two identities start at least half a slot apart
  (67 s with the four identities of the primary device).
- **Android's start** is its init's (`/proc/1/stat`), not the machine's: in Waydroid, `/proc/uptime`
  and the boot id are the host's, unchanged by an Android restart.
- **Nothing is stored:** each companion (64- and 32-bit) works the time out the same way for every
  process of the app, from the boot id, init's start, the app and the identities.
- **While an app is held, nothing can open it**, including the sidecar: its steps (link codes,
  linked devices, registrations, inventory checks, the viewer's WhatsApp) fail with "did not come to
  the front" until the app's time, at most 10 minutes after Android starts. Silver Rabbit's log
  says "is held after Android's start: it starts N s after it". After its time, the app starts as
  usual for the rest of that boot.
- **A held app is force-stopped** a second after each start Android tries. A refused start
  otherwise leaves Android waiting 10 s for the process, and Android 13 then tries the same
  receiver again: the broadcast queue would wait on that app until its time, and every app behind
  it would start late, all together. Stopped, the app is dropped from the queues at once and gets
  no broadcast until its boot, which is sent to stopped apps too (12-08: before this, the first
  build held Android's boot broadcasts for minutes).
- **What the app can tell:** its boot broadcast comes from the shell (`FLAG_RECEIVER_FROM_SHELL`,
  0x400000, and `FLAG_INCLUDE_STOPPED_PACKAGES` in its flags), without the 20 s allowlist Android
  gives boot receivers to start foreground services, and Android has a force-stop of the app in
  its exit history at every boot.
- **Android 13 defers boot broadcasts** to apps it rates background-restricted, until something
  starts the app, and then never answers the sender (12-08: MAG's Business, though its app op was
  unset). The companion sets `device_config activity_manager defer_boot_completed_broadcast` to 0
  (Android's default is 6), which persists and applies to every app on the device, and gives up on
  a boot broadcast after 60 s. `cmd device_config delete activity_manager
  defer_boot_completed_broadcast` puts Android's default back.
- **The broadcast fails** if the app's user is not running then (Android starts user 10 at boot):
  the app then starts the next time something starts it.

In `use.toml`, at the end, then `silver-rabbit-templates apply` (`status` shows it):

    [hold]
    enabled = true
    min_seconds = 60          # 0 to 3600
    max_seconds = 600         # min_seconds to 3600

`enabled = false` lets every app start with Android, as before.

## License

Silver Rabbit is a modified version of a program licensed under GPL-3.0-or-later, Copyright (c)
2025-2026 Seyud. The zip carries that program's `LICENSE` and `NOTICES` unchanged, and
`SILVER-RABBIT.txt`, which lists the changes and names the source commit. If you pass the zip or
the `.so` on to anyone, also give them the corresponding source: that commit plus this folder's
three patches.

The template library is under the MIT License, Copyright (c) 2025-2026 Seyud. The sync keeps its
`LICENSE-MIT` next to the templates, and the section it writes into `config.toml` points to it.

## WABP account companions

The companion controller reads the console's short-lived account policy and the primary device's saved slot inventory. A registered slot determines the Android package and user. A linked device borrows that package's effective exit. Both account slots in one app share the app's exit. A logged-out slot supplies no routing evidence. A manual mapping is available for an external phone, whose route the host cannot verify.

The console publishes its identity mode with the companion policy. A registered primary remains authoritative in all modes. An external declaration has to fit the same mode. `never` allows only the host address, `until-full` allows the host address or a free tunnel, and `always` requires a free tunnel. Declared tunnels reserve capacity in the same pool as Android. A linked device waits if the phone's declared exit cannot be used. The Android allocator refuses to share an occupied exit in the console's `until-full` and `always` modes. In `until-full`, placement can instead use Android's configured default route, which companion connections then inherit.

Install the matching WABP console, runtime and viewer in report mode first. They supply the named tmpfs volumes `wabp-companion-egress-v1` and `wabp-companion-viewers-v1`. Each volume root is owned by root with mode 0711. Only the console sees the primary-device control volume. The host controller expects the standalone viewer `wabp-web-viewer-web-viewer-1` and borrows its immutable image ID. It mounts each account's browser profile by Docker volume subpath.

Install these files from `ops/primary-device/host` in the same maintenance window as the matched host reconciler.

    install -m 644 silver-rabbit-companions.py /usr/local/libexec/silver-rabbit-companions.py
    install -m 755 silver-rabbit-net /usr/local/libexec/silver-rabbit-net
    install -m 644 silver-rabbit-companions.service /etc/systemd/system/
    systemctl daemon-reload
    systemctl restart silver-rabbit-net.service
    systemctl enable --now silver-rabbit-companions.service

With no companion TOML the controller publishes route reports and starts zero workers. For a canary, choose a registered noncritical account whose primary actually uses the desired exit. Inspect the interface routes before dedicating a private IPv4 prefix. Supply one /30 per numeric profile slot, counting from slot 1. For example, an unused /24 has room for slots 1 through 64. In `/etc/topomare/wabp/silver-rabbit-companions.toml`, use the installation's chosen prefix and slot.

    network = "10.254.242.0/24"
    enabled_slots = [3]
    max_workers = 1

Worker creation observes host pressure and the interactive starvation guard. The worker starts with Docker networking disabled. The controller attaches one private veth, installs an interface-scoped IPv4 rule and unreachable fallback, restricts forwarding to the selected uplink and configures that exit's DNS. Kernel leases cover established flows and expire when route evidence ages out. A primary outage fences the worker. A route change fences the old namespace before replacement. The root-owned recovery ledger and resolver files live under `/var/lib/silver-rabbit-net/companions`.

In WABP, enable the same slot using `WABP_COMPANION_ROUTING=slots:3` after the panel reports the worker ready. Use the normal maintenance window and account pacing. To expand, add confirmed slots up to the configured capacity, or set `all_slots = true` with an explicit worker budget. To pause a protected account, keep WABP enforcing and remove its slot from the host configuration. Retiring a worker preserves its browser profiles and Whatsmeow credentials.

Exclusive external tunnel reservations require the Android allocator with the reservation-lock change (v1.7.0-wabp.8). Existing managed primary routes work with the earlier v2 exit format. With an older allocator, an exclusive external exit stays reserved and blocked. Logical exit claims survive a stale console policy.

Run the policy unit tests with `python3 -B -m unittest discover -s ops/primary-device/host/tests`. The unprivileged kernel fixture uses disconnected namespaces and two local TCP/UDP responders. Run `unshare -Urnm python3 -B ops/primary-device/host/tests/companion-kernel.py` from the checkout.
