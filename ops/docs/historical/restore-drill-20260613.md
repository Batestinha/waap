# Restore Drill 2026-06-13

> Historical evidence only. This drill restored the then-current PostgreSQL
> dump, but it did not destroy and restore the later whatsmeow, Redis, Gallery
> SQLite, runtime/auth, or Tailscale authorities. The current release gate is
> [WABP coordinated backup and restore rehearsal](../wabp-backup-restore-rehearsal.md).

## Result

PASS. A backup archive created by `npm run backup` was restored into a temporary PostgreSQL database with `ON_ERROR_STOP=1`, sanity checks passed, and the temporary restore database was dropped.

## Environment

- Branch: `soak/live-stack-20260612`
- Source database: `wa_bot_soak_20260613221544`
- Restore database: `wa_bot_restore_20260613`
- Backup archive: `tmp/soak/backups/backup-2026-06-13T22-04-25-857Z.tar.gz`
- Host `pg_dump`: `pg_dump (PostgreSQL) 16.13`
- Host `psql`: `psql (PostgreSQL) 16.13`
- Server version: PostgreSQL 16.14

Database passwords are redacted below.

## Commands And Results

Verify compatible client tools:

```bash
pg_dump --version
psql --version
```

Result:

```text
pg_dump (PostgreSQL) 16.13
psql (PostgreSQL) 16.13
```

Create a fresh backup archive:

```bash
docker compose run --rm operator-console npm run backup -- --reason=restore-drill
```

Result:

```text
{
  "archivePath": "/home/sidecar/whatsapp-bot-platform/tmp/soak/backups/backup-2026-06-13T22-04-25-857Z.tar.gz",
  "pruned": [
    "/home/sidecar/whatsapp-bot-platform/tmp/soak/backups/backup-2026-06-13T21-14-30-263Z.tar.gz"
  ]
}
```

Extract the archive:

```bash
mkdir -p tmp/soak/restore-drill-20260613-v3
tar -xzf tmp/soak/backups/backup-2026-06-13T22-04-25-857Z.tar.gz -C tmp/soak/restore-drill-20260613-v3
```

Result: both commands exited `0`.

Prepare the temporary restore database:

```bash
docker exec whatsapp-bot-platform-postgres-1 dropdb -U wa_bot --if-exists wa_bot_restore_20260613
docker exec whatsapp-bot-platform-postgres-1 createdb -U wa_bot wa_bot_restore_20260613
PGPASSWORD=<redacted> psql -h localhost -U wa_bot -d wa_bot_restore_20260613 -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public CASCADE;'
```

Result:

```text
DROP SCHEMA
```

Restore the SQL dump:

```bash
PGPASSWORD=<redacted> psql -h localhost -U wa_bot -d wa_bot_restore_20260613 -v ON_ERROR_STOP=1 -f tmp/soak/restore-drill-20260613-v3/backup-2026-06-13T22-04-25-857Z.staging/database.sql
```

Result: exited `0`. The restore output included `CREATE EXTENSION`, table creation, data `COPY` statements, indexes, and constraints with no errors.

Run sanity checks:

```bash
PGPASSWORD=<redacted> psql -h localhost -U wa_bot -d wa_bot_restore_20260613 -v ON_ERROR_STOP=1 -c "select count(*) as migrations from \"_prisma_migrations\"; select count(*) as whatsapp_accounts from \"WhatsAppAccount\"; select count(*) as outbox_messages from \"OutboxMessage\"; select count(*) as audit_logs from \"AuditLog\"; select extname from pg_extension where extname = 'pg_trgm';"
```

Result:

```text
 migrations
------------
         24

 bot_profiles
---------------
             1

 outbox_messages
-----------------
             810

 audit_logs
------------
        490

 extname
---------
 pg_trgm
```

Drop the temporary restore database:

```bash
docker exec whatsapp-bot-platform-postgres-1 dropdb -U wa_bot --if-exists wa_bot_restore_20260613
```

Result: exited `0`.

## Issues Found During Drill

- Host `pg_dump` 18 generated a `transaction_timeout` setting that Postgres 16 could not restore. The host client was swapped to PostgreSQL 16 so dump and server major versions match.
- Schema-scoped dumps originally omitted the `pg_trgm` extension definition while still dumping the trigram index. The current backup inventories installed non-system extensions, includes `pg_trgm` only when it is actually present, and records the exact set for restore verification.
