# Upgrading plugins before Core API 0.3.106

**Stage every replacement before taking the transition host offline.**
Disabling an old package leaves it installed. The removal release checks every
installation, including disabled plugins, before changing the database. It stops
on missing, inconsistent or old build metadata and on unresolved installations.
It never imports an old package to discover its version.

## Release sequence

1. Take a restorable backup of PostgreSQL, plugin databases, installation
   directories and account state. Rehearse on an isolated restore. Retain the
   transition image and previous archives for recovery.
2. Install the transition host at `16ef6e9ff9313fd61e3b54f694f50147826aeac5`
   (SDK 0.3.116 and Core API 0.3.105). Complete its database migrations. Use
   the matching platform pin and the registry with the warning policy.
3. Stage immutable WAAPS releases. Verify each archive against
   the SHA-256 from its release workflow. The table below lists the intended
   minimum versions, not a record of publication.
4. For plugins that ship `migrations/unit-ownership.cjs`, quiesce writers and
   preview each affected SQLite database from the verified, unpacked plugin
   directory. Use the reviewed chat memberships and account records for the
   mapping. A profile can serve multiple units. Keep independent settings
   under the Bot Profile and data under the unit.

       node migrations/unit-ownership.cjs --preview /absolute/plugin.db bindings.json
       node migrations/unit-ownership.cjs --apply /absolute/plugin.db bindings.json

   The bindings file contains the exact database path and account identifier.
   Replace these sample values with reviewed evidence.

       {
         "pluginId": "official.event-manager",
         "database": "/absolute/plugin.db",
         "accountId": "example-account",
         "bindings": [{"legacyId": "old-owner", "unitId": "community-7"}]
       }

   Stop on unknown, ambiguous or colliding owners. Resolve them before applying.
   Repeat the preview after applying and verify that no tables remain pending.
   Do not copy one profile's data into several units.

   Admin Assistant, Event Manager and Integration Manager also store
   continuations in PostgreSQL. With writers still stopped, run each installed
   plugin's `migrations/continuations.sql` from its new verified archive
   **on the transition schema**. Drain pending membership exports first.
   Follow the plugin README to supply the reviewed bindings as a JSON array
   in `owners.json`. Use the connection for the corresponding installation.

       psql -X -v bindings="$(cat owners.json)" -f migrations/continuations.sql
       psql -X -v bindings="$(cat owners.json)" -v apply=true -f migrations/continuations.sql

   The first command previews and rolls back. Investigate any unexpected
   count or error before applying. Repeat the preview and require zero
   pending records before continuing.
5. Keep all writers stopped. Use the candidate package verifier for archives requiring 0.3.106 and the predecessor database client for installation metadata. Never start the transition host with these archives. Install dependency
   providers before consumers. Check settings, data, scheduled jobs and
   continuations using a unit and a Bot Profile with different identifiers.
6. Run `npm run plugins:preflight` from the built removal image with the actual
   database and installed package paths mounted. An error names the package
   and the required upgrade. Return to the transition host and resolve every
   error first. The removal host requires SDK 0.3.117 or newer, a compatible
   Core API range and consistent package, provenance and bundled SDK versions.
7. Only then activate the strict registry, removal host and corresponding
   platform pin. The normal migration command repeats the inventory check.
   It verifies the predecessor migration checksums, runs the transactional
   column upgrade and marks the new baseline applied. New installations start
   at that baseline. Never reset an existing database or manually mark a
   divergent history as current.

If verification fails after migration, keep writers stopped and restore the
matching database, packages and images together. An image rollback alone
cannot undo the changes to column names or plugin data.

## Planned minimum package versions

| Plugin | Version |
| --- | --- |
| official.address-book-sync | 0.4.0 |
| official.admin-assistant | 1.24.0 |
| official.archive-courier | 0.19.0 |
| official.bot-news | 0.13.0 |
| official.calendar | 1.3.0 |
| official.chat-archive | 1.5.0 |
| official.community-governor | 0.15.0 |
| official.event-manager | 1.1.0 |
| official.geocoder | 0.5.0 |
| official.integration-manager | 1.13.0 |
| official.nl-assistant | 1.1.0 |
| official.onboarding | 0.25.0 |
| official.piwigo-gallery | 1.3.0 |
| official.poll-assistant | 0.14.0 |
| official.rockdb | 0.4.0 |
| official.sticker-thief | 0.15.0 |
| official.sticky-member-tags | 0.3.0 |
| official.unit-events | 0.7.0 |
| official.weather | 0.12.0 |

## Offline storage and restart order

Resolve the persistent storage paths from the deployment volume bindings.
A Docker local volume with a bind device can lose its mount at the Docker
mountpoint when the last container stops. Verify that both views identify
the same files while the service is running. Use the persistent device path
for the offline snapshot, installer and verification. Refuse an incomplete
inventory, including an unexpected empty directory.

For an offline cutover keep automatic recovery stopped until the account
containers have been recreated. Starting recovery against deliberately
stopped accounts can queue a second reconnect after the lifecycle lock
is released. Restore the broker and console after the accounts and verify
provider readiness, the crew relay and the runtime revision.

Before stopping writers, run the storage check in a candidate container with
the release database credentials and read-only mounts, on the same Docker
network the offline installer will use. A database alias can exist on only
one of the networks shared by the console and PostgreSQL. Rehearse on a copy
reachable through that alias. Repeat the check on the restored database before
adopting the packages.

    node scripts/check-unit-storage.cjs EXPECTED_DATABASE /app/data/plugin-databases
