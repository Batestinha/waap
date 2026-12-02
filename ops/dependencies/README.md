# Upstream dependencies with maintained patches

Currently installed, with their `patch-package` patches under `patches/`:

- `whatsapp-web.js` 1.34.8 (since 2026-11-26): lazy forwarding, digits-only
  address-book deletion and missing-LID handling. 1.34.8 absorbed the
  identifier and contact-action backports below.
- `@whiskeysockets/baileys` 7.0.0-rc14: one patch (see below).

The whatsmeow module is reconstructed separately; see
[ops/vendor/whatsmeow](../vendor/whatsmeow/README.md). The sections below record
how each patch came about.

The former `whatsapp-web.js` 1.34.7 baseline retained its npm integrity and receives the identifier
compatibility fix from upstream [PR #201832](https://github.com/wwebjs/whatsapp-web.js/pull/201832),
merged on 2026-09-26. Current WhatsApp Web message keys expose `$1` where the
published package expects `_serialized`; without the fallback, even reading a
group with messages fails with an IndexedDB missing-key error. The patch keeps
legacy identifiers working and normalizes IDs at the page and Node boundaries.
It omits the unrelated declaration formatting and a Contact method hunk absent
from the npm baseline. The downloaded upstream diff SHA-256 was
`cb84d5fc7088b707bbb274adfa1aa3bf602db7fc5b2420d4428a63f539e5abf2`.
`npm run deps:verify:whatsapp-web` exercises both identifier formats and missing
last-message keys against the installed package, offline, during postinstall.

The patch also adapts the forwarding portion of upstream
[PR #201950](https://github.com/wwebjs/whatsapp-web.js/pull/201950), which was still
open when reviewed on 2026-11-16. Current Web clients load the forwarding module
only with its feature bundle. WABP loads that bundle before the first forward,
bounds the load to ten seconds, and fails before sending if the module remains
unavailable. Offline checks cover already-loaded, lazy-loaded and missing modules;
the unrelated upstream changes to group creation, profiles and events are omitted.

The Contact block/unblock implementation is backported from the upstream
[1.34.8 source](https://docs.wwebjs.dev/structures_Contact.js.html), reviewed on
2026-11-16. It resolves the LID before calling the block action and no longer
calls the removed `getContactToBlockOnlyUseIfNoAssociatedChat` helper reported
in [issue #201866](https://github.com/wwebjs/whatsapp-web.js/issues/201866).
Offline checks exercise block and unblock with both identifier formats.

Address-book deletion also converts the documented digits-only phone number to
its `@c.us` identifier before calling `WAWebWidFactory.createWid`. Live Web
inspection on 2026-11-16 confirmed that the upstream bare-number call throws
`InvalidWidError` before deletion. The dependency regression test checks the
actual patched method against the required identifier shape.
Missing LID mappings fail before mutation. Profile inspection separately reports
unavailable optional fields instead of losing the usable contact information.

WABP installs `@whiskeysockets/baileys` from npm with its registry integrity in
`package-lock.json`. `npm ci` applies the checked-in `patch-package` patch and
runs offline regression checks. The Dockerfile copies both inputs before the
dependency install. A patch failure or behavioral regression fails installation.
Do not use `--ignore-scripts` for release qualification without subsequently
running `npm run postinstall`.

The initial upstream baseline is `7.0.0-rc14` (upstream Git commit
`7e7b0757e3f9f3c7789fb1cfd2f241d5002a199a`). The patch replaces the former
`vendor/baileys/whiskeysockets-baileys-7.0.0-rc13.tgz`, Git blob
`e5f77238bdb9b6f3ab4944ea3502a97bbcf01e18`, introduced by WABP commit
`880516518a5d34f0a183b65c98c0c8db75b87c34`.

The retained differences are:

- Wait for WhatsApp's pairing-code IQ acknowledgement and require its pairing
  reference; preserve notification and timeout options used by the adapter.
- Preserve the passkey notification/Shortcake flow, external signer boundary,
  pairing events, and the corresponding TypeScript declarations.
- Preserve robust WhatsApp version parsing, bounded fetching and a cache that
  does not downgrade a last-known-good version.

The upstream rc14 protocol version and other upstream fixes remain intact.
Generated declarations and source maps accompany the behavior they describe.
The tests use the installed package with controlled network collaborators;
they never pair a live account or send WhatsApp messages.

## Transport releases

The operator machine runs `wabp-transport-updates.timer` every Monday at 07:20 Europe/Lisbon. Its persistent timer catches up after downtime. `ops/transport-updates/run.py --check` reports the three transport selections and the WABP runtime candidate. Run the same command without `--check` to qualify and release them. Install the checked-in runner and units with `ops/transport-updates/install.sh` on the operator machine. It uses that account's existing GitHub and strongsidecar SSH access.

Baileys and whatsapp-web.js select newer nondeprecated stable npm releases. A release candidate tagged `latest` stays ineligible. A running release candidate moves forward to the same major's stable release or a newer version. Whatsmeow selects tagged stable Go modules when available. While the project has no stable tag, the job pins a descendant on upstream main at least seven days old and authenticates the exact Go module through the checksum database.

Every candidate starts from immutable upstream bytes plus an ordered WABP patch series. npm installs exact versions and checks integrity. The Go module retains a generated local tree for the daemon's Go `replace` directive. The build reconstructs that tree independently from the upstream ZIP and local patches. An exact upstream fix automatically disappears from the resulting patch. For a conflicting implementation, the job runs the issue's regression on a separate copy of the pristine upstream release. It also tests the assembled candidate with the remaining patches applied. A conflict without a corresponding test holds that provider independently.

The release job tests installed packages, WABP adapters, the offline Web fixture, TypeScript and both production roles on the shared guarded builder. Native changes also run the daemon/module tests and the existing PostgreSQL upgrade fixtures. It opens a scoped source PR and advances main only by fast-forward after qualification. New images have immutable digests. The host signs and stages the WABP source and images through the release authority. Activation selects the digest-named coordinated release store, its WABP manifest, broker, units and environment. Other services with coordinated environment links move to byte-identical files. Independently managed environments keep their own release selections. The running console, active accounts and MFA readiness must identify the expected release, and providers that were connected before rollout must recover. The console must also receive a successful status response from the production lifecycle broker for the active and paused bindings. A failed live check restores the previous release selections and running roles.

On the operator machine, inspect `journalctl --user -u wabp-transport-updates.service` and `~/.local/state/wabp-transport-updates/last-run.json`. Each run records the signed live release, connected accounts and checked broker bindings, including weeks when every package stays pinned. A pending promotion retains its Git commit and immutable image references across retries. Strongsidecar keeps its signed input, application manifest and deployment or rollback record under `/var/lib/topomare/release-candidate/wabp-transport-<12-character-commit>/`.

The 1.34.8 Web release includes the identifier and contact-action backports. Separate patches retain lazy forwarding, digits-only address-book deletion and missing-LID handling. The offline tests remain in place.

## Runtime and build dependencies

The same weekly unit resolves Node.js 22 Bookworm slim, the Go 1.26 Bookworm builder, Docker CLI 29 and its bundled Compose plugin. It checks the official OCI index and both Linux architecture manifests and configurations before writing a digest. It resolves Debian Bookworm, updates and security packages against a dated, signed snapshot. This includes Chromium, its shared libraries, media tools, fonts and upgrades to packages inherited from the Node image. PostgreSQL 16 client tools use signed PGDG package metadata and individual SHA-256 pins for each architecture.

The resolver updates npm lockfiles for the application and plugin SDK within their declared ranges. Exact third-party npm pins accept stable patch releases. It checks declared Go module updates against the Go proxy and checksum database. Local first-party archives and the patched WhatsApp transports retain their own releases. An incompatible library resolution is recorded under `held` in the weekly report. The installed lockfiles remain in qualification for every candidate.

Use `ops/transport-updates/run.py --runtime-only --check` on the operator for discovery in a disposable checkout. Omit `--check` to qualify and release. A new image pair requires a full source build, both TypeScript checks, native PostgreSQL migration tests, the compact Chromium fixture and transport regressions. Both roles verify their runtime inventory before the fresh two-account WhatsApp canary. The release journal binds the runtime manifest digest to the two images. A failure after activation restores the previous signed release. An interrupted promotion resumes through the existing pending journal.

The signed image contains the selected inputs in `/app/ops/dependencies/runtime-release.json` and the measured Debian inventory digest and native binary hashes in `/usr/local/share/wabp-runtime-inventory.json`. The application runs on linux/amd64. The resolver also checks availability of pinned linux/arm64 inputs. Host packages and the shared PostgreSQL and Redis servers have independent owners.

Subsequent transport updates refresh the inventory's lockfile hashes. Native builds measure both Go binaries again. The regular signed release audit checks the inventory in each running role. The operator keeps a manual runtime-only run in `~/.local/state/wabp-transport-updates/last-runtime-run.json` and the complete weekly run in `last-run.json`.

When a runtime candidate rolls back, the operator records the failing fixture stages, languages and issue categories in `rolled-back-<commit>.json`. Later weekly runs hold that package selection until its dependency versions or relevant WABP sources change, or the fixtures actually exercise a different WhatsApp Web build. A new snapshot date with identical selected versions keeps the hold. After an external repair, `ops/transport-updates/run.py --runtime-only --retry-held-runtime` runs the full qualification again. Each accepted runtime release requires both fixtures to complete all four languages and return private-probe reports.
