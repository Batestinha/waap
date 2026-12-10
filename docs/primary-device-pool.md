# Primary device pool: placement, density and app preference

Status: build step 1 is built (2026-12-07): the placement policy, its console page, the app preference with
a per-account override, critical accounts and the capacity view (see "What step 1 builds" below). Steps 2-4
wait for the open questions at the end. The measurements are real.

The primary device (`ops/primary-device`) holds the WhatsApp registration of every bot account. The bots
themselves run as linked devices, so the primary only has to be up for linking, relinking and WhatsApp's
periodic primary check-in. Today it is one Waydroid Android with two Android users (`PRIMARY_DEVICE_ANDROID_USERS`),
each with WhatsApp and WhatsApp Business, two accounts per app. This document proposes how it grows: more
accounts per Android, more Androids, and an operator-set balance between the two.

## What was measured

Waydroid (LineageOS, Android 13, SDK 33) on a 6-core host with 15 GB of RAM, idle two-minute windows, memory as
PSS over Android's cgroup. The second-instance figure comes from redroid 15 run beside it on the same host.

| Change | Memory added | Idle CPU |
| --- | --- | --- |
| One more running Android user, empty | +0.16 GB | not measurable |
| One more running Android user with WhatsApp and Business open | +0.45 GB (measured) | not measurable |
| One app process (per user, per app) | 0.12-0.15 GB | - |
| One more Android instance, bare (redroid) | +1.08 GB | ~1% of a core |
| One more Android instance with two users and both apps (redroid) | +1.71 GB | ~1% of a core |
| Waydroid's own base, derived from the live device | ~0.73 GB | - |

So four more slots cost about 0.45 GB as a new Android user and about 1.0-1.4 GB as a new Android: packing users
is 2-3 times cheaper per slot, and the gap widens with every user added.

Behaviour verified on the same device:

- `pm get-max-users` (4) is a setting: `setprop fw.max_users 8` takes effect at once. It is lost on reboot.
- Android reports at most 3 running users, but 4 (owner, work profile, two secondary users) ran together for a
  minute without Android stopping any. Android 13 enforces the cap when it switches users; a switch with more than
  3 running is untested.
- An app cannot be opened in a background user: `am start --user N` is accepted and does nothing. The user has to
  be in front.
- Apps opened while their user was in front keep running after the switch back to the owner.
- A user can have one work profile (`profile.MANAGED`, one per parent: a second is refused) and one clone profile
  (`profile.CLONE`, one per parent). WhatsApp and Business both open in a clone profile of the owner, beside the
  owner and its work profile, with no user switch.

## Model

```
pool ─ device (one Android: Waydroid here, redroid or another host later)
        └ Android user, by kind: owner, work profile, clone profile, secondary user
            └ app: WhatsApp or WhatsApp Business
                └ 2 slots
```

User kinds differ in how they run, not in what they cost:

| Kind | Starts with Android | Needs a switch to open an app | Slots |
| --- | --- | --- | --- |
| Owner (user 0) | yes | no | 4 |
| Its work profile | yes | no | 4 |
| Its clone profile | to be verified | no | 4 (registration to be verified) |
| Secondary user | no: started by the service | yes, once after each start | 4 each, up to the user limit |

The owner and its two profiles give up to 12 slots that need no switching. Each secondary user adds 4 more.
Removing a device or user that holds a registered account requires moving the account first.

## Settings

One policy, in one file, shown and edited on a console settings page:

- `businessShare`: the share of the device's accounts in WhatsApp Business, 0 to 100 (default 100); the rest go to
  WhatsApp. At 0 or 100 new connections use that app only. In between, each new connection goes to the app that
  keeps the device's mix closest to the share, and to the other app when that one has no place. A bot may name its
  own app instead. Moving a bot between apps already exists.
- `appSharing`: whether two accounts share one app, on a scale from never to always (default `always`):
  - `never`: one account per app;
  - `when-full`: an account gets an app of its own while one is free anywhere it may go, and shares one after that;
  - `always`: two per app, packed onto the first user with room.

  Accounts in one app share its identity on the device (the device model and network Silver Rabbit gives the app on
  its Android user) and its fate: a crash, an update or a logout touches both. Not sharing costs about 0.14 GB per
  extra app process, and half the accounts per Android user. A bot may set its own: one that never shares also keeps
  every other account out of its app, and one that shares only when out of room is joined only when no app of its
  own is left for the newcomer. The bots that predate Silver Rabbit's identities (TB1, MAG, GIZ) are meant to be set
  to `never`, so no new account takes their identity.
