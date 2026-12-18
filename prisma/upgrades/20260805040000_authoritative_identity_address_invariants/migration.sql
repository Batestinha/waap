-- The flow-session identity column was cleared and converted to stable identity
-- ids by 20260805010000. Enforce that invariant at the database boundary.
BEGIN;

DELETE FROM "FlowSession" session
WHERE NOT EXISTS (
  SELECT 1
  FROM "WaIdentity" identity
  WHERE identity."id" = session."identityId"
);

ALTER TABLE "FlowSession"
ADD CONSTRAINT "FlowSession_identityId_fkey"
FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- WaIdentity.wid and WaIdentityAlias.wid are individually unique, but an
-- address must also be unique across both tables unless the alias belongs to
-- the identity that owns the matching primary address.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "WaIdentity" identity
    JOIN "WaIdentityAlias" alias ON alias."wid" = identity."wid"
    WHERE alias."identityId" <> identity."id"
  ) THEN
    RAISE EXCEPTION
      'Cannot install authoritative identity address invariants: a WID is owned by different WaIdentity and WaIdentityAlias principals.';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION enforce_wa_identity_primary_wid_ownership()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  conflicting_identity_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."wid", 7649231::bigint));

  SELECT alias."identityId"
  INTO conflicting_identity_id
  FROM "WaIdentityAlias" alias
  WHERE alias."wid" = NEW."wid"
    AND alias."identityId" <> NEW."id"
  LIMIT 1;

  IF conflicting_identity_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Authoritative identity address conflict for WID %: primary identity % conflicts with alias identity %',
      NEW."wid", NEW."id", conflicting_identity_id
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION enforce_wa_identity_alias_wid_ownership()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  conflicting_identity_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."wid", 7649231::bigint));

  SELECT identity."id"
  INTO conflicting_identity_id
  FROM "WaIdentity" identity
  WHERE identity."wid" = NEW."wid"
    AND identity."id" <> NEW."identityId"
  LIMIT 1;

  IF conflicting_identity_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Authoritative identity address conflict for WID %: alias identity % conflicts with primary identity %',
      NEW."wid", NEW."identityId", conflicting_identity_id
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER "WaIdentity_primary_wid_ownership"
BEFORE INSERT OR UPDATE OF "wid" ON "WaIdentity"
FOR EACH ROW
EXECUTE FUNCTION enforce_wa_identity_primary_wid_ownership();

CREATE TRIGGER "WaIdentityAlias_wid_ownership"
BEFORE INSERT OR UPDATE OF "wid", "identityId" ON "WaIdentityAlias"
FOR EACH ROW
EXECUTE FUNCTION enforce_wa_identity_alias_wid_ownership();

COMMIT;
