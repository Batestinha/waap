# Domain migration register

For the current roster, deletion safeguards and database-enforced ownership,
follow the [domain integrity upgrade](unit-authority.md#domain-integrity-upgrade).
The register below describes the earlier migration stages.

Baseline WAAP 66f8155a and WAAPS 9f2093e. This is a staged migration. Each
owner must verify its exit condition before retiring the previous path.

| Phase and owner | Existing dependency | Exit condition |
| --- | --- | --- |
| 2 · account runtime | RuntimeBinding, crew registry, private assignments, operational routes and jobs use sender bindings. | Reassign a stopped sender without losing duties or moving credentials. Verify replacement membership and inactive source. |
| 2 · storage | BotProfile and Unit have cascading account relations. Plugin SQLite files may live under an account or a crew. | Reconcile owners, back up data and check migration versions before moving any files. Preserve crew stores. |
| 3 · SDK and WAAPS | SDK and package parsers require managed_group. Help planes, command reach and group capabilities assume membership. | Validate old packages unchanged and exercise an independent plugin on each declared surface. |
| 3 · runtime | Startup waits for identity verification. Private-only contexts use direct:person IDs. Self echoes carry fromMe. | Exercise group-independent jobs, closed and public PMs, self-chat origin verification, and prompt continuation before profile selection. |
| 3 · interaction router | FlowSession already stores origin, conversation, participant, owner and unit. | Preserve those links and recheck access on continuation. Test two prompts and revoked membership. |
| 4 · AI Assistant | Managed targets exclude direct contexts. Named voices can span multiple senders and profiles. | Reconcile provenance, isolate bot/unit learning, check reset, consent and stale jobs. Leave ambiguous history available for review. |
| 4 · console | Account and group selectors drive many settings. | Configure a bot without group selection. Distinguish shared profile edits from per-bot presentation. |
| 5 · plugin maintainers | Existing immutable releases use legacy SDKs. | Test non-group examples, then mixed and group plugins against pinned packages. Retire adapters only after upgrade coverage. |

## Unit authority rollout

The [cutover guide](unit-authority.md) covers the reviewed upgrade from
chat links to unit ownership. Keep legacy readers for unresolved units.
The roster procedure below records the earlier release and its prerequisites.

## Roster upgrade

Apply the roster and placement migrations with matching console, runtime,
worker, primary-device and whatsmeow versions. Before upgrading, reconcile
bots lacking a sender and any duplicate or unassigned crew membership.
The migration refuses ambiguous ownership. Existing direct choices and
legacy snapshot copies remain individual. No existing self-chat or public
access is opened. Recreate desired crew rules from the assignment previews.

The placement migration deletes the retired account tier, removes resulting
empty overrides and increases the affected policy revision. It keeps app
preferences, app sharing and identity settings. It never moves a number.
Restore the old policy from a verified backup before reverting to a release
that depends on its former placement guarantees.

## Rollout

Rehearse on a schema-only database with synthetic records. Record counts and
unresolved owners before and after each backfill. Do not silently attach an
ambiguous record or open PM access. Verify compatible console, bot and worker
images together. Drain affected work before cutover. Retain the old rows and
backups through reconciliation. Stop on duplicate processing, missing owners,
unexpected access or voice contamination. Revert readers to the last compatible
release before removing any new structures.

## Verification and remaining cutover work

The migration creates one bot per runtime binding except archive-only
sessions. It creates no self or public PM routes. A voice with a unique
sender and unit can keep its existing row. The console reports the count
of unassigned historical voices. Review those records before enabling
learning. Old assignment rows remain for rollback. Sender-specific consent,
source references and pending jobs must be reviewed separately.

When an existing voice has exactly one serving unit and the previous consent
key still matches, the migration can separate evidence attributed to departed
groups. Each departed unit gets its own paused record with its original source
references. Rebuild summaries from the evidence that remains in each unit.
Any uncertain mapping, conflicting ownership or cross-unit classifier result
prevents that split. No new learning or external processing is enabled.

Use the [upgrade fixture](../tests/fixtures/bot-domain/rehearse.mjs)
with Node and psql from a full clone of the repository on an empty disposable database at the
previous migration. Use a fresh database named `wabp_domain_fixture_*`. It commits the migration. It checks an active sender, an archive-only sender, a
single-unit profile and a shared profile. Run the current migrations on a
separate test database for the runtime tests. The PostgreSQL suites use
`WABP_DOMAIN_TEST_DATABASE_URL`, `WABP_PERSONALITY_TEST_DATABASE_URL`,
`WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL` and
`WABP_AI_ROUTING_TEST_DATABASE_URL`. Give the routing preview its own
empty database because it asserts installation-wide counts.

The compatibility boundary still includes sender-bound runtime processes,
legacy crew references and operational work queues, account-owned language
packs and plugin-specific databases. Retain the existing checked transfers
for those stores. No plugin archive is republished by this change. A release
still requires the signed deployment workflow, fixture upgrades for affected
plugins, verification of eligible memberships and delivery, and the normal
live account pacing and restart checks.

## Release order and recovery

1. Deploy `20261215183000_bot_readers` with its matching client as a separate
   signed release. Keep all existing writers in place. Save the verified
   image and deployment receipt as the recovery point. A reader from before
   this release fails on a null profile account and on a PERSONAL unit.
2. On disposable PostgreSQL, upgrade a restored pre-change fixture with both
   migrations. Run `tests/botReaders.postgres.test.ts` from the reader release
   against both the reader schema and the upgraded schema, using its own
   generated Prisma client. The test inserts both new values in a transaction
   and rolls them back. Verify the upgraded application can still read its own
   writes after switching back. This test covers row decoding only.
3. Before deploying writers, rehearse a coordinated backup and restore with the
   actual installed plugin versions and their stores. Record counts by unit
   and bot, access decisions, voice consent, pending work and source provenance.
   Pause learning and drain affected work for the switch. Confirm each linked
   ACTIVE_ROUTED sender has exactly one bot and one bot-wide unit. Require a
   review of every unresolved active voice. Public PM and self routes must
   remain empty until deliberately enabled.
4. Verify the controller can obey the restart interval during both activation
   and automatic recovery. Reserve paced checks for all affected accounts.
   Exercise the signed image with a fixture first. Verify private opt-out,
   echo suppression, self prompts, group-independent jobs, community access,
   delivery deduplication and consent before moving to live traffic.
5. On a failure, fence new writes, pause learning and prevent the legacy
   assistant from serving a shared voice. Stop new plugin invocations and
   preserve pending work. Recover to the signed reader release within the
   restart rules. Keep the expanded database and files intact. Reconcile
   writes, prompts and sender ownership before resuming. Never restore an
   older database over new messages or evidence. If the reader release
   cannot safely serve the current assignments, keep the affected paths
   paused for a forward fix.
6. Retain recovery material and compare delivery counts, queue lag, runtime
   leases, assistant access, audit records and plugin errors to the baseline
   through 24 hours of normal traffic. Investigate every unexpected duplicate,
   lost assignment or cross-unit read before declaring qualification.
