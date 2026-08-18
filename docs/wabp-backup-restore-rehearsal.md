# WABP coordinated backup and restore rehearsal

`npm run rehearsal:backup-restore` is the current executable restore gate. It
uses a unique `wabp-restore-rehearsal-*` Compose project, publishes no host
ports, never loads the repository `.env`, and never mounts production state.
It creates fixture state, quiesces its application writers, creates one normal
WABP backup, verifies the archive, destroys the source volumes, restores into
new empty volumes, verifies the restored behavior, and removes only resources
carrying the exact rehearsal project label.

On enforcing SELinux hosts, the sequential script and artifact bind mounts use
private `Z` relabeling; no production state path is mounted. After Compose
cleanup, the gate validates both Compose and rehearsal ownership labels before
removing any declared named volume left unattached by a failed one-off
container.

Root-only fixture and verification containers hand only their exact host-bound
evidence files back to the validated numeric owner of the mode-0700 artifact
directory. The handoff keeps each file mode 0600 and validates the artifact
root, regular-file type, link count, inode, owner, and mode around an
`O_NOFOLLOW` file-descriptor operation; it never recursively changes ownership
or makes fixture material world-readable.

## Authority inventory

| Authority | Owner and archive member | Restore proof |
| --- | --- | --- |
| WABP PostgreSQL | Prisma `public` schema and the actual installed non-system extension set in `platform.pgdump` | Exact extension set, successful migration ledger, canonical Topomare subject binding, account/session/runtime binding, and canonical message receipt |
| whatsmeow SQL | Separate `whatsmeow` schema in `whatsmeow.pgdump` | Device cryptographic bytes, schema version, session bytes, and WABP durable idempotency receipt |
| Redis | RDB snapshot in `databases/redis/dump.rdb` | Exact string, hash, sorted-set, cooldown, and key count |
| Gallery plugin state | Account-scoped `official.piwigo-gallery/gallery.sqlite` made with `VACUUM INTO` | SQLite integrity/foreign-key checks, exact migrations through operator schema 011, canonical subject binding, and immutable v4 upload key |
| Runtime files | `wwebjs_auth`, `baileys_auth`, media, and plugin-installation trees under `paths/app/data` | Size, mode, and SHA-256 of representative auth, media, and plugin files |
| Console auth state | Operator-console WhatsApp Web profile under `paths/app/data` | Restored profile-file mode and SHA-256 |
| Private-console identity | Tailscale state under `paths/app/data` | Restored state-file mode and SHA-256 |

`app-logs`, `app-tmp`, and the backup-output volume are not authorities and are
not restored. Piwigo's mounted service-OAuth and calendar-publication secret
files are owned outside WABP and are intentionally not copied into this
archive. A production restore must recover those exact files from the Piwigo
secret/config backup before starting WABP. Managed PostgreSQL or Redis must use
their provider-native snapshot when WABP cannot export the corresponding
authority.

## Run the disposable gate

Run from a clean checkout so the built image and report map to one commit:

```bash
npm run rehearsal:backup-restore
```

The command builds the repository image and uses the same exact digest-pinned
PostgreSQL and Redis images as the production Compose model. Its sanitized
report records the Git commit, rendered Compose configuration SHA-256, exact
local image IDs and available repository digests, backup/manifest SHA-256
values, the source/backup/restored PostgreSQL extension contract, behavioral
checks, and verified cleanup. By default reports remain
under `tmp/wabp-backup-restore-rehearsal-reports/`; the backup and fixture auth
material are deleted. Set
`WABP_REHEARSAL_RETAIN_FAILURE_ARTIFACTS=1` only for local diagnosis; retained
artifacts are secret-equivalent and mode-restricted.

The gate does not contact WhatsApp, Piwigo, central identity, DNS, or a
production gateway. Fake auth bytes prove archive/restore integrity without
asserting that a live upstream session is still valid. Live login, callback
routing, and external-secret checks remain deployment checks.

## Production capture epoch

One backup is coordinated only when every writer sharing the selected
`WABP_SHARED_VOLUME_PREFIX`, database, Redis, or Gallery store is stopped. That
includes all account-runtime projects, the worker, operator console, backup
scheduler, migration/cutover jobs, whatsmeow daemon, operator-console browser,
and Tailscale sidecar. Verify that no application writer remains before running
`npm run backup`; PostgreSQL and Redis may remain online to serve their logical
snapshot protocols.

Retain the archive and sidecar together with the rendered deployment config,
Git commit, exact application/PostgreSQL/Redis image digests, Piwigo external
secret/config backup reference, and the coordinated identity-cutover receipts.
On rollback, stop every writer again and restore the application image, WABP
PostgreSQL, whatsmeow schema, Redis, every plugin SQLite file, runtime/auth
trees, Tailscale state, and external Piwigo configuration from the same capture
epoch. Restore only into empty targets, run `prisma migrate deploy`, then verify
identity and idempotency before reopening ingress. Never mix members from two
capture epochs or start an older image against a newer schema.
