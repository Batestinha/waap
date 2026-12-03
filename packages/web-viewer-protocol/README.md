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
control epoch it was issued under, and the engine refuses it if control changed since. During a
live check the engine reports the account it sees and waits for the core's decision.

**Framing.** UTF-8 JSON, one NUL byte after each message, at most 32 MiB per message.
