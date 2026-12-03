# WhatsApp Web viewer protocol

Current package version: 0.1.0 (wire protocol 2).

The messages between the operator console (core) and the engine that drives Chromium in the
viewer sidecar (`ops/web-viewer`). See [upstream components](../../docs/upstream-components.md).

- **Protocol 1:** the runtime hands the console a raw Chrome DevTools pipe, and the console
  drives the page itself.
- **Protocol 2:** the runtime hosts the engine, and the per-browser channel carries these
  commands, responses and events instead.

Both sides accept the current and the previous protocol. `GET /hello` lists the protocols a
runtime speaks; `negotiate()` picks the newest both support.

**Who decides what.** The core decides everything about people and accounts: which viewer
controls the page, settings, audit, the account a profile must belong to, media rollout and
TURN. The engine performs every page effect. An effect that comes from a viewer carries the
control epoch it was issued under, and the engine refuses it if control changed since. The core
names viewers only by opaque keys; the engine compares them for file transfers and keeps nothing
else about them.

**Files.** Bytes never cross the channel. Both sides mount the browser's shared files
directory: the core writes an upload there and names it in `upload`; `download` answers with the
path of a finished download for the core to stream.

**Framing.** UTF-8 JSON, one NUL byte after each message, at most 32 MiB per message. When the
core reads slowly, the engine keeps only the newest frame.

**Checks.** A browser launched with `check: true` runs only the live compatibility journeys
(`check`). The engine reports the account the page shows with `accountQuery`, and waits for the
core's `accountAnswer`: the core alone decides whether that account belongs to the profile.
Failure screenshots go to the shared directory's `evidence` folder for the core to keep. The
result carries a hash of the engine's private-probe code; the core counts probe results only
when that hash matches its own.

**Selection.** The console uses protocol 2 whenever the running viewer offers it, so a viewer
release switches it on and reactivating an older viewer switches it off. `WABP_WEB_ENGINE=cdp`
keeps protocol 1.
