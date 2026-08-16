# WABP federated-subject cutover importer

This directory is a standalone, one-shot operator tool. It is excluded from
repository runtime images and is not called by the bot, worker, operator
console, or gallery plugin.

The vendored contract tarballs and golden fixture were built byte-for-byte from
Topomare platform commit `28a05dc8f968882ed0d4bb514dc0a6f5b99cac5d`.
`CENTRAL-CONTRACT` records their SHA-256 receipts. The importer directly uses
`IdentityMigrationLedgerV1Schema` and `verifyLedgerSignature` from those
packages; it does not carry a second ledger schema or signature implementation.

## Before the cutover

1. Freeze WABP identity/scope mutations and create immutable WABP database and
   central-ledger backups.
2. Record the SHA-256 digest of the independently produced WABP freeze artifact.
   Ledger v1 does not define a live WABP snapshot digest algorithm, so this tool
   requires that exact digest as `--expected-wabp-source-digest` and does not
   claim to recompute it.
3. From the repository root, run `npm ci` and `npm run prisma:generate` so the
   tool uses the WABP schema's generated Prisma client.
4. Install the pinned central packages with `npm ci` in this directory.
5. Apply the repository Prisma migrations to the target database.

## Dry run

Set `DATABASE_URL` in the environment, then run:

```sh
npm run import -- \
  --dry-run \
  --ledger /secure/cutover/identity-ledger-v1.json \
  --signature /secure/cutover/identity-ledger-v1.signature.json \
  --public-key /secure/cutover/identity-ledger-v1.public.pem \
  --expected-key-id cutover-2026-08 \
  --expected-issuer https://accounts.topomare.de/realms/topomare \
  --expected-wabp-source-digest 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --report /secure/cutover/wabp-identity-dry-run.json
```

Review the deterministic report and retain it with the signed ledger, key,
freeze artifact, database snapshot, and deployment image digests.

## Apply

Repeat the same command with `--apply` and a separate report path. Apply verifies
the signature and all expectations before touching the database, performs the
same full local-state plan again under a serializable transaction and advisory
locks, then creates links and their audit records atomically. Missing identities
or scopes, conflicting or revoked links, and active issuer links absent from the
ledger all abort the operation.

Rollback is coordinated: stop writers and restore the old application images
and the pre-cutover WABP database snapshot together. Do not run an old image
against a database after this migration without restoring that snapshot.
