# Primary-device sidecar

WABP's WhatsApp accounts have their primary device on the host: WhatsApp for Android in
Waydroid (Android 13). The bots' whatsmeow provider and the console's WhatsApp Web viewer are linked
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
the app it leaves, and the sidecar reads it there. The old slot is free after confirmed removal.
A failed cleanup leaves it logged out. A scan reconciles missing accounts after reading both apps
and can dismiss a matching numbered logout prompt. A stored registration alone cannot prove a move.
The scan never uses Delete chats. Registering anew
logs out every linked device, so the console relinks every provider and its workspace afterwards
(Accounts → the account → Transport Providers → Primary device → "Move to WhatsApp Business").

**Clearing a previous registration.** For a single-account logout that omits its number,
the private socket accepts `POST /inventory/reclaim-moved` with the old `source` slot key, the
`destination` key, the expected `number`, the source's `checkedAt` from inventory and explicit
`deleteLocalChats: true`. This permanently deletes the old app's local chats. Obtain the operator's
approval for that specific copy first. Keep the number in the request body and out of logs.
The service requires an isolated old slot, a matching live profile in the other app on the same
Android user, and the single-account logout controls. On versions that then show a numbered
“Remove account” sheet, the title must match the approved number before confirmation.
A second Android removal dialog must also match the number, app and Android user.
If removal finished but verification was interrupted, use the same reference fields and
`confirmEmptyOnly: true` **instead of** `deleteLocalChats` while the original welcome screen
is in front. This mode only reads Android's current window. It cannot open an app or click.
If the device cannot prove the source is empty, the slot stays unavailable. An ordinary logout stays reserved for the same number.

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
6. **Android recovery watchdog.** Copy `host/wabp-primary-graphics-watch` to `/usr/local/libexec/` (mode 0755), and
   `wabp-primary-graphics-watch.service` and `.timer` to `/etc/systemd/system/`; then
   `systemctl enable --now wabp-primary-graphics-watch.timer`. Every two minutes it reads the sidecar's
   `GET /graphics` and restarts Android when its graphics buffers keep failing (see Pitfalls, 12-08).
   Two consecutive Primary opens that fail to create an Android SurfaceControl also trigger recovery.
   A successful open or a new Android boot clears that sequence.
   When the graphics check cannot read Android, `GET /hello` confirms whether ADB is offline. The watchdog also
   restarts Android after at least four minutes of consecutive offline observations in the same Waydroid session.
   Recovery restarts the sidecar around Android. WhatsApp apps can take up to ten minutes to start after Android boots.
   It waits while the sidecar is stopped
   or runs a step, a backup runs or the host is under I/O pressure; an operator's viewer does not hold it up (its
   screen is black). At most one restart an hour and 4 a day: one that did not cure it leaves a WARNING in
   `journalctl -u wabp-primary-graphics-watch` for a person. `wabp-primary-graphics-watch --dry-run` shows what it
   would do.

**Restore** (a lost or broken data directory): stop `topomare-wabp-primary-device`, `wabp-primary-session` and
`waydroid-container`; move the old `data` aside; extract the newest snapshot as root with
`zstd -dc <snapshot> | tar --xattrs --xattrs-include='*' --acls --numeric-owner -C /var/lib/wabp-primary/.local/share/waydroid -xpf -`;
start the session and the sidecar again, then `POST /inventory/verify`. A snapshot from before a registration or a
move holds that number's old registration: the account must be registered again.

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
    (`holder`). The console moves the session's viewers to Web and refuses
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
  - The console reads Android's fixed density when a viewer opens. For desktop it reserves 688 dp
    along the shorter side for WhatsApp's tablet layout and the system bars. It keeps the viewer's
    aspect ratio where the 2.3 MP cap allows. For phone view it keeps the box's aspect ratio and
    limits its width to 560 dp. A window being dragged sends the size it settles on (400 ms), and
    touches wait for a frame of the new size.
  - The sidecar (`POST /viewport/sessions/:id/display`) never changes Android's density: it asks
    the bridge for the same size in dp at Android's own density. The session unit sets 240 dpi
    at boot with `GRID_UNIT_PX=12`. The module calls
    `weston_output_mode_set_native`, kiosk-shell reconfigures Waydroid's window, and Waydroid's
    composer hotplugs Android to the new size. A density change followed at once by a size change
    crashed SystemUI and system_server live (12-06, see the pitfalls).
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
  - The dedicated shell keeps Waydroid at the output size and position while negotiating a
    regular xdg toplevel. On a growing window, Android can commit the next geometry before
    acknowledging its configure. In xdg fullscreen this exceeds the old size and Weston
    disconnects the composer, taking SurfaceFlinger down with it. To test that ordering,
    run the mimic with `WABP_MIMIC_EARLY_FRAME=1` and grow 840×862 to 1316×1268.
    Verify both corner markers, all four edges and that the client stays connected. A
    successful bridge resize alone does not confirm the Android client survived.
- **Console** (`src/platform/operatorConsole/primaryDeviceViewportEngine.ts`) implements the
  viewer's engine interface. Mouse buttons become touches, a right click or a long touch becomes a
  long press, and the toolbar has Android's Back. WhatsApp Web's tools (files, the semantic tree,
  panels, media) are not offered. The status says `display: 'primary-device'` with the session's
  state; identity is what the sidecar proved, and no WhatsApp Web connection is recorded for it.

