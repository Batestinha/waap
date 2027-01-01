# Console releases

A WAAP release restarts every bot, so each one reconnects to WhatsApp. That is too much for a change that
touches only the operator console, such as new wording, a layout fix or another page. A console release
ships the console alone: only the console container restarts. The bots, their WhatsApp connections, the
lifecycle broker and the other WAAP containers keep running.

The console and the bots share four contracts. A console release may go out only while all four are
unchanged:

| Contract | What the bots and the console share |
| --- | --- |
| `database` | The Prisma schema and its migrations. Only a WAAP release migrates the database. |
| `runtimeApi` | The bot's HTTP bridge, the console's client for it, action definitions, configuration, job and outbox payloads, WhatsApp controls, crews. |
| `lifecycleBroker` | The broker's wire protocol, its Go sources and the console's client for it. |
| `plugins` | The plugin SDK, the module loader, the plugin runtime and the console's plugin services. |

`ops/release/console-component.json` lists the files behind each contract. It also lists what the console
owns and which console files the bots load too. When moving or deleting a file, update its contract entry in the same commit. The core Dockerfile runs `node scripts/console-component.cjs contract --root /app` before compilation so an incomplete image cannot become the base for console releases.

## Shared appearance release

Use the platform appearance cutover when the kit, shared archive and profile schema change together. Verify the archive pin and kit stamp with `npm run check:ui`. A migration of local profile settings requires the signed core release. Confirm the matching member archive is active before that release, and run archive replay and the console smoke checks under the host pacing and restart rules. Keep the matching rollback images and a scoped backup of the affected settings until verification completes.

A full image build for the managed installation must carry the account-delivery component
from the signed running application image when that component is selected. Verify the
component digest and its pinned plugin before activation, then check sender and relay
readiness after recycling each account.

## What a console release may change

Two checks in `scripts/console-component.cjs` decide whether a change can go out as a console release:

- `node scripts/console-component.cjs change --repo . --base <running release commit>` lists every file
  changed since the running WAAP release. It passes only when:
  - every changed file is one the console owns, under the declaration at both commits, so a change to the
    declaration cannot widen it;
  - documentation and tests (`inert`) may change too, since no image runs them;
  - no contract changed.
  It exits 3 when the change needs a WAAP release, and names the files or contracts that are the reason.
- `node scripts/console-component.cjs ownership` follows the imports from the bots' entry points
  (`runtimeEntryPoints`) and fails if any of them loads a file the console owns. Such a file belongs under
  `shared`. A console release can't change it, because the bots would still run the old copy. The
  neutral host boundary workflow runs this check, and the checker's tests, on every pull request.

A console file that turns out to matter to the bots, such as a type or a client they use, belongs in a
contract. Add it there in the same pull request that makes the bots depend on it.

The console owns the implementations in `operationsService.ts`, `accountRuntimeService.ts` and
`pluginPackagePages.ts`. Their browser routes, account summaries, device workflows and package
presentation can ship in a console release. The runtime HTTP server and bridge client, lifecycle
broker and its client, plugin SDK, database schema and shared transport types keep their own contracts.
The import-ownership check also rejects console implementation code loaded by a bot or worker.

For a core running the previous ownership declaration, the signed console release controller recognizes
one reviewed pair of declaration hashes. It verifies both source trees and images against the new
contract, records the running application's original contract, and checks both digests during activation
and reactivation. Operators can review this transition in the console release receipt.

## How the host runs one

A console release is one image layer on the running release's console image. It carries the changed
console sources, their compiled output and a rebuilt browser client. The signed WAAP release set and its
manifest stay unchanged, and so do the MFA release receipts the bots run with. `runtime.env` records the
choice:

```
WABP_CONSOLE_RELEASE_IMAGE=<registry>@sha256:<digest>
WABP_CONSOLE_RELEASE_REVISION=<40-character commit>
```

`ops/release/image_manifest.py` reads it when it starts the stack or the console:

- It checks the selection before it starts anything. It must be an immutable image reference and an
  exact commit.
- Only then does it add `docker-compose.console-release.yml`, which runs the operator console from
  `WABP_CONSOLE_RELEASE_IMAGE`. The release's own Compose files name only release manifest images, as
  the host's release authority requires.
- The Compose model it produces must differ from the release's only in the console's image and these two
  values.
- Both settings are left out of the recorded model, so the release manifest, its digest and every receipt
  bound to it stay the same.

The console reports its release in the compatibility status (`installed.consoleRevision`). The monitor
checks the image the console actually runs.

## Releasing

The maintainers' `console.py` builds a console release and `console_host.py` applies it:

1. It checks the commit with the running release's own copy of `console-component.cjs`. A release can't
   approve itself.
2. On the guarded builder, it builds the layer on the release's console image. The build runs these
   checks:
   - the changed sources compile, and nothing else compiles differently;
   - the whole tree and the browser client typecheck;
   - every changed module loads;
   - the overlay holds console-owned files only;
   - the candidate's contracts equal those of the release's application image;
   - the monitor's suites pass.
3. It signs a manifest that names the commit, the image, the contract digest and the WAAP release it was
   built for.
4. On the host, under the same lock as WAAP releases, it checks the signature and that the same WAAP release
   still runs. It refuses while an operator has a WhatsApp Web viewer open, while the monitor is busy, and
   within six hours of a 429 from WhatsApp. Then it pulls the image, selects it in `runtime.env` and
   recreates the console alone.
5. It then checks that:
   - the console answers;
   - the console runs the selected image and commit;
   - no other WAAP container restarted;
   - the console reaches every bot through the lifecycle broker;
   - every bot and the console report the same contracts;
   - the compatibility monitor, which checks every fixture account once more after the change, passes.

   If any check fails, it selects the previous console again, so the release rolls back. A rolled-back
   release isn't tried again: fix it and release a new commit.

Console releases go out from `main`. Each is built against the running WAAP release and contains every
console change since that release, so a console release replaces any earlier one rather than stacking on
it. `console.py --reactivate <commit>` goes back to an earlier console release that passed its checks on
the same WAAP release. `console.py --withdraw` goes back to the console the WAAP release shipped.

## WAAP releases

A WAAP release always ships its own console, built from the same commit as the bots. When it switches,
it clears the console selection, and the console it ships includes every console change on `main`, so
nothing is lost. If the WAAP release rolls back, the console release that ran before it comes back with
the previous release.

A console release made for one WAAP release never runs on another: the host checks the release it was
built for. After a WAAP release, release console changes again from `main` if needed.

A WAAP release that predates console releases has no `console-component.json`. The host refuses console
releases on it.
