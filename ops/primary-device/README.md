# Primary-device sidecar

WABP's WhatsApp accounts have their primary device on the host: WhatsApp for Android in
Waydroid (Android 13). The bots' providers (whatsmeow, Baileys, whatsapp-web.js) are linked
devices of those accounts. This sidecar drives WhatsApp on the primary device over adb. That lets
the console register a new account from just its number, and link or relink providers without a
person at a device.

It is a standalone service (`release: sidecar`). A WhatsApp or Android change is fixed and
released here without restarting the console or a bot. It holds no database URL, bot secret or
WhatsApp session. It reaches only the device's adbd and answers only on its Unix socket.

## What it does

The HTTP API runs over `/run/wabp-primary-device/primary-device.sock`.
`packages/primary-device-protocol` defines the schemas, which are protocol 1.

| Route | Purpose |
| --- | --- |
| `GET /health` | The process answers (container health check; never touches the device). |
| `GET /hello` | Protocols, revision, device reachability, Android users, WhatsApp version, busy. |
| `GET /inventory` | Slots and the numbers they hold, as last recorded. |
| `POST /inventory/verify` | Re-reads every Android user's accounts from the device. |
| `POST /link-code` | `{number, code}`: types a provider's 8-character pairing code into that account. |
| `POST /linked-devices` | `{number}`: the account's linked devices as WhatsApp lists them. |
| `POST /registrations` | `{number, displayName, slot?}`: starts registering a number; returns a job. |
| `GET /registrations/:id` | The job: `starting`, `code-required`, `pin-required`, `finishing`, `registered`, `failed`, `canceled`. |
| `POST /registrations/:id/code` | `{code}`: the 6-digit verification code. |
| `POST /registrations/:id/pin` | `{pin}`: the two-step verification PIN, only when WhatsApp asks for it. |
| `POST /registrations/:id/cancel` | Cancels a job that waits for a code or PIN. |

**Slots.** WhatsApp (`com.whatsapp`) and WhatsApp Business (`com.whatsapp.w4b`) each hold two
accounts, and every Android user has its own copy of each app. The slots are `u<user>a1` and
`u<user>a2` for WhatsApp, and `u<user>b1` and `u<user>b2` for Business on the users that have it:
the sidecar reads which apps each user has installed with every `GET /hello` and adds their slots
(`PRIMARY_DEVICE_BUSINESS_USERS` is only a first guess before it has read the device). A second
account can only be added to an app that already has a first one. The console's placement policy
(Primary device page, `docs/primary-device-pool.md`) picks the slot of every new or moving account
and names it in the request; without one, Business slots come first. `GET /hello` also gives each
Android user's kind (owner, work profile, clone profile, secondary user) and installed apps. The
12-05 layout:
- user 0 (owner) holds MAG and Test Bot 1;
- user 10 (work profile "GIZ") holds GIZ and has one free slot.

Business 2.26.48 installed 12-06 on users 0 and 10, from Play through Aurora Store (x86_64 splits
in the host kit). It keeps WhatsApp's class names (launcher `com.whatsapp.w4b/com.whatsapp.Main`)
and view ids under its own package, so the screen classifier reads both alike. Its popup-menu rows
are not clickable for accessibility; the journeys tap them.

**Moving an account between the apps.** A registration with `app` (or a `slot`) of the other app
moves a number the device holds: the number registers in the new app, WhatsApp shows the code in
the app it leaves, the sidecar reads it there, and the old slot ends `logged-out`. Registering anew
logs out every linked device, so the console relinks every provider and its workspace afterwards
(Accounts → the account → Transport Providers → Primary device → "Move to WhatsApp Business").

**In the console.** Operations → Primary device shows the device's state, what holds it now, every
slot with its account and the free places per app; "Check the device" runs an inventory verify in
the background. An account's Transport Providers tab links the account through the device ("Link
with the primary device": the connections that are not linked, then the console's WhatsApp Web),
with no registration, as long as the device's slot for the number is `registered`.

**People are needed only for what WhatsApp sends to them.** That is the 6-digit code, by SMS, by
call, or in WhatsApp on the number's previous device, and the PIN if one is set. When a number
moves between two slots on this device, the sidecar reads the code itself
(`automatic: true`).

