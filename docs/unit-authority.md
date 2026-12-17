# Unit authority cutover

Use a private working directory and restrict the inventory and receipt to
the installation operator. They contain internal assignment identifiers.
Run commands from the matching WAAP checkout or release image. Use the
target's configured database connection.

## Preview

```sh
umask 077
node_modules/.bin/tsx scripts/unit-authority.ts --preview > unit-inventory.json
```

Preview uses a read-only transaction. It works before the additive schema
is installed. Review the crews, active links, account routes, private
assignments, overrides, operational ledgers, shared collection owners and
legacy profile IDs. Check the physical plugin database homes and admission
receipts separately. Check voice provenance and pending work against the
[release checklist](domain-audit.md#release-order-and-recovery).

Pass the same reviewed options to preview and activation.

| Option | Meaning |
| --- | --- |
| `--unassigned=UNIT` | Leave a community with no active links unassigned. Disable remaining operational routes while retaining their ledgers. |
| `--root=UNIT=PROFILE` | Use a currently linked subgroup profile where no identifiable root exists. Apply it throughout the community. |
| `--crew=UNIT=CREW` | With a reviewed root, choose the crew that contains every existing serving bot. Check the additional members and coverage first. |
| `--defer=UNIT` | Preserve legacy behaviour for a pending community and revisit it later. |

Alternatively supply `--review=/private/path/review.json` with the reviewed
`unassigned` and `defer` arrays, `roots` and `crews` maps keyed by unit ID,
and optional `chatCounts` map of expected sizes. Review files accept no
activation flag. The CLI rejects changed chat counts before writing.

Missing senders, conflicting crew rules, multiple account defaults and
unresolved active assignments require reconciliation. A community without
a root requires review even if no bot serves it. A reviewed source must
remain present. Review any change in the inventory before proceeding.

## Activation and verification

1. Rehearse on a restored database with the matching plugin stores and
   runtime. Test the rollback procedure and preserve the signed release
   reference. Fence writes, drain work and pause learning for the switch.
2. Take and verify the coordinated backup of configuration, PostgreSQL and
   the affected stores. Record its durable receipt. Use the signed core
   release procedure for the schema, runtime, jobs, SDK and console together.
   Apply migrations `20261217133000_unit_authority` and
   `20261217135013_crew_identity`. Do not run activation from each replica.
3. Rerun preview. With the verified receipt reference in
   `WAAP_VERIFIED_BACKUP_RECEIPT`, run
   `node_modules/.bin/tsx scripts/unit-authority.ts --apply` with the reviewed
   options. The CLI records the operator's backup reference. Verification
   of the archive and its checksum is external to this CLI.
4. Compare the next preview to the original. Check one default per unit,
   exclusive ownership, specialist roles, public contact set to Ignore,
   ordinary-note consent and independent copied configuration. Confirm each
   current chat resolves to its owner. Check separate coverage for each bot.
   Departed and ignored groups stay excluded. Keep source profiles available
   for explicit import. Validate work IDs, plugin collection counts and
   receipt IDs. Shared SQLite files remain at their reviewed homes.
5. On each runtime, verify crew membership and storage paths before serving
   work. A topology change that changes SQLite homes needs a runtime reload
   and a checked store transfer if its data must move. An ambiguous unscoped
   shared-database call fails closed. Check delivery, voice, access and
   duplicate suppression through the observation period.
6. Publish task metadata with an SDK-compatible WAAPS publisher before
   installing the new plugin packages. Verify old placement metadata and
   task-based links on supported chat types. Follow account pacing and the
   restart interval for every live check.

## Recovery

Activation runs in one serializable transaction under the crew lock.
An error rolls back all its changes. A successful activation stores its
pre-change relationships and backup reference under a new
`unit-authority.recovery.*` BotSetting key. A repeat run skips completed
units. Preserve these records and the original profile rows.

After a committed cutover, pause writers and retain a new snapshot of
pending work, evidence and post-cutover changes. Restore the verified
pre-change backup to an isolated environment, verify the recorded
relationships and reconcile new writes before switching readers. Keep
the expanded schema and use the signed recovery release only when its
readers can serve the reconciled data. A recovery record alone does not
restore a physical plugin store. Never overwrite post-cutover messages,
voice evidence or job receipts with an older snapshot.

For the automated database exercise use an empty disposable PostgreSQL
database named `waap_unit_fixture_*` with the current schema. Set
`WAAP_UNIT_FIXTURE_URL` to its URL and run
`node_modules/.bin/vitest run tests/unitAuthority.test.ts`. This fixture
creates its own accounts, memberships, profiles and synthetic work.

For offline browser checks set `PUPPETEER_EXECUTABLE_PATH` to Chromium and
run `node tests/browser/unitAuthority.cjs`. Its intercepted requests exercise
the roster views, profile links, chat autosave, attribution and keyboard
focus at desktop and mobile widths in both themes.