- `separateIdentities` (opt-in, default `never`): whether a new account gets an identity of its own, the device model
  Silver Rabbit gives its app and the app's own exit (a WireGuard address from silver-rabbit-net):
  - `never`: new accounts show the device as it is, from the host's address; `appSharing` decides the rest;
  - `until-full`: a new account gets an app of its own with an identity of its own while the pools allow it (an app
    that holds no account, and a free exit), then an app of its own without one, and only then a shared app;
  - `always`: a new account gets an app of its own with an identity of its own, or it is not connected.

  It wins over `appSharing` where they disagree, since accounts in one app share its identity: `always` never shares
  an app, `until-full` shares one only when out of room (an account that never shares still never does). An app
  that holds an account keeps the identity it has, whatever the setting; so do the direct identities (TB1, MAG, GIZ),
  which the host pins.

  With companion routing enabled for an account, Whatsmeow and the linked browser use the current managed primary's
  route. Neither claims another VPN exit. A primary without a dedicated identity uses Android's configured default
  route. If that route is blocked, the linked connections wait. Whatsmeow's device profile is applied at pairing.

  For an external primary, declare the exit the phone already uses in the account's Primary device panel.
  `never` allows the host address, `until-full` allows the host address or an available dedicated exit, and `always`
  requires a dedicated exit. A declared tunnel occupies one slot in the same pool as Android. WABP cannot configure
  the external phone, so an unavailable declaration blocks the linked connections until the route is available or the
  operator updates the declaration to match the phone.
- `usersPerDevice` and `runningUsersPerDevice`: how many Android users a device may have, and how many may run.
  `usersPerDevice` above 4 needs `fw.max_users` set at boot.
- `memoryBudgetPerDevice` and `hostMemoryFloor`: the service refuses to start a user or a device that would cross
  either, and the console says why.
- `maxDevices`: 1 today.
- Account tier: `critical` for accounts that other systems depend on, such as an MFA sender. A critical account is
  placed only on a kind that starts with Android (owner or profile), and moving it needs an explicit operator
  confirmation that names what depends on it.

"Performance" and "isolation" are two settings of the same policy, not two modes:

- Density: high `usersPerDevice` and `appSharing: always`, one device.
- Isolation: low `usersPerDevice`, `appSharing: never` or `separateIdentities: always`, more devices and exits.

## Placement

For a new connection or a move, the service picks the first free slot of the wanted app in this order:

1. a user that is already running: owner, work profile, clone profile, then running secondary users;
2. a stopped secondary user, if starting it stays within `runningUsersPerDevice` and the memory budget;
3. a new secondary user, if `usersPerDevice` and the memory budget allow;
4. a new device, if `maxDevices` allows.

An app that holds an account is used only when both accounts' sharing allows it, and with `when-full` on either side
only after every app of its own is taken. If the wanted app has no slot, the other app is used when the share is
between 0 and 100 or the bot's override allows it. Critical accounts
stop at step 1. Every step runs under the existing device lock, so placement waits for links and relinks rather
than competing with them.

### Separate identities

The console decides the identity of every app that holds no account, and silver-rabbit-net on the host applies it.
The two talk through two files beside the primary device's socket, in the volume only the console and the sidecar
mount (`/run/wabp-primary-device` in the console):

- `identity-policy.json` (the console writes it, atomically): the mode and, per app without an account
  (`com.whatsapp@10`), `own` or `none`, with an optional `fresh` token that asks for an identity no account used.
  Its `request` names the content. The console writes it when the device page shows a different plan, and before an
  account goes to an app that holds none.
- `identity-status.json` (silver-rabbit-net writes it, at most every 45 s and at each change): the request it has
  applied, the exits up and free (up, not named by an identity, not assigned), and per app whether it is in scope,
  has its device, its exit, and whether it is direct or pinned. The console trusts a report for two minutes.

Free exits go to apps without an account in the order placement tries them (the policy's apps, each on the users by
kind), so an exit is kept for the app the next account takes, not for one it never uses. Before an account goes to
an app that holds none, the console asks for that app's identity (made anew when an account used the one it has),
waits up to 90 s until the host reports it applied, and only then registers; when the host does not, nothing is
registered and the connection says why. Without a report from the host, `until-full` goes on without confirming,
and `always` connects nothing.

