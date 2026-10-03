-- IDENTITY-scoped locale data must be keyed by the authoritative WaIdentity id.
-- Preserve rows that already use an id. For legacy WhatsApp-address subjects,
-- migrate only when the address resolves to exactly one identity. Drop rows
-- that are unmappable, cross-table ambiguous, or collide after normalization.

BEGIN;

CREATE TEMP TABLE "_LocalePreferenceIdentityMap" ON COMMIT DROP AS
SELECT
  preference."id",
  preference."whatsAppAccountId",
  preference."subjectId" AS "sourceId",
  CASE
    WHEN stable."id" IS NOT NULL THEN stable."id"
    WHEN candidates."candidateCount" = 1 THEN (candidates."identityIds")[1]
    ELSE NULL
  END AS "targetIdentityId",
  stable."id" IS NOT NULL AS "alreadyStable"
FROM "LocalePreference" preference
LEFT JOIN "WaIdentity" stable
  ON stable."id" = preference."subjectId"
LEFT JOIN LATERAL (
  SELECT
    COUNT(*)::INTEGER AS "candidateCount",
    ARRAY_AGG(candidate."identityId" ORDER BY candidate."identityId") AS "identityIds"
  FROM (
    SELECT identity."id" AS "identityId"
    FROM "WaIdentity" identity
    WHERE identity."wid" = preference."subjectId"
    UNION
    SELECT alias."identityId"
    FROM "WaIdentityAlias" alias
    WHERE alias."wid" = preference."subjectId"
  ) candidate
) candidates ON TRUE
WHERE preference."subjectKind" = 'IDENTITY';

DELETE FROM "LocalePreference" preference
USING "_LocalePreferenceIdentityMap" mapping
WHERE preference."id" = mapping."id"
  AND mapping."targetIdentityId" IS NULL;

DELETE FROM "_LocalePreferenceIdentityMap" mapping
WHERE mapping."targetIdentityId" IS NULL;

-- An existing id-keyed preference is authoritative. Discard any legacy alias
-- row that would compete with it instead of selecting a winner by timestamp.
DELETE FROM "LocalePreference" preference
USING "_LocalePreferenceIdentityMap" legacy,
      "_LocalePreferenceIdentityMap" stable
WHERE preference."id" = legacy."id"
  AND NOT legacy."alreadyStable"
  AND stable."alreadyStable"
  AND stable."id" <> legacy."id"
  AND stable."whatsAppAccountId" = legacy."whatsAppAccountId"
  AND stable."targetIdentityId" = legacy."targetIdentityId";

DELETE FROM "_LocalePreferenceIdentityMap" mapping
WHERE NOT EXISTS (
  SELECT 1 FROM "LocalePreference" preference WHERE preference."id" = mapping."id"
);

CREATE TEMP TABLE "_LocalePreferenceIdentityCollisions" ON COMMIT DROP AS
SELECT mapping."whatsAppAccountId", mapping."targetIdentityId"
FROM "_LocalePreferenceIdentityMap" mapping
GROUP BY mapping."whatsAppAccountId", mapping."targetIdentityId"
HAVING COUNT(*) > 1;

DELETE FROM "LocalePreference" preference
USING "_LocalePreferenceIdentityMap" mapping,
      "_LocalePreferenceIdentityCollisions" collision
WHERE preference."id" = mapping."id"
  AND collision."whatsAppAccountId" = mapping."whatsAppAccountId"
  AND collision."targetIdentityId" = mapping."targetIdentityId";

UPDATE "LocalePreference" preference
SET "subjectId" = mapping."targetIdentityId"
FROM "_LocalePreferenceIdentityMap" mapping
WHERE preference."id" = mapping."id"
  AND NOT mapping."alreadyStable"
  AND NOT EXISTS (
    SELECT 1
    FROM "_LocalePreferenceIdentityCollisions" collision
    WHERE collision."whatsAppAccountId" = mapping."whatsAppAccountId"
      AND collision."targetIdentityId" = mapping."targetIdentityId"
  );

CREATE TEMP TABLE "_LanguagePackIdentityMap" ON COMMIT DROP AS
SELECT
  installation."id",
  installation."whatsAppAccountId",
  installation."packId",
  installation."version",
  installation."locale",
  installation."scopeId" AS "sourceId",
  CASE
    WHEN stable."id" IS NOT NULL THEN stable."id"
    WHEN candidates."candidateCount" = 1 THEN (candidates."identityIds")[1]
    ELSE NULL
  END AS "targetIdentityId",
  stable."id" IS NOT NULL AS "alreadyStable"
FROM "LanguagePackInstallation" installation
LEFT JOIN "WaIdentity" stable
  ON stable."id" = installation."scopeId"
LEFT JOIN LATERAL (
  SELECT
    COUNT(*)::INTEGER AS "candidateCount",
    ARRAY_AGG(candidate."identityId" ORDER BY candidate."identityId") AS "identityIds"
  FROM (
    SELECT identity."id" AS "identityId"
    FROM "WaIdentity" identity
    WHERE identity."wid" = installation."scopeId"
    UNION
    SELECT alias."identityId"
    FROM "WaIdentityAlias" alias
    WHERE alias."wid" = installation."scopeId"
  ) candidate
) candidates ON TRUE
WHERE installation."scopeKind" = 'IDENTITY';