**Every step proves itself.**
- A link code is typed only after the account's own profile page shows that number.
- A registration is recorded only after the profile page shows the new number.
- A screen the classifier does not know stops the journey (`unknown`) instead of guessing.
- Nothing that may already have happened is retried. Pairing codes and verification codes are
  single-use.

**Privacy.**
- Numbers, codes and PINs travel in request bodies and over adb's stdin, never in process
  arguments.
- Error messages and the journal (`journal.log` in the state volume, rotated at 5 MB) redact
  numbers.
- Invalid requests are refused without echoing their input.

## Build and test

```sh
cd ops/primary-device && npm ci && npm run typecheck && npm test && npm run bundle
docker build -f ops/primary-device/Dockerfile .    # from the repository root
```

The tests classify screens recorded read-only from the primary device (`test/fixtures`). Numbers
are replaced by fake numbers of the same shape and profile names by placeholders. Screens that
cannot be recorded without registering or linking are built in the test.

The image compiles the accessibility helper (`android/UiHelper.java`, run by the shell user
through `app_process`) against compile-only stubs, and dexes it with D8 from a pinned R8 release.
`android/build.sh <d8.jar> <out.jar> --check <android.jar>` proves the stubs against a real
`android.jar`: both dex outputs must be byte-identical.

## Install

**The console release comes first.** A WABP release whose console sets `WABP_PRIMARY_DEVICE_SOCKET`
(production pins `/run/wabp-primary-device/primary-device.sock`) creates the
`whatsapp-bot-platform_primary-device-ipc` tmpfs volume that `compose.yaml` attaches to. Until the
sidecar runs there, number-only onboarding fails with a clear message, relinks wait, and linking by
hand works as before.

1. **Host layer** (`host/`), as root:
   - Copy `wabpdevice.slice`, `wabp-primary-compositor.service` and
     `wabp-primary-session.service` to `/etc/systemd/system/`.
   - Copy `waydroid-container.service.d/wabp.conf` to `/etc/systemd/system/`.
   - Copy `wabp-primary-session.sh` to `/usr/local/libexec/`.
   - The display and session run as the `wabp-primary` user, with state in `/var/lib/wabp-primary`.
   - Then `systemctl enable --now wabp-primary-compositor waydroid-container wabp-primary-session`.
   - Cap Android's memory in `/var/lib/waydroid/lxc/waydroid/config` with
     `lxc.cgroup2.memory.high = 2560M` and `lxc.cgroup2.memory.max = 3G`.
   - `waydroid init` or an upgrade rewrites that file, so add the caps again afterwards.
2. **Image:**
   - Build it, then write `/etc/topomare/wabp/primary-device.env` with `PRIMARY_DEVICE_IMAGE`
     (digest), `PRIMARY_DEVICE_REVISION` and `PRIMARY_DEVICE_ANDROID_USERS=0,10`. WhatsApp Business
     is found on each user by itself; `PRIMARY_DEVICE_BUSINESS_USERS` may stay but is not needed.
   - Copy `compose.yaml` to `/etc/topomare/wabp/primary-device/` and
     `topomare-wabp-primary-device.service` to `/etc/systemd/system/`.
3. **Trust:**
   - Start the unit once. adb creates its key in the state volume, and `GET /hello` reports
     `reachable: false` until the device trusts it.
   - Append `adbkey.pub` from the volume to the device's `/data/misc/adb/adb_keys`
     (`sudo waydroid shell`), then restart the unit.
   - Each install has its own key, which you can revoke by removing its line.
4. **Inventory:** `POST /inventory/verify` once, so the slots hold the device's accounts.
5. **Backups.** Android's data directory holds every account's registration: losing it means registering
   each number again by SMS.
   - Copy `host/wabp-primary-backup` to `/usr/local/libexec/` (mode 0755), and the `wabp-primary-backup*.service`
     and `.timer` units to `/etc/systemd/system/`. Then `systemctl enable --now wabp-primary-backup.timer
     wabp-primary-backup-copy.timer`.
   - Nightly, the snapshot check archives `data` with Android stopped (about 30 s; linked devices keep running)
     to `/var/lib/wabp-primary-backups`, when a registration or a move has happened since the newest snapshot, or
     weekly. It waits, for up to 90 min, while the sidecar is stopped or runs a step of its own, or the host is
     under I/O pressure. An operator on the console's Primary does not hold it up: the console moves them to
     WhatsApp Web when the sidecar stops. It keeps the newest 2.
   - The copy unit then copies them to the backup disk inside the host's HDD window, checks each SHA-256, and
     keeps the newest 8. Its destination and window are set in the unit.
   - Take one by hand after a registration you want covered at once: `systemctl start wabp-primary-backup`
     (without `--if-changed` from a shell: `wabp-primary-backup snapshot`). `--dry-run` shows what it would do.