On the host, silver-rabbit-net's `console` setting names the console's folder, and use.toml's `[random] apps =
"console"` lets the console choose: the apps it chooses `own` join the list Silver Rabbit gives devices to
(`console-apps.json`, seeded with the apps that have a device when it is first used), those it chooses `none` leave
it (their identity is dropped and the app stopped), and an app that joins is stopped so that it gets its identity at
its next start. Nothing else changes in Android: no restart.

### Exits

An identity of its own leaves through an exit: a WireGuard connection from any provider, or from a server of your
own. The console names no provider: the Exits section on the Primary device page lists every exit as the host
reports it (up, last handshake, the identities on it, the apps it is assigned to) and manages them through the same
folder (`primaryDeviceExits.ts`):

- **Add** a provider's wg-quick config, dropped as a `.conf` file or pasted. The console seals it to the host's own
  key (X25519, HKDF-SHA256, AES-256-GCM, bound to the request) before it writes it to the folder, so only
  silver-rabbit-net opens it; the config's text is never logged, audited or stored by the console.
- **The host makes the key**, for providers and servers that take your own public key: the host makes a WireGuard
  key for the exit's name and reports its public key; register it with the provider, then add the config the
  provider gives (without `PrivateKey`), and the host puts its key in. No private key passes through the console.
- **Remove** an exit no identity uses, assigned to no app, and not Android's own (the host checks; its config is
  kept aside on the host).
- **Settings**: what a new identity does when every exit is taken (wait, or share the exit with the fewest
  identities), and exits assigned to apps. Android's own traffic (`system`) and the apps on the host's address
  (`direct`) stay set on the host, and are shown read-only.

Each change is a request file in `exit-requests/`; silver-rabbit-net takes it at its next pass (every 15 s) and
reports the result, which the console waits up to 45 s for. Each change is audited
(`operator_console.primary_device.exit_*`). A host that does not report exits (an older silver-rabbit-net) is asked
nothing, and one without python3-cryptography is sent no config.

## Lifecycle

- At Android start, Android starts the owner and its profiles. The service starts each secondary user that holds
  accounts and brings it to the front once to open its apps, then returns to the owner. This is a warm-up after
  every start (backups and restarts included), not a recurring rotation.
- Users that are kept running need no visits. A user that is stopped on purpose, to save memory, must be started
  and opened before WhatsApp's primary check-in limit (documented as 14 days without the primary online), with a
  safety margin.
- Creating a user: create it, install both apps for it (`pm install-existing`), grant the permissions the journeys
  need, warm it up.

## Capacity view

A console page listing, per device and Android user: kind, running or stopped, slots used and free per app, and
memory used against the budget, and the accounts each app holds, so two that share an app (and its identity) show.
With separate identities on, each app's identity too (its own with its exit, the device's, or the one it keeps), and
the exits free. Placement refusals appear there with their reason.

## Open questions, and how to settle them

1. Can an account be registered in a clone profile? A registration test on a spare number.
2. What happens on a user switch with more than 3 users running? One switch with 4 running, watching which user
   Android stops.
3. Does WhatsApp start by itself in a secondary user after that user is started, without a visit? One Android
   restart with a test user that had the apps opened before.
4. Is the 14-day rule enforced as documented? It needs a number whose linked devices can be lost for two weeks: a
   stopped user holding a spare test account, checked daily.
5. Where does `fw.max_users` persist on Waydroid? Waydroid's base properties file is the likely place; verify it
   survives a restart.

## What step 1 builds

- The policy is one console setting (`primaryDevice.placement.v1`), edited on the Primary device page under
  "Where new accounts go": `businessShare` (a slider from all WhatsApp to all Business) and `appSharing` (a slider
  from "Never share apps" through "Share when out of room" to "Share apps"). A policy saved before 12-08 with
  `appPreference` and `accountsPerApp` reads as the same choices (Business 100 %, WhatsApp 0 %; one per app
  `never`, two `always`) and is written in the new form at its next save. An account's own entry (its app, whether
  it may go to the other app when its own is full, its app sharing, and whether it is critical with what depends
  on it) is edited on the account's Primary device panel. Saves carry a revision, so two operators cannot
  overwrite each other.
- "Separate identities" in the same dialog: Never (the default), Until the pools run out, or Always. While it is not
  Never the app sharing slider is disabled, since separate identities decide sharing.
- The console picks the slot of every new connection and move, and names it to the sidecar. A number WhatsApp
  logged out registers again where it was. Connect account may choose the app for one connection.
- Users are tried owner, work profile, clone profile, then running secondary users; a move tries the user the
  number leaves first. Stopped users take no account yet (step 3).
- The sidecar reports each Android user's kind (from `pm list users` flags) and installed apps (from
  `dumpsys package`), and adds slots for apps it finds; `PRIMARY_DEVICE_BUSINESS_USERS` is only a first guess.
  Until it does, user 0 counts as the owner and other users' kind is unknown, so a critical account stays on
  user 0.
- The capacity view lists each user's kind, whether it runs and starts with Android, and per app the accounts
  held (by name) against the limit the policy and their sharing allow, with the reason when it takes no more. Memory is not shown: there is no
  budget to show it against until users are started and created (step 3).
- Not in step 1: `usersPerDevice`, `runningUsersPerDevice`, the memory budget, `hostMemoryFloor` and
  `maxDevices`, which only matter once the service starts and creates users and devices.

## Build order

1. The policy file, the settings page, `businessShare`, `appSharing` and the capacity view. Nothing changes on the
   device.
2. Clone profiles: settle question 1, then let placement use them. This takes a device to 12 slots without
   switching.
3. Secondary users: settle questions 2, 3 and 5, then automate creation and warm-up.
4. More devices, only for isolation or a second host.
