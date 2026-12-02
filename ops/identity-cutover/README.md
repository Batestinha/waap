# WABP identity cutover tooling

This directory contains standalone, one-shot tooling for the coordinated
Topomare identity cutover (migration
`20260817020000_bind_federated_links_to_topomare_users`). It applies only to
the maintainers' Topomare deployment. It is excluded from WABP runtime images
and is not called by the bot, worker, operator console, or gallery plugin.

Since Core API 0.3.53 (2026-12-01), federated sign-in links also carry a
generic `accountId`. This importer predates that and writes only
`topomareUserId`; WABP's link lookups still accept it, in either column.

The only accepted central ledger contract is `IdentityMigrationLedgerV2` from
Topomare platform commit `c1d323890e1b33605328e617aa5f887e2f94657c`.
`CENTRAL-CONTRACT` pins the vendored package bytes and golden v2 artifacts. No
v1 reader, raw capture-digest option, compatibility shim, or runtime fallback is
provided.

## Security boundary

All paths supplied to these commands must be absolute. Private inputs and
outputs must live below an operator-owned `0700` directory; input files must be
regular, owner-private files and outputs are created as new `0600` files. The
tools reject symlinks, insecure permissions, noncanonical artifacts, duplicate
output paths, and existing output files. They print only generic success or
failure messages.

The WABP database URL, Redis URL, and reconciliation HMAC key are read only from
private files. The HMAC key file contains exactly 64 lowercase hexadecimal characters.
Raw WhatsApp JIDs are canonicalized in memory with the repository's v1 private
user-JID canonicalizer and emitted only as the contract's deterministic
HMAC-SHA-256 join tokens. Evidence contains stable WABP identity, scope, and
account IDs, never raw JIDs, display names, phone numbers, or email addresses.
Both logical receipts still commit every raw PostgreSQL alias and Gallery row.
The concrete adapter treats a strict numeric device-suffixed address as
redundant evidence only when the exact same-server base address is persisted on
the same stable WABP identity. It then deduplicates equivalent v1 aliases only
within that identity and scope; cross-identity canonical ambiguity remains a
hard export failure.

## Prerequisites

From the repository root, install the pinned repository dependencies and
generate the Prisma client. Then install this tool's pinned central packages:

```sh
npm ci
npm run prisma:generate
cd ops/identity-cutover
npm ci
```

The target database must include migration
`20260817020000_bind_federated_links_to_topomare_users`. The importer writes the
ledger's permanent UUID `topomareUserId` together with issuer and subject, and
checks all three fields plus `verifiedAt` on exact replay.

## Coordinated-freeze workflow

Keep PostgreSQL identity/permission writers and every account runtime or worker
that can write gallery SQLite stores stopped from receipt capture through the
final export. Record the operator-supplied freeze instant and epoch UUID, and
retain independent physical backups. These tools do not stop writers and do not
substitute for database backups.

Before the capture epoch, retire the one residual legacy Gallery source row
only when the reviewed cleanup proves that it is the sole remaining legacy
prefix, is an `upload-batch` row, has one exact schema-010
`gallery_legacy_imports` receipt, projects completely to one terminal SQLite
batch and its files, and has no active batch claim. The cleanup hashes the
source and projection in its private report and writes a WABP `AuditLog`; it
never prints the source value. Take and restore-verify a PostgreSQL backup
first, keep all writers stopped, and review the dry-run digest before apply:

```sh
npm run retire-legacy-gallery-source -- \
  --dry-run \
  --database-url-file /secure/cutover/wabp-database-url \
  --gallery-root /absolute/path/to/plugin-databases \
  --report /secure/cutover/legacy-gallery-source-retirement.plan.json

npm run retire-legacy-gallery-source -- \
  --apply \
  --expected-plan-sha256 REVIEWED_LEGACY_SOURCE_RETIREMENT_PLAN_SHA256 \
  --database-url-file /secure/cutover/wabp-database-url \
  --gallery-root /absolute/path/to/plugin-databases \
  --report /secure/cutover/legacy-gallery-source-retirement.apply.json
```

Freeze a new post-cleanup PostgreSQL backup as the schema-010 rollback source.
Do not use the pre-cleanup backup for an ordinary Gallery rollback: the retired
row was already imported and is not required by the schema-010 runtime.

