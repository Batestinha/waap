BEGIN;

-- This migration may resume after an operator added the nullable column while
-- recovering a migration ledger. All remaining operations are additive and no
-- account, session, provider-link, or identity row is rewritten or removed.
ALTER TABLE "WhatsAppAccount"
  ADD COLUMN IF NOT EXISTS "identityId" TEXT;

-- An already-populated identityId is authoritative only when the referenced
-- principal exists. Do not silently clear or replace an invalid binding.
DO $$
DECLARE
  invalid_accounts TEXT;
BEGIN
  SELECT string_agg(account."id" || '=' || account."identityId", ', ' ORDER BY account."id")
  INTO invalid_accounts
  FROM "WhatsAppAccount" account
  LEFT JOIN "WaIdentity" identity ON identity."id" = account."identityId"
  WHERE account."identityId" IS NOT NULL
    AND identity."id" IS NULL;

  IF invalid_accounts IS NOT NULL THEN
    RAISE EXCEPTION 'WhatsAppAccount rows contain unknown authoritative identity ids: %', invalid_accounts
      USING ERRCODE = '23503';
  END IF;
END
$$;

-- Candidate discovery is deliberately exact. Provider spelling projection and
-- alias discovery belong to IdentityAddressService, not a schema migration.
-- Existing accounts without an exact authoritative WID remain unbound until a
-- live, service-resolved ready/link operation can bind them safely.
CREATE TEMP TABLE "_WhatsAppAccountIdentityCandidate" ON COMMIT DROP AS
SELECT DISTINCT candidate."accountId", candidate."identityId"
FROM (
  SELECT account."id" AS "accountId", account."identityId"
  FROM "WhatsAppAccount" account
  WHERE account."identityId" IS NOT NULL

  UNION

  SELECT account."id" AS "accountId", identity."id" AS "identityId"
  FROM "WhatsAppAccount" account
  JOIN "WaIdentity" identity ON identity."wid" = account."wid"
  WHERE account."wid" IS NOT NULL

  UNION

  SELECT account."id" AS "accountId", alias."identityId"
  FROM "WhatsAppAccount" account
  JOIN "WaIdentityAlias" alias ON alias."wid" = account."wid"
  WHERE account."wid" IS NOT NULL
) candidate;

-- Fail before changing accounts when an account names multiple principals or
-- multiple account rows name the same principal. Neither case has a safe
-- deterministic winner, and the migration must never merge/delete accounts.
DO $$
DECLARE
  conflict_details TEXT;
BEGIN
  SELECT string_agg(conflict."accountId" || '=' || conflict."identityIds", ', ' ORDER BY conflict."accountId")
  INTO conflict_details
  FROM (
    SELECT
      candidate."accountId",
      string_agg(candidate."identityId", '|' ORDER BY candidate."identityId") AS "identityIds"
    FROM "_WhatsAppAccountIdentityCandidate" candidate
    GROUP BY candidate."accountId"
    HAVING count(*) > 1
  ) conflict;

  IF conflict_details IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot bind WhatsAppAccount rows to authoritative identities: %', conflict_details
      USING ERRCODE = '23505';
  END IF;

  SELECT string_agg(conflict."identityId" || '=' || conflict."accountIds", ', ' ORDER BY conflict."identityId")
  INTO conflict_details
  FROM (
    SELECT
      candidate."identityId",
      string_agg(candidate."accountId", '|' ORDER BY candidate."accountId") AS "accountIds"
    FROM "_WhatsAppAccountIdentityCandidate" candidate
    GROUP BY candidate."identityId"
    HAVING count(*) > 1
  ) conflict;

  IF conflict_details IS NOT NULL THEN
    RAISE EXCEPTION 'Multiple WhatsAppAccount rows resolve to one authoritative identity: %', conflict_details
      USING ERRCODE = '23505';
  END IF;
END
$$;

UPDATE "WhatsAppAccount" account
SET "identityId" = candidate."identityId"
FROM "_WhatsAppAccountIdentityCandidate" candidate
WHERE candidate."accountId" = account."id"
  AND account."identityId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppAccount_identityId_key"
  ON "WhatsAppAccount"("identityId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index index_definition
    JOIN pg_class index_relation ON index_relation.oid = index_definition.indexrelid
    JOIN pg_attribute indexed_column
      ON indexed_column.attrelid = index_definition.indrelid
     AND indexed_column.attnum = ANY(index_definition.indkey)
    WHERE index_definition.indrelid = '"WhatsAppAccount"'::regclass
      AND index_relation.relname = 'WhatsAppAccount_identityId_key'
      AND index_definition.indisunique
      AND index_definition.indnkeyatts = 1
      AND indexed_column.attname = 'identityId'
  ) THEN
    RAISE EXCEPTION 'WhatsAppAccount_identityId_key exists with an incompatible definition.';
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'WhatsAppAccount_identityId_fkey'
      AND conrelid = '"WhatsAppAccount"'::regclass
  ) THEN
    ALTER TABLE "WhatsAppAccount"
      ADD CONSTRAINT "WhatsAppAccount_identityId_fkey"
      FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint constraint_definition
    JOIN pg_attribute local_column
      ON local_column.attrelid = constraint_definition.conrelid
     AND local_column.attnum = ANY(constraint_definition.conkey)
    JOIN pg_attribute referenced_column
      ON referenced_column.attrelid = constraint_definition.confrelid
     AND referenced_column.attnum = ANY(constraint_definition.confkey)
    WHERE constraint_definition.conname = 'WhatsAppAccount_identityId_fkey'
      AND constraint_definition.conrelid = '"WhatsAppAccount"'::regclass
      AND constraint_definition.contype = 'f'
      AND constraint_definition.confrelid = '"WaIdentity"'::regclass
      AND array_length(constraint_definition.conkey, 1) = 1
      AND array_length(constraint_definition.confkey, 1) = 1
      AND local_column.attname = 'identityId'
      AND referenced_column.attname = 'id'
      AND constraint_definition.confdeltype = 'r'
      AND constraint_definition.confupdtype = 'c'
  ) THEN
    RAISE EXCEPTION 'WhatsAppAccount_identityId_fkey exists with an incompatible definition.';
  END IF;
END
$$;

COMMIT;
