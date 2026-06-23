-- Retire the historical local-dev bot-instance id.
--
-- Early tenancy migrations used local-dev as the single-tenant fallback. The
-- Compose/runtime default is docker-local, so fold old rows into docker-local
-- and remove the stale BotInstance row.

INSERT INTO "BotInstance" ("id")
VALUES ('docker-local')
ON CONFLICT ("id") DO NOTHING;

CREATE TEMP TABLE "_legacy_local_dev_bot_instance" AS
SELECT "boundWid", "firstSeenAt", "lastReadyAt"
FROM "BotInstance"
WHERE "id" = 'local-dev';

UPDATE "BotInstance"
SET "boundWid" = NULL
WHERE "id" = 'local-dev';

UPDATE "BotInstance" AS target
SET
  "boundWid" = COALESCE(target."boundWid", legacy."boundWid"),
  "firstSeenAt" = COALESCE(target."firstSeenAt", legacy."firstSeenAt"),
  "lastReadyAt" = CASE
    WHEN target."lastReadyAt" IS NULL THEN legacy."lastReadyAt"
    WHEN legacy."lastReadyAt" IS NULL THEN target."lastReadyAt"
    WHEN legacy."lastReadyAt" > target."lastReadyAt" THEN legacy."lastReadyAt"
    ELSE target."lastReadyAt"
  END
FROM "_legacy_local_dev_bot_instance" AS legacy
WHERE target."id" = 'docker-local'
  AND EXISTS (SELECT 1 FROM "BotInstance" WHERE "id" = 'local-dev');

DELETE FROM "BotInstanceConfig" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "BotInstanceConfig" AS target
    WHERE target."botInstanceId" = 'docker-local'
  );
UPDATE "BotInstanceConfig"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "RuntimeSetting" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "RuntimeSetting" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."key" = legacy."key"
  );
UPDATE "RuntimeSetting"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "GroupRegistry" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "GroupRegistry" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."chatId" = legacy."chatId"
  );
UPDATE "GroupRegistry"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

UPDATE "Scope"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "OwnerOnboardingBlock" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "OwnerOnboardingBlock" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."identityId" = legacy."identityId"
  );
UPDATE "OwnerOnboardingBlock"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

UPDATE "OwnerOtpSession"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "Subowner" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "Subowner" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."identityId" = legacy."identityId"
  );
UPDATE "Subowner"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

UPDATE "IdentityAccessRecord"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "LanguagePackInstallation" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "LanguagePackInstallation" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."scopeKind" = legacy."scopeKind"
      AND target."scopeId" = legacy."scopeId"
      AND target."packId" = legacy."packId"
      AND target."version" = legacy."version"
      AND target."locale" = legacy."locale"
  );
UPDATE "LanguagePackInstallation"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "LocalePreference" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "LocalePreference" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."subjectKind" = legacy."subjectKind"
      AND target."subjectId" = legacy."subjectId"
  );
UPDATE "LocalePreference"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "PluginIdentityConfig" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "PluginIdentityConfig" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."pluginId" = legacy."pluginId"
      AND target."identityId" = legacy."identityId"
      AND target."scopeId" IS NOT DISTINCT FROM legacy."scopeId"
  );
UPDATE "PluginIdentityConfig"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "PluginQuotaUsage" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "PluginQuotaUsage" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."pluginId" = legacy."pluginId"
      AND target."identityId" = legacy."identityId"
      AND target."scopeKey" = legacy."scopeKey"
      AND target."provider" = legacy."provider"
      AND target."periodKind" = legacy."periodKind"
      AND target."periodKey" = legacy."periodKey"
  );
UPDATE "PluginQuotaUsage"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "WaChat" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "WaChat" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."chatId" = legacy."chatId"
  );
UPDATE "WaChat"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "WaMessage" AS legacy
WHERE legacy."botInstanceId" = 'local-dev'
  AND EXISTS (
    SELECT 1 FROM "WaMessage" AS target
    WHERE target."botInstanceId" = 'docker-local'
      AND target."waMsgId" = legacy."waMsgId"
  );
UPDATE "WaMessage"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

UPDATE "WaMessageSearchDocument"
SET "botInstanceId" = 'docker-local'
WHERE "botInstanceId" = 'local-dev';

DELETE FROM "BotInstance"
WHERE "id" = 'local-dev';
