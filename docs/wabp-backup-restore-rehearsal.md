# WAAP coordinated backup and restore rehearsal

## Ordinary backups

`docker compose --profile backup run --rm backup` runs `npm run backup`
(`scripts/backup.mjs`). It writes one verified archive into the `backups`
volume, covering:

- PostgreSQL (`platform.pgdump` and `whatsmeow.pgdump`) and Redis;
- the plugin SQLite databases, captured with `VACUUM INTO`;
- the auth, media, plugin-installation and runtime-configuration trees.

It keeps the newest 14 archives (`BACKUP_RETENTION_COUNT`).

- The archive doesn't include the `instance-data` volume, which holds the key
  that encrypts stored credentials. Back that volume up separately, alongside
  the archives (see the [README](../README.md#backups)).
- A backup is coordinated only when every writer is stopped; see
  [Production capture epoch](#production-capture-epoch).

## Restore rehearsal

`npm run rehearsal:backup-restore` is the current executable restore gate. It
uses a unique `wabp-restore-rehearsal-*` Compose project, publishes no host
ports, never loads the repository `.env`, and never mounts production state.
It creates fixture state, quiesces its application writers, creates one normal
WAAP backup, verifies the archive, destroys the source volumes, restores into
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
| WAAP PostgreSQL | Prisma `public` schema and the actual installed non-system extension set in `platform.pgdump` | Exact extension set, successful migration ledger, canonical Topomare subject binding, account/session/runtime binding, and canonical message receipt |
| whatsmeow SQL | Separate `whatsmeow` schema in `whatsmeow.pgdump` | Device cryptographic bytes, schema version, session bytes, and WAAP durable idempotency receipt |
| Redis | RDB snapshot in `databases/redis/dump.rdb` | Exact string, hash, sorted-set, cooldown, and key count |
| Gallery plugin state | Account-scoped `official.piwigo-gallery/gallery.sqlite` made with `VACUUM INTO` | SQLite integrity/foreign-key checks, exact migrations through operator schema 011, canonical subject binding, and immutable v4 upload key |
| Runtime files | `wwebjs_auth`, authoritative media, and plugin-installation trees under `paths/app/data` | Size, mode, and SHA-256 of representative auth, media, and plugin files |
| Console auth state | Operator-console WhatsApp Web profile under `paths/app/data` | Restored profile-file mode and SHA-256 |
| Runtime configuration | Broker-resolved account descriptors under `paths/runtime-bindings` | Restored descriptor mode and SHA-256 |

Historical backup archives, `app-logs`, `app-output`, `app-tmp`, raw plugin
database files, retired Tailscale state, and the backup-output volume are not
filesystem authorities and are rejected from the official include set. Plugin
SQLite databases are captured separately with `VACUUM INTO`, not copied while
live. Piwigo's mounted service-OAuth and calendar-publication secret
files are owned outside WAAP and are intentionally not copied into this
archive. A production restore must recover those exact files from the Piwigo
secret/config backup before starting WAAP. Managed PostgreSQL or Redis must use
their provider-native snapshot when WAAP cannot export the corresponding
authority.

## Run the disposable gate

Run from a clean checkout so the built image and report map to one commit:

```bash
npm run test:fixtures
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

Fixture mode also checks the rebuilt image's real PostgreSQL 16 and Redis 7
clients before its normal backup. Private 0700/0600 PostgreSQL service files
must preserve the password query override, literal `+`, application name and
server options, then disappear after both successful and refused connections.
An incorrect PostgreSQL password must specifically fail authentication, so a
trust-authenticated server cannot masquerade as credential compatibility.
The plaintext fixture must reject `sslmode=require` specifically because its
server does not support TLS; this is **not** a positive TLS handshake or a
production TLS compatibility proof. A previously absent, fixed synthetic Redis
ACL user is created with its password on stdin; native authentication and a
wrong-password refusal are checked, and the official backup uses that same
child-only authentication route. `finally` removes only that user and verifies
its absence. The sanitized final report retains `nativeCredentials` evidence.
The offline production-archive branch does not run these synthetic mutations.

## Offline production-archive input

The same runner can consume an **already captured** archive. This mode never
captures production, stops source writers, seeds fixture rows, starts account
runtimes, or applies migrations. It restores the supplied archive into new
empty disposable resources and verifies the captured schema and inventories
before any compatibility/migration gate. A fixture-mode PASS is not a
production-archive PASS.

On an isolated Linux Docker host, from a clean checkout:

```bash
bash ops/wabp-backup-restore-rehearsal/run.sh \
  --production-archive /private/offline-input/backup-CAPTURE.tar.gz \
  --expectations /private/offline-input/expectations.json \
  --expectations-sha256 INDEPENDENTLY_AUTHENTICATED_64_CHARACTER_SHA256
```

These are placeholders, not production paths or credentials. Both input files
must be ordinary, single-link, operator-owned private files (0600 or 0400).
The detached expectations digest must come from the authenticated capture
handoff, **not** be freshly calculated from an untrusted downloaded expectation
file. The archive is limited to 64 GiB compressed/128 GiB extracted, with at
most 250,000 manifested members. Expectations are limited to 16 MiB. Python 3
and the existing Linux runner prerequisites are required.

The runner verifies the independent expectations pin, archive SHA-256, manifest
SHA-256, capture/source identity, every archive entry and its bytes/mode before
creating any Docker resources. A two-pass extractor rejects traversal,
hardlinks, devices, FIFOs, duplicate paths, members beneath symlink ancestors,
and cross-authority/escaping symlinks. Only private disposable **copies** enter
bind mounts; original inputs and their containing directory are never mounted
or relabeled. The Docker endpoint is fixed to the local
`unix:///var/run/docker.sock`, never an inherited remote context. Containers
have only an internal network, no host ports, no Docker socket, no live env
file and no production mounts. Do not run this gate on a production host.

### Expectations v1

`ops/wabp-backup-restore-rehearsal/scripts/production-archive-contract.mjs` is the executable strict schema.
Unexpected fields are rejected. The JSON object contains exactly:

| Field | Required contents |
| --- | --- |
| `schemaVersion` | `topomare.wabp.production-archive-rehearsal.v1` |
| `archive` | `sha256`, `manifestSha256`, `backupId`, source `composeProjectName`, source `sharedVolumePrefix` |
| `provenance` | actual captured `sourceCommit` (40 hex), candidate `restoreReleaseSetSha256` (64 hex), `captureId`, `cutoverId`, `captureReceiptSha256`, `capturedAt` (UTC ISO timestamp) |
| `postgres` | `algorithm: "pg16-jsonb-copy-text-v1"`, complete non-`plpgsql` `extensions`, complete `tables` |
| `redis` | `algorithm: "redis7-logical-sha256-absolute-expiry-v1"`, `capturedAtMs`, complete `keys` |

`cutoverId` is 8–80 lowercase ASCII letters/digits/hyphens, beginning with a
letter or digit. It is propagated to **every** disposable container, network,
volume and built image as `de.topomare.rehearsal.cutover`. Existing exact
Compose-project and rehearsal ownership labels remain mandatory. Cleanup
refuses its entire destructive phase if any project object lacks the expected
ownership labels. The cutover label supports independent aggregate cleanup
checks; it does not authorize deleting another project.

`sourceCommit` describes the actual captured source, which may predate any
coordinated six-application release. `restoreReleaseSetSha256` binds the
**candidate restoration release**, not a fictitious historical source release.
The detached expectations pin authenticates this supplied binding; signature
verification and candidate image admission remain the separate release gate.

Each PostgreSQL table record contains exactly `schema` (`public` or
`whatsmeow`), `name`, `rowCount`, `copyBytes`, and `sha256`. Inventory every
ordinary/partition/materialized table in both schemas, including migration,
identity, auth/session, callback, idempotency and queue receipts. Up to 20,000
tables are accepted. The independently supplied capture inventory must use
`postgresCopyQuery()` from the contract module: PostgreSQL 16 `to_jsonb(row)`
text, binary-C ordering, `ONLY` per physical relation, then text-format UTF-8
COPY. Set `TimeZone=UTC`, `DateStyle=ISO,YMD`, `IntervalStyle=postgres`,
`extra_float_digits=3`, and `bytea_output=hex`. Hash the exact COPY stream,
including its escaped text and final row newlines; count bytes and rows.
Duplicate rows are retained. The restore verifier streams its comparison with
an expected-byte limit and never emits row values. See the
[PostgreSQL COPY text format](https://www.postgresql.org/docs/16/sql-copy.html).

V1 requires two independently scoped dumps, `platform.pgdump` for `public`
and `whatsmeow.pgdump` for `whatsmeow`, plus an included Redis RDB. Archives
with unscoped/all-database dumps, another user schema, foreign tables or
PostgreSQL large-object authorities fail closed. SQL relation inventories
verify table contents; this is not a standalone sequence/role/ACL comparison.
The normal `pg_restore` primitives still restore the archive's schema and
sequence state. A schema inventory extension is required if those unsupported
authorities are used.

Each Redis key record contains exactly `database` (0–15), `keySha256` (raw key
bytes), `type`, `valueSha256`, and `expiresAtMs` (`null` for persistent keys,
otherwise an absolute Unix-millisecond deadline). `capturedAtMs` must equal
the independently supplied `capturedAt`; manifest creation may occur later
within the same quiesced capture. Inventory all 16 databases, up to 100,000
keys. No names or values appear in the generated report. Use the shared
`observeRedisKey()` read-only observation and digest helpers as the algorithm
reference; this runner deliberately provides **no live capture command**.

Logical string/list/set/hash/sorted-set digests use raw-byte length framing;
set members and hash fields are sorted, while list and sorted-set order are
preserved. They do not depend on Redis DUMP's internal serialization order.
Values are bounded to 16 MiB and 100,000 logical entries. Streams, including
BullMQ event streams, compare complete `XRANGE` entries and `XINFO STREAM FULL`
logical IDs/counters, groups/read cursors/lag, consumer identities, and complete
group/consumer pending-entry ownership, absolute delivery times and delivery
counts. Counter checks reject truncated inventories. Only physical radix-tree
layout and consumer seen/active/idle telemetry are excluded. Module types and
unrecognized stream metadata fail closed. See
[Redis stream state](https://redis.io/docs/latest/commands/xinfo-stream/).

The RDB's original expiry semantics are retained. A missing captured key passes
only when its original deadline has elapsed according to the restored Redis
server clock; the report counts these as `expiredSinceCaptureCount` and records
both clocks. Nonexpired missing keys, altered values/types, changed deadlines
and extra keys fail. No command extends deadlines to make the test pass. See
[Redis absolute expiry](https://redis.io/docs/latest/commands/pexpiretime/).

Every manifested SQLite database receives read-only integrity and foreign-key
checks, with exact restored file hashes; an explicitly empty SQLite inventory
is allowed. Every entry of all six filesystem authorities and the SQLite tree
is checked, not representative fixture files. POSIX modes and symlink targets
must match exactly. Ownership is normalized only in the new named volumes to
the fixed application identity `62003:62003`; a tar UID is not an authority.

Production reports identify `mode: "production-archive"`, bind the detached
expectations/archive/manifest digests and supplied provenance, and record
`sourceCaptureObserved: false`, `sourceWritersQuiesced: null`, and
`sourceStateDestroyed: false`. They prove this offline restore and verified
cleanup, not that this runner witnessed source quiescence, authenticated a live
upstream session, or restored Piwigo-owned external secrets. Independent
capture receipts and the broader cutover gate remain required.

### Regression checks

```bash
node --test ops/wabp-backup-restore-rehearsal/scripts/production-archive.test.mjs
npx vitest run tests/wabpBackupRestoreRehearsal.test.ts
```

Linux tests exercise actual private staging, complete manifest verification
and hostile tar rejection without Docker. The opt-in
`redis-native-roundtrip.test.mjs` additionally uses `WABP_TEST_REDIS_SERVER`
pointing to an independently verified Redis binary, with a private Unix
socket, port 0, 64 MiB Redis memory cap and process limits. It performs a real
RDB round-trip with streams/PEL, natural expiry, mutation and truncation
rejection, then removes only its generated `/var/tmp/wabp-redis-test-*` tree.
Neither source tests nor a same-major native binary replace rebuilding the
application image and testing the **exact pinned** PostgreSQL/Redis containers.

## Production capture epoch

One backup is coordinated only when every writer sharing the selected
`WABP_SHARED_VOLUME_PREFIX`, database, Redis, or Gallery store is stopped. That
includes all account-runtime projects, the worker, operator console, backup
scheduler, migration/cutover jobs, whatsmeow daemon, and operator-console
browser. PostgreSQL and Redis may remain online only to serve their logical
snapshot protocols during the coordinated capture.

In the maintainers' deployment, do not invoke `npm run backup` directly. Start
the root-owned template unit (`ops/portability/systemd`) with a safe capture
identifier:

```bash
sudo systemctl start topomare-wabp-coordinated-backup@cutover-20260908.service
```

The unit conflicts with the lifecycle-broker socket, takes the same filesystem
lock as every broker action, validates every runtime descriptor against the
signed release, stops each account runtime plus the core bot, worker, and
console, and inspects every running container that consumes a canonical WAAP
volume. Capture proceeds only when the sole remaining consumers are the exact
healthy PostgreSQL and Redis services. The one-shot backup service mounts
authoritative trees read-only, writes only to the backup volume, verifies the
mode-0600 archive and checksum through their stable host binding, and creates a
mode-0600 root-owned receipt under
`/var/lib/topomare/recovery-receipts/wabp`.

The coordinated command explicitly passes `BACKUP_RETENTION_COUNT=0` to the
one-shot backup and requires an empty `pruned` result: it never expires earlier
archives or checksum sidecars. All five database/cache/SQLite/filesystem capture
flags remain enabled. Ordinary, non-coordinated backups retain their existing
configurable retention policy (14 archives by default).
This one-shot uses `npm run --silent backup` so its stdout is the official JSON
result, without npm's lifecycle banner; ordinary npm invocations are unchanged.

The official backup no longer places PostgreSQL or Redis passwords in native
command arguments. PostgreSQL uses a fresh mode-0700 temporary directory and
mode-0600 `PGSERVICEFILE`, outside the backup root, removed in `finally` before
filesystem capture. The service preserves supported ordinary URI connection
options, including `sslpassword`, TLS verification and query overrides. Nested
or ambient service definitions, non-URI/multi-host authority forms, malformed
escapes, control characters, trailing service-value whitespace and overlong
service lines are refused without printing the input. Redis uses child-only
`REDISCLI_AUTH`, retaining its ACL user, database and TLS selection; unsupported
URI queries and NUL passwords are refused. Native failure diagnostics are
withheld because they may echo credential values; failures still stop capture.
The private service file is transient plaintext, never an archive member; a
forced process kill can leave its private temporary directory for operator
cleanup. POSIX file privacy and real native-client compatibility require the
Linux image gate, not Windows fake-command tests. This change does not adapt
historical deployments or prove that source writers have been stopped.

Successful capture intentionally leaves writers and the lifecycle broker
stopped. Copy and verify the archive at both recovery destinations before an
explicit service restart; final cutover must never reopen writers. If capture
fails, investigate the named container or descriptor in the error and repeat
the complete epoch rather than accepting a partial archive.

Retain the archive and sidecar together with the rendered deployment config,
Git commit, exact application/PostgreSQL/Redis image digests, Piwigo external
secret/config backup reference, and the coordinated identity-cutover receipts.
On rollback, stop every writer again and restore the application image, WAAP
PostgreSQL, whatsmeow schema, Redis, every plugin SQLite file, runtime/auth
trees, broker runtime configuration, and external Piwigo configuration from the same capture
epoch. Restore only into empty targets, run `prisma migrate deploy`, then verify
identity and idempotency before reopening ingress. Never mix members from two
capture epochs or start an older image against a newer schema.
