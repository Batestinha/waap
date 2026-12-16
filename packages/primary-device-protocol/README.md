# Primary-device protocol

Current package version: 0.1.0 (wire protocol 1).

The requests between the operator console (core) and the primary-device sidecar
(`ops/primary-device`): the Android device, running in Waydroid on the waap host, on which
waap's own WhatsApp accounts are registered. See [the sidecar](../../ops/primary-device/README.md).

**Transport.** HTTP/1.1 with JSON bodies over a Unix socket in a volume that only the console
and the sidecar mount. `GET /hello` lists the protocols the sidecar speaks.

**Who decides what.** The core decides which accounts exist, when to link or relink a provider,
and what to tell people. The sidecar performs device steps only. Before typing a pairing code it
checks that the device shows the named account, and it refuses otherwise.

**Slots.** WhatsApp holds two accounts per app and Android runs one app per user (the owner
and a work profile), so a slot is `u<user>a<1|2>`. The inventory says which number each slot
holds; `POST /inventory/verify` re-reads it from the device.

**Registration** is a job: `POST /registrations` starts it and it stops at `code-required` (and
`pin-required` when the account has a two-step PIN) until the core sends what WhatsApp asked
for. When the code goes to WhatsApp on another slot of this device, the sidecar reads it itself
(`automatic: true`).

**Secrets.** Pairing codes, verification codes and PINs travel only in request bodies and are
never logged or journaled. Both sides pass free text through `redactNumbers` before logging.