**Primary and Web in WhatsApp Remote.** Operators see an account's own WhatsApp
screens in the console's Native UI tab, in one of two places. The display shows one account at a
time, so it is the first choice, not the only one. `src/platform/operatorConsole/viewerPlacement.ts`
decides where each window may open:
- **Primary** is this display. It needs the device to hold the account. It is recommended whenever
  it is free.
- **Web** is the account's WhatsApp Web workspace. It needs the workspace to be linked, which
  onboarding and the relink supervisor do for every account, and a free Web window
  (`WABP_WHATSAPP_WEB_WINDOWS`, default 1). Chromium runs only while such a window is open. It is
  recommended when Primary is not free, or while a device step holds the device.
- **One account in both places.** A second operator can act on an account through Web while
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
- **Moving a window.** An operator moves their own view between Primary and Web; control comes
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
- **SystemUI can come back with the lock screen up (12-08).** Mesa's allocator
  (`android.hardware.graphics.allocator@4.0-service.minigbm_gbm_mesa`) aborted in `dri_flush` while SystemUI drew its
  clipboard popup. SystemUI and the launcher died with it, and SystemUI restarted with the lock screen showing,
  although the lock screen is off. While it shows, no app comes to the front, and every Primary open failed "WhatsApp
  of Android user 0 did not come to the front". Journeys now dismiss a lock screen that asks for nothing
  (`wm dismiss-keyguard`), journal it and start the app again. A lock screen that asks for a PIN is never dismissed;
  the open fails and says so. Android 13 here has no `clipboard_overlay_enabled` flag, so the popup cannot be turned
  off; the same Mesa stack also crashed the composer (12-06) and Business's renderer (12-08), so any drawing can
  set this off.
- **After a GPU hang, Android can lose all its graphics buffers (12-08).** The GPU hung at 19:16Z (`i915 ... GPU
  HANG`, a failed engine reset, then a chip reset). Android kept running, but from 19:32Z every new graphics buffer
  failed (`GraphicBufferAllocator: Failed to allocate (720 x 1600) ... : 5`, at least once a minute, idle or not):
  apps lost their windows (`dequeueBuffer failed`, `Surface lost`) and the console's Primary viewer showed black
  with only Android's navigation bar for hours, while everything else looked healthy (Android booted, WhatsApp in
  front, frames flowing, no crash). A check that finds the frames flowing is not enough; only an Android restart
  cured it. The sidecar now reads the allocator's failures once a minute (`graphics.ts`: 3 in 5 minutes, at two
  checks in a row, never in an Android's first 5 minutes), journals `graphics failing`, turns an open viewer busy
  with the reason instead of black frames, and answers `GET /graphics`, which the host's graphics watch (setup,
  step 6) reads to restart Android.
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

## WhatsApp Remote device integrations

The optional Android helper in `android/remote-files` supplies the **WhatsApp Remote** document
root and share target. Build with the Android 33 SDK and `build.sh`. Stage the APK in an isolated
Waydroid image and install it for each approved WhatsApp profile. Install the same build with
the image's platform signing key and set its browser role in that profile to enable direct
link forwarding. Android 13 only gives the helper the verified activity caller when it is
trusted by the system. The helper accepts links from the active WhatsApp package and rejects
links without a verified caller. Keep the existing browser role when testing file transfer alone.

Enable `PRIMARY_DEVICE_REMOTE_FILES=1` after testing the helper in the Android profile. While
in control, upload or drop files from the local browser, then choose **WhatsApp Remote** in the
Android document picker. To export a file or image, use the Android WhatsApp share menu and
choose **WhatsApp Remote** on the same profile tab as WhatsApp. Open **WhatsApp downloads**
in the viewer toolbar. Allow up to eight seconds for the list to refresh. Choose the filename to
download the original or **Copy** beside an image to put its pixels on the clipboard.
**Copy image from WhatsApp** in the viewer tools copies the latest shared image. Transfers
live in the helper's private profile storage and expire when control ends. No upload sends
a WhatsApp message.

Keep `android:documentLaunchMode="never"` on both helper activities. Android's share sheet
can request a new document when delivering `ACTION_SEND`. Screen pinning rejects a separate
task before the file receiver can run. Test with `python3 -B test/test_remote_manifest.py`
from this directory and check the compiled APK before installation. With a test account,
verify that the chooser, `SaveToViewer` and WhatsApp use the same task ID, the display stays
pinned, and a fresh control session starts with an empty list. A share cancelled with Android
Back should leave the existing list unchanged.

Enable `PRIMARY_DEVICE_REMOTE_NAVIGATION=1` after verifying shortcuts on the target WhatsApp
builds under task pinning. Phone shortcuts open the phone number via Android. Group and LID
shortcuts launch the exact chat ID and validate the on-device title against the account's
known chat. The shortcut can open chat information and search, or bring a media, starred,
privacy, encryption, report or chat lock control into view without changing it. The viewer
ends navigation if control changes or Android leaves the pinned task.

The optional `wabp-primary-audio.service` takes the place of the PulseAudio placeholder socket
for the isolated Waydroid profile. Start it before the Android session so the HAL can connect.
Confirm the dedicated sink and virtual microphone with the media service before enabling its
audio overlay. Roll back by disabling the audio unit, restoring the placeholder and recycling
the isolated Android session through the usual host lane.
