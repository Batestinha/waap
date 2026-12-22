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

## Domain integrity upgrade

The migration `20261222021000_domain_integrity` requires a coordinated
writer cutover. Older binaries that write `runtime.crews.v1` cannot run
against the upgraded database. Review these checks on a restored copy.

- Compare the legacy roster and sender bindings with `CrewMembership`.
  Resolve missing senders and disagreements before applying the migration.
  Afterwards `CrewIdentity` and `CrewMembership` store the roster by bot.
  `CrewRoster` derives the binding IDs for transport and historical statistics.
- Check every personal unit against its `WaIdentity` and every plugin data
  record against its unit, bot where applicable, and plugin namespace.
  Preserve namespaces when uninstalling a version with retained data.
- Inspect active assignments missing a profile, chat, crew or binding.
  The migration deactivates these routes and retains their work history.
  Unfinished work on any such route aborts the upgrade. Reconcile it and
  review whether the chat needs a new assignment.
- Check each specialist against the responsible party and active profiles.
  For assigned units PostgreSQL refreshes compatibility links at commit.
  A transaction needing those links earlier can call `waap_project_unit`.
  Legacy readers remain necessary for deferred units. Keep the existing
  chat and work identifiers for voice evidence and delivery history.
- Verify both bot and message retention before allowing session cleanup.
  A binding with a bot or stored messages blocks deletion. The final
  validation of the message foreign key runs after the main commit.
  If interrupted there, inspect the installed schema and validate that
  constraint before reconciling migration status.

Exercise the backfill with `psql -X -f tests/fixtures/domainIntegrity.sql`
on a disposable `waap_unit_fixture_*` database at the preceding migration.
The fixture applies the upgrade itself. Use a separate database for the
current-schema tests below.

## Activation and verification

1. Rehearse on a restored database with the matching plugin stores and
   runtime. Test the rollback procedure and preserve the signed release
   reference. Fence writes, drain work and pause learning for the switch.
2. Take and verify the coordinated backup of configuration, PostgreSQL and
   the affected stores. Record its durable receipt. Use the signed core
   release procedure for the schema, runtime, jobs, SDK and console together.
   Apply the schema through `20261222021000_domain_integrity` once.
   Do not run activation from each replica.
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

## Independent units

From **Bots → Management Units**, choose **Create management unit**. Give the
unit a name and assign a crew or one bot. A **Service** represents a public
or private offering. A **Shared** unit represents a team, organisation or
project. Both can work without a WhatsApp group and start as private drafts.
Each has independent profiles, plugin configuration, data and access rules.
A **Personal** unit belongs to one identity. Create separate named units
for different purposes, even for the same person. **Bot** owns a bot's
background defaults and optional self-chat.

### A reply to anyone who writes first

1. Create a Service. In **Access**, set a unique contact name, choose
   **Anyone who writes first**, enter a default reply and apply access.
2. Optionally enable a private plugin in **Profiles**. A configured reply
   covers messages the enabled plugins leave unanswered. The direct AI
   assistant uses the text-only handler without group or administration tools.
3. In **Access**, set the lifecycle to **Active**. No introductory message
   is sent. A first-time sender with a single eligible service can just type.
   Existing private contexts take priority. Senders can use `/services`
   and `/service NAME` to choose another context. A choice lasts 30
   minutes of inactivity. An explicit private opt-out always wins.

### Admission and relationships

- Select people by identity ID. Invited and approved people can enter
  private units. A block overrides every admission rule. Removing an
  entry restores general admission. Only mark someone verified after
  independently checking their customer status.
- Self-registration requires `/register NAME`. Approval requires
  `/request NAME` and an operator decision. A registration only grants
  access while the policy allows self-registration. Verified-only units
  require an explicit verified grant.
- Public enquiry mode sends the configured text to visitors. They cannot
  invoke plugins. Explicitly authorised members retain normal access.
- Include another unit's direct members as an audience. Membership from
  a group uses the receiving bot's active membership evidence. Public
  visitors and indirect audiences are excluded. The link carries no
  administrative permissions, data or plugin settings.
- A linked group can address additional services with
  `/unit NAME /command`. The chat keeps one owner for normal messages,
  moderation and archiving. The bot must serve both units. Group replies
  are visible to everyone in the chat. A private continuation rechecks
  eligibility and the original channel.
- An active Service or Shared unit can run a task via
  `botTask BOT_ID PLUGIN_ID background UNIT_ID`. Omitting the last
  argument preserves bot-wide task routing. A crew member uses its
  specialist profile when assigned.
- Optional start and end times use the operator's local time and are
  stored in UTC. The end is exclusive. Suspending or archiving a unit
  prevents new conversations and preserves the records. Restore a unit
  by changing its lifecycle. Use the bot runtime controls to stop a whole bot.

### Upgrade

Migration `20261222111500_independent_units` renames the ACCOUNT unit kind
to BOT in place. It keeps existing IDs and profiles. Existing assignments
remain active. Only contacts already accepting strangers become OPEN.
The former personal IDs remain valid. New personal units use independent
IDs and an explicit owner. Deploy the console, workers and bots together
with writers stopped. Use the matched predecessor database and images
for rollback, reconciling new writes before any recovery.
