# Domain verification

Follow the [unit cutover and recovery procedure](unit-authority.md).
Only a unit grants serving authority. Review unassigned chats in
Management Units. Rebuild the runtime and console from the same revision.

## Release order and recovery

Check bot identity, roster, profile ownership and pinned plugin versions.
Compare unit coverage, scheduled work and assistant evidence before and
after activation. Test specialist selection, shared claims, revoked
membership, personal exclusions, sender replacement and self-chat opt-in.
Archive history must stay bounded by unit membership intervals. Preserve
all evidence of historical owners and all plugin database homes.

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