6. **Identities** (not installed yet): Magisk, a Zygisk and Silver Rabbit give every WhatsApp a device
   and an IP address of its own, per [host/silver-rabbit/README.md](host/silver-rabbit/README.md). Read
   [Identities](#identities-silver-rabbit) first: it changes the device the registered accounts see.

**Restore** (a lost or broken data directory): stop `topomare-wabp-primary-device`, `wabp-primary-session` and
`waydroid-container`; move the old `data` aside; extract the newest snapshot as root with
`zstd -dc <snapshot> | tar --xattrs --xattrs-include='*' --acls --numeric-owner -C /var/lib/wabp-primary/.local/share/waydroid -xpf -`;
start the session and the sidecar again, then `POST /inventory/verify`. A snapshot from before a registration or a
move holds that number's old registration: the account must be registered again.

## Identities (Silver Rabbit)

Without it, every WhatsApp on the device runs on the same Waydroid, and leaves from the host's IP address.
WhatsApp can see that its accounts share one device. Silver Rabbit (`host/silver-rabbit/`) gives WhatsApp
(`com.whatsapp`) and WhatsApp Business (`com.whatsapp.w4b`) an identity of their own on each Android user
(`package@user`, on users 0 and 10). The identity is a device model and build, a WireGuard exit and a
machine (network, kernel, boot, `/proc` and `/sys`), set up before any of the app's code runs. No other
app gets one, and Android itself keeps Waydroid's device. Which apps is `[random] apps` in Android's
`/data/adb/silver_rabbit/config/use.toml`: the template tool writes these two there when it first runs,
and any installed package can be added. `host/magisk/wabp-primary-magisk` installs Magisk, a
Zygisk and the module. `host/silver-rabbit-net` runs the exits on the host. `host/silver-rabbit-templates`
keeps the device templates.

Before it goes on in production:

- **The registered accounts get a new device.** At its first start with Silver Rabbit, each WhatsApp gets a
  random device model and build, and with exits on, a new IP address. Its registration stays, but WhatsApp
  may take the change for a new phone. Try it first on an account that can be registered again. The
  install snapshots Android's data first, and that snapshot is the way back (see Restore). Snapshots taken
  later carry the identities too, in `/data/adb/silver_rabbit`.
- **Identities are per app and user, not per account.** Accounts kept in one app on one user share its
  device and exit. Accounts that must not be seen together need different apps or users.
- **No exit, no start.** With exits on and `when_full = "refuse"`, a WhatsApp that cannot get an exit of its
  own does not open, and the sidecar's steps on it fail. Have one exit for each of the two apps on each
  user where it is installed (four for both on users 0 and 10), plus one for `system`.
- **Install the template tool and sync right after the module.** Until the first sync writes the pool,
  Silver Rabbit does not know `apps` yet: no WhatsApp starts, and neither does any other user app.
- **`system = "block"` cuts Android's own traffic off,** and that of every app but the two WhatsApps:
  Google Play services (push), the Play Store (updates) and the system's time and downloads. Unless that
  is wanted, give `system` an exit of its own.
- **Changing an identity stops the app.** `silver-rabbit-templates reroll`, an `exclude`, or turning exits on
  or off force-stops the WhatsApps it changes, and a sidecar step on them then fails. These tools do not
  ask the sidecar first. Run them while `GET /hello` shows no step, or with the sidecar stopped. The
  6-hourly template sync does not change an existing identity. `wabp-primary-magisk` asks the sidecar and
  stops it while Android restarts, as a backup does.
- **No WhatsApp opens in the first minutes after Android starts.** Each identity's app starts at its own
  time, 1 to 10 minutes after Android starts, so that they do not all reconnect in the same seconds
  (`[hold]` in `use.toml`; [section 7](host/silver-rabbit/README.md#7-each-identity-starts-at-its-own-time)).
  Until then, a sidecar step or viewer on that app fails ("did not come to the front"): after an Android
  restart, wait 10 minutes before steps on the WhatsApps.
- **Upgrade Silver Rabbit over the installed one** (`module install` the new zip, at one restart). Removing it
  first starts Android without it, and every WhatsApp reconnects as Waydroid, from the host's address.
- **What stays the same:** the sidecar's adb and its UI helper run as the shell user, outside any app, so
  Silver Rabbit does not touch them, and the exits let adb's replies through. The viewport works through
  Weston, outside Android. Magisk denies the shell user root (`--shell-root` would give the sidecar root
  on the device).
- **The host needs `wireguard-tools`** (`wg`), and a `/24` for `identity_net` that no network on the host
  uses: `10.254.241.0/24` by default. Waydroid has `10.254.240.0/24`, and Docker has `10.240.0.0/16`
  and `/20`s from `192.168.16.0`.

## The viewport: the device's display in the console

The console's viewer shows the primary device's own display for every account the device holds,
instead of a WhatsApp Web browser. Frames are captured from Waydroid's Wayland compositor and
touches and keys go back in through Wayland, so nothing on the device changes and Android sees
an ordinary touchscreen and keyboard. Accounts the device does not hold, and every account while
the viewport is not installed, still open WhatsApp Web.

```
Waydroid ── Weston (headless) ── wabp-viewport.so ── input socket ─┐
                │ weston_capture_v1                                │ touch, keys, clipboard
                └── wabp-viewport-bridge ── viewport.sock ── sidecar ── primary-device.sock ── console
                     JPEG frames, only while watched        (proves the account, holds the device)
```

- **Host** (`host/viewport/`, built on the host against its Weston 14):
  - `wabp-viewport.so` is a Weston module. It gives the display a touch and keyboard seat fed
    from a private socket, lets only Weston's own user capture the output, and carries the
    clipboard both ways. Waydroid serves Android's clipboard over Wayland, so pasting is "set the
    selection, then Ctrl+V".
  - `wabp-viewport-bridge` (unit `wabp-primary-viewport.service`) captures the display while
    someone watches, drops unchanged frames, sends JPEG at up to 8 fps (2 fps while nothing
    changes), and forwards input. It is the only client of the module's socket and accepts only
    the containers' uid (62003) on `/run/wabp-primary-viewport/viewport.sock`.
  - Measured on a throwaway headless Weston (pixman), 720x1600: a screen that changes every frame
    costs the bridge 7.6 % and Weston 1.9 % of one core at 8 fps; a still screen 0.2 % + 0.3 %.
- **Sidecar** (`viewport.ts`): one session at a time, because the display shows one account.
  - A session brings the account to the front and proves it on its profile page before any frame
    is relayed.
  - While another device step runs (`busy`), frames stop. The account is proved again before
    they resume.
  - Control holds the device. It lapses after 3 minutes without input. When it ends after any
    input, the account is proved again, because whoever controlled could have switched accounts or
    apps.
  - The sidecar's own steps come first (user 12-06). A step that needs the device while someone
    controls it ends that control at once (`control-ended preempted` in the journal) and runs; a
    control request while a step waits is refused. `GET /hello` says who holds the device
    (`holder`). The console moves the session's viewers to Secondary (WhatsApp Web) and refuses
    Primary until the step ends.
  - Text a US keyboard types goes as keys, other text through the clipboard. A wheel notch is a
    short swipe that stops before lifting, so Android does not fling. Keys that would leave
    WhatsApp or sleep the device (Meta, Home page, Search, Power) are dropped.
- **Kept inside WhatsApp** (`appLock.ts`). Control pins the account's WhatsApp task with Android's
  screen pinning (`am task lock <task>`). The adb shell user may start it without a device owner.
  Android's stricter lock task mode with an allowlist needs a device owner, which Android refuses
  while the work profile and the WhatsApp accounts exist.
  - Pinned, Android refuses every new task: another app, the home screen, Recents, and WhatsApp's own
    screens that open a task of their own (calls). The notification shade is disabled.
  - Another app's activity that WhatsApp opens inside its own task is not refused: on the device the
    notification tone picker opened inside the pinned task, while WhatsApp's web links were refused
    (the browser starts a task of its own). A guard reads what is in front every 1.2 s while someone controls. Another app inside
    WhatsApp's task gets Back, then a force-stop. Another task in front means the pinning ended:
    WhatsApp starts again and is pinned again. When neither works, control ends and the account is
    proved again. Permission prompts, the share sheet, the document picker and the notification tone
    picker over WhatsApp pass.
  - Touches that start on the status bar or the navigation bar never reach Android: the shade, Home,
    Recents and pinning's own exit (touch and hold Back and Overview) live there. The toolbar's Back
    still works. The bars' sizes come from `dumpsys window displays` at control and after a resize.
  - A WhatsApp that cannot be pinned (not in front) refuses control: `409 not-locked`.
  - Android unpins before control lets the device go, because the sidecar's steps start other apps
    and users, which a pinned display refuses. The first step after a sidecar start unpins whatever a
    previous run left.
  - Waydroid's per-app mode (`waydroid app launch`, `waydroid.active_apps`) does not do this. It only
    chooses what the composer shows: the whole of Android still runs, and an app that WhatsApp opens
    shows as the next window.
- **Resizing.** The display takes the size of the viewer's box, as WhatsApp Web's window does:
  - The console asks for device pixels and a density at which one dp is one CSS pixel, so WhatsApp
    lays out for the box. A box up to 760 CSS px wide gets twice the pixels (320 dpi), a larger one
    one pixel each (160 dpi). Past 2.3 MP the box gets fewer pixels of the same shape, and below
    120 dpi the layout is a little smaller than the box. A window being dragged sends the size it
    settles on (400 ms), and touches wait for a frame of the new size.
  - The sidecar (`POST /viewport/sessions/:id/display`) never changes Android's density: it asks
    the bridge for the same size in dp at Android's own density (320 on strongsidecar), so a box
    asked for as 780x1688 at 320 dpi stays 780x1688 pixels. A box asked for as 1280x900 at 160 dpi
    would be 2560x1800 pixels: past 2.3 MP it gets 1810x1272 (905x636 dp), which the console shows
    scaled. The module calls
    `weston_output_mode_set_native`, kiosk-shell reconfigures Waydroid's window, and Waydroid's
    composer hotplugs Android to the new size. A density change followed at once by a size change
    crashed SystemUI and system_server live (12-06; see the pitfalls); size changes alone held.
  - The device's own steps read and tap the display as Weston starts it (720x1600, Android's own
    density). Before every step but a person's control, the sidecar puts that back inside the
    device lock, and proves the account at it. The viewer's size returns once the account is shown
    again. Closing the session, the bridge reconnecting and the sidecar stopping restore it too.
  - Weston's stock headless backend cannot change its output's size (`switch_mode` is NULL, in
    14.0.2 and on upstream main). `host/viewport/weston-headless/` patches that backend
    (`headless-switch-mode.patch`) and builds it as `headless-backend.so`, which
    `wabp-primary-weston.sh` loads through `WESTON_MODULE_MAP` only when its Weston version
    matches. Otherwise the stock backend runs, the bridge says `resize: false`, `GET /viewport`
    says `resizable: false`, and the display keeps its size: the console shows it scaled.
  - Weston's stock kiosk-shell cannot keep Waydroid's window right when the output changes size,
    so the backend is not used without `host/viewport/weston-kiosk-shell/`'s patched
    `kiosk-shell.so`, loaded the same way. Waydroid's main surface is a 1x1 background stretched
    to the size it was first given, and Android draws in a subsurface. Stock kiosk-shell centres
    the window by the bounding box of both, which still has the old size when the output resizes,
    and centres again only when the main surface changes size, which it never does. Frames came
    out offset and clipped. Weston also compares a new size with that main surface's size, so a
    resize back to the first size (720x1600, before every step) never reached Waydroid. The patch
    places the window by its geometry, which Waydroid sets to the new size at once, and sends the
    size again with the xdg `resizing` state until the geometry fits. `waydroid-mimic.c` holds a
    window the way Waydroid does, to check that without Android.
- **Console** (`src/platform/operatorConsole/primaryDeviceViewportEngine.ts`) implements the
  viewer's engine interface. Mouse buttons become touches, a right click or a long touch becomes a
  long press, and the toolbar has Android's Back. WhatsApp Web's tools (files, the semantic tree,
  panels, media) are not offered. The status says `display: 'primary-device'` with the session's
  state; identity is what the sidecar proved, and no WhatsApp Web connection is recorded for it.

**Primary and Secondary: the console's Native UI.** Operators see an account's own WhatsApp
screens in the console's Native UI tab, in one of two places. The display shows one account at a
time, so it is the first choice, not the only one. `src/platform/operatorConsole/viewerPlacement.ts`
decides where each window may open:
- **Primary** is this display. It needs the device to hold the account. It is recommended whenever
  it is free.
- **Secondary** is the account's WhatsApp Web workspace. It needs the workspace to be linked, which
  onboarding and the relink supervisor do for every account, and a free Web window
  (`WABP_WHATSAPP_WEB_WINDOWS`, default 1). Chromium runs only while such a window is open. It is
  recommended when Primary is not free, or while a device step holds the device.
- **One account in both places.** A second operator can act on an account through Secondary while
  the first acts on Primary.
- **The lock.** While another operator acts on Primary (holds control and used it in the last 3
  minutes, the device's own control lapse), interacting there is locked and taking control is
  refused. Watching stays allowed. Primary showing another account is locked while another operator
  has it in front of them.
- **Giving way.** A window nobody has open gives way at once. A window only the asking operator
  looks at, or one open only in hidden tabs, gives way only when nothing else is free. Another
  operator's window never gives way.
- **Otherwise it waits.** The window says why (which account Primary shows), and opens when a
  window closes. Automatic retries take only free places.
- **Moving a window.** An operator moves their own view between Primary and Secondary; control comes
  along where the new place allows it. The window left behind closes when nobody else watches it.

So `ops/web-viewer`, its compatibility monitor and the viewer qualification stay, even when every
account is on the device. Each account keeps its workspace as one of its four linked devices.

**Install** (as root, after the sidecar):
1. Build on the host: unpack the `-dev` packages of libweston-14, libwayland and libjpeg into a
   sysroot and run `SYSROOT=<dir> host/viewport/build.sh`. It links against the host's own
   libraries and prints both checksums.
2. Install `build/wabp-viewport.so` and `build/wabp-viewport-bridge` to
   `/usr/local/lib/wabp-primary/` (root-owned, 0755).
3. Copy the changed `wabp-primary-compositor.service` (it loads the module with `--modules=`) and
   `wabp-primary-viewport.service` to `/etc/systemd/system/`, then `daemon-reload`.
4. Restarting the compositor restarts the session, and with it Android. Agree on a window with
   whoever drives the device, then
   `systemctl restart wabp-primary-compositor wabp-primary-session && systemctl enable --now wabp-primary-viewport`.
5. Recreate the sidecar container so it mounts `/run/wabp-primary-viewport`.
   `GET /viewport` then answers `available: true, input: true`.

**Install resizing** (as root; optional, the viewport works without it at a fixed size):
1. Build with the Weston source as well: unpack the `-dev` packages of libweston-14, libwayland,
   libjpeg, pixman, cairo and wayland-protocols into the sysroot, unpack Weston 14.0.2's source
   (the tarball the host's package was built from), and run
   `SYSROOT=<dir> WESTON_SRC=<weston-14.0.2> host/viewport/build.sh`. It refuses another Weston
   version.
2. Install `build/headless-backend.so`, `build/kiosk-shell.so` and their `.weston-version` files
   to `/usr/local/lib/wabp-primary/`, the rebuilt module and bridge as above, and
   `host/wabp-primary-weston.sh` to `/usr/local/libexec/` (all root-owned, 0755 but the version
   files 0644). Install both or neither: the backend without the shell garbles the frames.
3. Copy the changed `wabp-primary-compositor.service` (it starts Weston through the wrapper),
   `daemon-reload`, and restart the compositor, the session and the bridge in an agreed window.
   The compositor's journal names both modules from `/usr/local/lib/wabp-primary`;
   `weston.log` says `output resizable`; `GET /viewport` says `resizable: true`.
4. Rollback: move both version files aside. The wrapper then starts Weston's own backend and
   shell at the next compositor restart.

**Viewport pitfalls.**
- **Rebuild the module on every Weston upgrade.** It uses libweston's private seat API and is
  compiled for one major version. On another it refuses to load, and Weston starts without it:
  the bridge then reports `input: false` and the console keeps WhatsApp Web. The patched headless
  backend is pinned to one exact Weston version: after an upgrade the wrapper falls back to the
  stock backend (fixed size) until it is rebuilt from the new source.
- **Never change Android's density next to a size change (12-06).** Live, `wm density 320`
  followed at once by a resize to 780x1688 crashed both SystemUI processes ("Adding window
  failed: bad array lengths", recreating the navigation bar) and then system_server
  (`Task.updateSurfaceSize` in `onDisplayChanged`). Android restarted its framework (the boot
  animation in the viewer), the apps were killed, and Android's Ethernet never came back:
  no ARP answer, no adb, the primaries offline, until `wabp-primary-session` (with the compositor)
  restarted. Size-only changes held through every size tried, across the 600 dp tablet line.
- **Android's density is set only as it starts (12-08).** `GRID_UNIT_PX=16` in
  `wabp-primary-session.service` makes Waydroid write `ro.sf.lcd_density=320` into the session's
  properties, so Android starts at a phone's 360x800 dp, as every identity's app would see on a
  phone. To change it, edit that line and restart the session; never `wm density` on a running
  Android. Without the line, Android takes the display's own 180 dpi (400x889 dp).
- **The backend alone garbles the frames (12-06).** The first live try loaded the patched
  backend with Weston's own kiosk-shell. Android re-laid out on a resize (WhatsApp went two-pane at
  1280x900, 160 dpi), but the frames were offset and clipped, and the restore to 720x1600 never
  reached Waydroid, so the next step ran at the viewer's size and failed. Both come from stock
  kiosk-shell (see Resizing); the patched shell fixes them.
- **Persisted Waydroid sizes win.** Waydroid's composer ignores a new size when
  `persist.waydroid.width` or `persist.waydroid.height` is set; keep `waydroid.cfg [properties]`
  free of them.
- **A sidecar that dies mid-session leaves the viewer's size.** It is put back as the sidecar's
  bridge connects again, and before the next step runs in any case.
- **Weston does not ignore SIGPIPE.** The module writes to clipboard pipes with SIGPIPE blocked,
  and it always reads a selection to the end, because Waydroid's composer dies of SIGPIPE when its
  reader closes early.
- **The seat has a keyboard, so Android may hide its on-screen keyboard** while the viewport's
  keyboard is attached. Typing in the console still works.
- **Capture is for Weston's own user only** (`wabp-primary`, which the bridge runs as). Weston
  refuses capture to clients of any other uid.

## Pitfalls

- **Never use `lxc.cgroup2.devices.deny` in the Waydroid config.** On 12-05 one `c 81:* rwm` line
  turned the device policy into deny-all, and Android did not boot.
- **A fresh WhatsApp shows a "custom ROM" alert.** Journeys dismiss it with its second button (*Cancel*;
  *OK* in Business). Business titles it with its own `alertTitle` id, so the alert is known by its message.
- **Both apps share view ids.** A journey reads only its own app's nodes, and starts the app again when BACK
  closed it, so the other WhatsApp underneath is never taken for its screen.
- **A move leaves a dead account in the app the number left.** WhatsApp keeps it in its account list and,
  when it is the active one, shows "Remove account from this device?". Its *Remove account* starts an
  activity after the home screen has closed, which Android 13 aborts as a background activity start
  unless the app launched an activity within the last ~10 s ("Abort background activity starts" in
  logcat; the dialog comes back). Journeys open the app afresh and click at once; a move removes the
  account right after it finishes, and an inventory check removes one whose number another slot holds.
- **A link finishes only while the new device stays online.** After the code, WhatsApp shows "Logging in…" until
  the new device has finished its first sync (over a minute in Business); a device that goes offline meanwhile
  leaves "Couldn't link device". The console must keep its link browser open until the device reports the link.
  Business then asks for the device's name (`save_device_name_btn`); journeys name it `Bot platform`.
- **Business's settings and profile differ.** Its settings head the list with `profile_info` /
  `profile_info_name`, it has no Edit-profile menu item, and its business profile shows the number in
  a `business_phone_number` row near the end (sometimes under a one-time "Not now" sheet).
- **A full app has no "Add WhatsApp account" row.** Its account sheet is recognised by the Dismiss
  handle and the numbered account rows.
- **A snapshot taken while WhatsApp animates shows key elements below the display.** The
  classifier calls it `transition` and journeys wait.
- **WhatsApp's QR scanner asks for the camera.** The link-code path refuses the camera and opens
  "Link with phone number instead".
- **After a number is registered again**, its old linked devices are logged out, and that
  includes the console's WhatsApp Web workspaces. Restart the runtime before relinking whatsmeow
  ("invalid use of deleted device" otherwise), and unpair Web before asking it for a new code.