DELETE FROM "LanguagePackInstallation" installation
USING "_LanguagePackIdentityMap" mapping
WHERE installation."id" = mapping."id"
  AND mapping."targetIdentityId" IS NULL;

DELETE FROM "_LanguagePackIdentityMap" mapping
WHERE mapping."targetIdentityId" IS NULL;

DELETE FROM "LanguagePackInstallation" installation
USING "_LanguagePackIdentityMap" legacy,
      "_LanguagePackIdentityMap" stable
WHERE installation."id" = legacy."id"
  AND NOT legacy."alreadyStable"
  AND stable."alreadyStable"
  AND stable."id" <> legacy."id"
  AND stable."whatsAppAccountId" = legacy."whatsAppAccountId"
  AND stable."targetIdentityId" = legacy."targetIdentityId"
  AND stable."packId" = legacy."packId"
  AND stable."version" = legacy."version"
  AND stable."locale" = legacy."locale";

DELETE FROM "_LanguagePackIdentityMap" mapping
WHERE NOT EXISTS (
  SELECT 1 FROM "LanguagePackInstallation" installation WHERE installation."id" = mapping."id"
);

CREATE TEMP TABLE "_LanguagePackIdentityCollisions" ON COMMIT DROP AS
SELECT
  mapping."whatsAppAccountId",
  mapping."targetIdentityId",
  mapping."packId",
  mapping."version",
  mapping."locale"
FROM "_LanguagePackIdentityMap" mapping
GROUP BY
  mapping."whatsAppAccountId",
  mapping."targetIdentityId",
  mapping."packId",
  mapping."version",
  mapping."locale"
HAVING COUNT(*) > 1;

DELETE FROM "LanguagePackInstallation" installation
USING "_LanguagePackIdentityMap" mapping,
      "_LanguagePackIdentityCollisions" collision
WHERE installation."id" = mapping."id"
  AND collision."whatsAppAccountId" = mapping."whatsAppAccountId"
  AND collision."targetIdentityId" = mapping."targetIdentityId"
  AND collision."packId" = mapping."packId"
  AND collision."version" = mapping."version"
  AND collision."locale" = mapping."locale";

UPDATE "LanguagePackInstallation" installation
SET "scopeId" = mapping."targetIdentityId"
FROM "_LanguagePackIdentityMap" mapping
WHERE installation."id" = mapping."id"
  AND NOT mapping."alreadyStable"
  AND NOT EXISTS (
    SELECT 1
    FROM "_LanguagePackIdentityCollisions" collision
    WHERE collision."whatsAppAccountId" = mapping."whatsAppAccountId"
      AND collision."targetIdentityId" = mapping."targetIdentityId"
      AND collision."packId" = mapping."packId"
      AND collision."version" = mapping."version"
      AND collision."locale" = mapping."locale"
  );

-- Polymorphic subject columns cannot carry a normal foreign key. Enforce the
-- IDENTITY branch at the database boundary so legacy WIDs cannot be written
-- back by a bypassing caller.
CREATE FUNCTION "enforceLocalePreferenceIdentitySubject"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."subjectKind" = 'IDENTITY'
     AND NOT EXISTS (
       SELECT 1 FROM "WaIdentity" identity WHERE identity."id" = NEW."subjectId"
     ) THEN
    RAISE EXCEPTION 'LocalePreference IDENTITY subject % is not an authoritative WaIdentity id.', NEW."subjectId"
      USING ERRCODE = '23503',
            CONSTRAINT = 'LocalePreference_identity_subject_fkey';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "LocalePreference_identity_subject_fkey"
BEFORE INSERT OR UPDATE OF "subjectKind", "subjectId"
ON "LocalePreference"
FOR EACH ROW
EXECUTE FUNCTION "enforceLocalePreferenceIdentitySubject"();

CREATE FUNCTION "enforceLanguagePackIdentityScope"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."scopeKind" = 'IDENTITY'
     AND NOT EXISTS (
       SELECT 1 FROM "WaIdentity" identity WHERE identity."id" = NEW."scopeId"
     ) THEN
    RAISE EXCEPTION 'LanguagePackInstallation IDENTITY scope % is not an authoritative WaIdentity id.', NEW."scopeId"
      USING ERRCODE = '23503',
            CONSTRAINT = 'LanguagePackInstallation_identity_scope_fkey';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "LanguagePackInstallation_identity_scope_fkey"
BEFORE INSERT OR UPDATE OF "scopeKind", "scopeId"
ON "LanguagePackInstallation"
FOR EACH ROW
EXECUTE FUNCTION "enforceLanguagePackIdentityScope"();

CREATE FUNCTION "cascadeI18nIdentitySubjects"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM "LocalePreference"
  WHERE "subjectKind" = 'IDENTITY' AND "subjectId" = OLD."id";

  DELETE FROM "LanguagePackInstallation"
  WHERE "scopeKind" = 'IDENTITY' AND "scopeId" = OLD."id";

  RETURN OLD;
END;
$$;

CREATE TRIGGER "WaIdentity_i18n_subjects_cascade"
BEFORE DELETE
ON "WaIdentity"
FOR EACH ROW
EXECUTE FUNCTION "cascadeI18nIdentitySubjects"();

COMMIT;