1. Capture deterministic WABP source receipts while writes are frozen. The
   command performs two complete PostgreSQL and gallery-store-set reads and
   aborts if either digest changes:

   ```sh
   npm run capture-receipts -- \
     --database-url-file /secure/cutover/wabp-database-url \
     --gallery-root /absolute/path/to/plugin-databases \
     --postgres-receipt-output /secure/cutover/wabp-postgres-receipt.json \
     --gallery-receipt-output /secure/cutover/wabp-gallery-set-receipt.json
   ```

2. Hash those exact receipt bytes. Combine them with the independently captured
   Keycloak realm and Piwigo database receipt digests to create the one canonical
   capture-epoch manifest. The command has no clock or UUID defaults:

   ```sh
   ./node_modules/.bin/topomare-capture-epoch-manifest \
     --capture-epoch-uuid 0198b63a-c716-7ced-a969-7e11f03a9085 \
     --writes-frozen-at 2026-08-17T14:15:16.123Z \
     --keycloak-realm-snapshot-sha256 KEYCLOAK_RECEIPT_SHA256 \
     --piwigo-database-snapshot-sha256 PIWIGO_RECEIPT_SHA256 \
     --wabp-postgres-snapshot-sha256 WABP_POSTGRES_RECEIPT_SHA256 \
     --wabp-gallery-store-set-snapshot-sha256 WABP_GALLERY_RECEIPT_SHA256 \
     --artifact /secure/cutover/capture-epoch-manifest.json
   ```

3. Export the private WABP identity evidence. The exporter reads PostgreSQL and
   every discovered per-account `official.piwigo-gallery/gallery.sqlite` store
   twice again, rejects source drift or unsafe store paths, and requires both
   logical receipt digests to equal the manifest before producing evidence:

   ```sh
   npm run export -- \
     --capture-epoch-manifest /secure/cutover/capture-epoch-manifest.json \
     --database-url-file /secure/cutover/wabp-database-url \
     --gallery-root /absolute/path/to/plugin-databases \
     --provider-namespace wabp-production \
     --wabp-join-key-file /secure/cutover/wabp-piwigo-join-key.hex \
     --evidence-output /secure/cutover/wabp-identity-evidence.json \
     --postgres-receipt-output /secure/cutover/wabp-postgres-verified-receipt.json \
     --gallery-receipt-output /secure/cutover/wabp-gallery-set-verified-receipt.json
   ```

4. In the pinned central tooling, compose the v2 ledger from this evidence and
   the other sources, generate the complete expectation artifact, reconcile,
   review, and sign it. Every artifact must bind to the SHA-256 of the same
   private capture-epoch manifest bytes.

5. Dry-run the WABP import. Verification of the manifest, canonical ledger,
   detached Ed25519 signature, public-key fingerprint, and complete expectation
   artifact happens before a database client is created. The report hashes raw
   OIDC subjects and includes stable Topomare user IDs and all provenance
   digests:

   ```sh
   npm run import -- \
     --dry-run \
     --capture-epoch-manifest /secure/cutover/capture-epoch-manifest.json \
     --ledger /secure/cutover/identity-ledger-v2.json \
     --signature /secure/cutover/identity-ledger-v2.signature.json \
     --public-key /secure/cutover/identity-ledger-v2.public.pem \
     --expectations /secure/cutover/identity-ledger-v2.expectations.json \
     --database-url-file /secure/cutover/wabp-database-url \
     --report /secure/cutover/wabp-import-dry-run.json
   ```

6. Review and retain the dry-run report, then approve its exact `planSha256` for
   apply. Apply reparses and reverifies the raw signed artifacts immediately
   before database access, repeats the plan under serializable isolation and
   advisory locks, and atomically writes links plus deterministic batch and
   per-link provenance records:

   ```sh
   npm run import -- \
     --apply \
     --expected-plan-sha256 REVIEWED_DRY_RUN_PLAN_SHA256 \
     --capture-epoch-manifest /secure/cutover/capture-epoch-manifest.json \
     --ledger /secure/cutover/identity-ledger-v2.json \
     --signature /secure/cutover/identity-ledger-v2.signature.json \
     --public-key /secure/cutover/identity-ledger-v2.public.pem \
     --expectations /secure/cutover/identity-ledger-v2.expectations.json \
     --database-url-file /secure/cutover/wabp-database-url \
     --report /secure/cutover/wabp-import-apply.json
   ```

