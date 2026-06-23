-- Add bot-instance tenancy to plugin identity/quota state and i18n data.

INSERT INTO "BotInstance" ("id")
VALUES ('docker-local')
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "PluginIdentityConfig" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "PluginQuotaUsage" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "LanguagePackInstallation" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "LocalePreference" ADD COLUMN "botInstanceId" TEXT;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "PluginIdentityConfig" AS pic
SET "botInstanceId" = COALESCE(
  (SELECT s."botInstanceId" FROM "Scope" AS s WHERE s."id" = pic."scopeId"),
  (SELECT "id" FROM default_bot)
)
WHERE pic."botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "PluginQuotaUsage" AS pqu
SET "botInstanceId" = COALESCE(
  (SELECT s."botInstanceId" FROM "Scope" AS s WHERE s."id" = pqu."scopeId"),
  (SELECT "id" FROM default_bot)
)
WHERE pqu."botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "LanguagePackInstallation" AS lpi
SET "botInstanceId" = COALESCE(
  CASE WHEN lpi."scopeKind" = 'SCOPE'
    THEN (SELECT s."botInstanceId" FROM "Scope" AS s WHERE s."id" = lpi."scopeId")
  END,
  CASE WHEN lpi."scopeKind" = 'GROUP'
    THEN (SELECT g."botInstanceId" FROM "GroupRegistry" AS g WHERE g."chatId" = lpi."scopeId" ORDER BY g."createdAt" ASC LIMIT 1)
  END,
  (SELECT "id" FROM default_bot)
)
WHERE lpi."botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "LocalePreference" AS lp
SET "botInstanceId" = COALESCE(
  CASE WHEN lp."subjectKind" = 'SCOPE'
    THEN (SELECT s."botInstanceId" FROM "Scope" AS s WHERE s."id" = lp."subjectId")
  END,
  CASE WHEN lp."subjectKind" = 'GROUP'
    THEN (SELECT g."botInstanceId" FROM "GroupRegistry" AS g WHERE g."chatId" = lp."subjectId" ORDER BY g."createdAt" ASC LIMIT 1)
  END,
  (SELECT "id" FROM default_bot)
)
WHERE lp."botInstanceId" IS NULL;

ALTER TABLE "PluginIdentityConfig" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "PluginQuotaUsage" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "LanguagePackInstallation" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "LocalePreference" ALTER COLUMN "botInstanceId" SET NOT NULL;

DROP INDEX IF EXISTS "PluginIdentityConfig_pluginId_identityId_scopeId_key";
DROP INDEX IF EXISTS "PluginQuotaUsage_pluginId_identityId_scopeKey_provider_periodKind_periodKey_key";
DROP INDEX IF EXISTS "LanguagePackInstallation_scopeKind_scopeId_packId_version_locale_key";
DROP INDEX IF EXISTS "LocalePreference_subjectKind_subjectId_key";

CREATE UNIQUE INDEX "PluginIdentityConfig_botInstanceId_pluginId_identityId_scopeId_key"
  ON "PluginIdentityConfig"("botInstanceId", "pluginId", "identityId", "scopeId");
CREATE INDEX "PluginIdentityConfig_botInstanceId_identityId_idx"
  ON "PluginIdentityConfig"("botInstanceId", "identityId");
CREATE INDEX "PluginIdentityConfig_botInstanceId_scopeId_idx"
  ON "PluginIdentityConfig"("botInstanceId", "scopeId");

CREATE UNIQUE INDEX "PluginQuotaUsage_botInstanceId_pluginId_identityId_scopeKey_provider_periodKind_periodKey_key"
  ON "PluginQuotaUsage"("botInstanceId", "pluginId", "identityId", "scopeKey", "provider", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botInstanceId_identityId_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botInstanceId", "identityId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botInstanceId_scopeId_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botInstanceId", "scopeId", "periodKind", "periodKey");
CREATE INDEX "PluginQuotaUsage_botInstanceId_pluginId_provider_periodKind_periodKey_idx"
  ON "PluginQuotaUsage"("botInstanceId", "pluginId", "provider", "periodKind", "periodKey");

CREATE UNIQUE INDEX "LanguagePackInstallation_botInstanceId_scopeKind_scopeId_packId_version_locale_key"
  ON "LanguagePackInstallation"("botInstanceId", "scopeKind", "scopeId", "packId", "version", "locale");
CREATE INDEX "LanguagePackInstallation_botInstanceId_scopeKind_scopeId_locale_enabled_idx"
  ON "LanguagePackInstallation"("botInstanceId", "scopeKind", "scopeId", "locale", "enabled");
CREATE INDEX "LanguagePackInstallation_botInstanceId_locale_enabled_idx"
  ON "LanguagePackInstallation"("botInstanceId", "locale", "enabled");
CREATE INDEX "LanguagePackInstallation_botInstanceId_enabled_idx"
  ON "LanguagePackInstallation"("botInstanceId", "enabled");

CREATE UNIQUE INDEX "LocalePreference_botInstanceId_subjectKind_subjectId_key"
  ON "LocalePreference"("botInstanceId", "subjectKind", "subjectId");
CREATE INDEX "LocalePreference_botInstanceId_locale_idx"
  ON "LocalePreference"("botInstanceId", "locale");

ALTER TABLE "PluginIdentityConfig" ADD CONSTRAINT "PluginIdentityConfig_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LanguagePackInstallation" ADD CONSTRAINT "LanguagePackInstallation_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LocalePreference" ADD CONSTRAINT "LocalePreference_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