7. With the same writer freeze still in force, dry-run the Gallery schema-011
   subject cutover. This command requires the exact reviewed schema-010 manifest
   and receipt bytes, checks active Gallery `FlowSession`/`FlowPrompt` rows,
   legacy Gallery `PluginDataRecord` prefixes, every nonterminal or replayable
   BullMQ Gallery job in both current and orphaned WABP runtime queues discovered
   in Redis, and every SQLite guard category. Pending delivery rows belonging
   to a terminal album announcement are preserved but are not active work;
   dispatching files and pending files on a pending announcement still block:

   ```sh
   npm run cutover-gallery-subject -- \
     --dry-run \
     --capture-epoch-manifest /secure/cutover/capture-epoch-manifest.json \
     --postgres-receipt /secure/cutover/wabp-postgres-verified-receipt.json \
     --gallery-receipt /secure/cutover/wabp-gallery-set-verified-receipt.json \
     --database-url-file /secure/cutover/wabp-database-url \
     --redis-url-file /secure/cutover/wabp-redis-url \
     --gallery-root /absolute/path/to/plugin-databases \
     --report /secure/cutover/wabp-gallery-cutover-dry-run.json
   ```

   Review that report's exact `planSha256`. Apply reparses all private artifacts,
   repeats the complete preflight, rehearses schema 011 inside a rolled-back
   transaction on every store, repeats the preflight again, and only then applies
   the migration. After the commits, it reopens every reviewed store read-only
   and verifies the unique migration receipt, new subject columns, removed
   legacy tables, and complete integrity-trigger set. The apply timestamp has no
   clock default:

   ```sh
   npm run cutover-gallery-subject -- \
     --apply \
     --expected-plan-sha256 REVIEWED_GALLERY_CUTOVER_PLAN_SHA256 \
     --applied-at 2026-08-17T16:00:00.000Z \
     --capture-epoch-manifest /secure/cutover/capture-epoch-manifest.json \
     --postgres-receipt /secure/cutover/wabp-postgres-verified-receipt.json \
     --gallery-receipt /secure/cutover/wabp-gallery-set-verified-receipt.json \
     --database-url-file /secure/cutover/wabp-database-url \
     --redis-url-file /secure/cutover/wabp-redis-url \
     --gallery-root /absolute/path/to/plugin-databases \
     --report /secure/cutover/wabp-gallery-cutover-apply.json
   ```

   Normal bot and worker startup deliberately refuse to apply schema 011. Keep
   them stopped until this operator-owned step succeeds for every reviewed store.
   Independent SQLite files cannot share one atomic transaction. If applying or
   post-verifying any store fails, treat the whole cutover as failed: keep every
   writer stopped, restore WABP PostgreSQL and the complete Gallery store set
   from the same pre-cutover capture epoch, and repeat the reviewed dry-run. Do
   not continue from a partially migrated set or retry only one store.

The identity-link import in steps 5–6 is deliberately all-create on its first apply: any pre-existing same-issuer link is
rejected. An idempotent replay is accepted only when every desired link already
matches issuer, subject, permanent `topomareUserId`, and ledger `generatedAt`,
and the deterministic batch receipt and every per-link receipt all match exact
signed-ledger provenance. Missing or altered links or receipts fail closed.

## Receipt definitions

The PostgreSQL receipt hashes canonical, deterministically ordered logical rows
from all identity, account, scope, ownership, role, permission, active-access,
and Piwigo identity-configuration inputs used by the exporter. The gallery set
receipt records every discovered stable account/store path and the digest of all
tables, columns, and deterministically ordered logical rows. SQLite integer
values are serialized exactly and BLOB contents are represented by SHA-256. A
gallery store must have the exact expected migration set.

## Rollback and retention

Retain the manifest, four source receipts, source evidence, reconciliation
report, expectation artifact, signed ledger, key fingerprint, dry-run and apply
reports, image digests, and pre-cutover physical backups as one cutover record.

Rollback is coordinated: stop all writers and restore the prior application
images, WABP PostgreSQL snapshot, and gallery store set together. Do not run an
older image against the migrated database and do not restore only one member of
the capture epoch. The WABP archive/restore order and executable disposable
gate are documented in `docs/wabp-backup-restore-rehearsal.md`; Redis,
whatsmeow SQL, runtime/auth trees, any retired Tailscale identity, and
externally owned Piwigo secret/config backups must belong to that same epoch.
