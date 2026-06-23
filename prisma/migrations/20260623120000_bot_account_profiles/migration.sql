-- Break the old one-row BotInstance/account conflation into an explicit account -> profiles hierarchy.
-- Existing BotInstance rows become both a BotAccount row and the first child BotProfile row.

CREATE TABLE "BotAccount" (
    "id" TEXT NOT NULL,
    "boundWid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstSeenAt" TIMESTAMP(3),
    "lastReadyAt" TIMESTAMP(3),

    CONSTRAINT "BotAccount_pkey" PRIMARY KEY ("id")
);

INSERT INTO "BotAccount" ("id", "boundWid", "createdAt", "firstSeenAt", "lastReadyAt")
SELECT "id", "boundWid", "createdAt", "firstSeenAt", "lastReadyAt"
FROM "BotInstance";

ALTER TYPE "ConfigRestartRequirement" RENAME VALUE 'BOT_INSTANCE_RESTART' TO 'BOT_PROFILE_RESTART';

ALTER TABLE "BotInstance" RENAME TO "BotProfile";
ALTER TABLE "BotProfile" ADD COLUMN "botAccountId" TEXT;
UPDATE "BotProfile" SET "botAccountId" = "id";
ALTER TABLE "BotProfile" ALTER COLUMN "botAccountId" SET NOT NULL;
ALTER TABLE "BotProfile" DROP COLUMN "boundWid";

ALTER TABLE "BotInstanceConfig" RENAME TO "BotProfileConfig";
ALTER TABLE "BotProfileConfig" RENAME COLUMN "botInstanceId" TO "botProfileId";

ALTER TABLE "RuntimeSetting" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "OwnerOtpSession" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "OwnerOnboardingBlock" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "Subowner" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "Scope" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "GroupRegistry" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "IdentityAccessRecord" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "PluginIdentityConfig" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "PluginQuotaUsage" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "LanguagePackInstallation" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "LocalePreference" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "WaMessage" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "WaChat" RENAME COLUMN "botInstanceId" TO "botProfileId";
ALTER TABLE "WaMessageSearchDocument" RENAME COLUMN "botInstanceId" TO "botProfileId";

CREATE UNIQUE INDEX "BotAccount_boundWid_key" ON "BotAccount"("boundWid");
CREATE INDEX "BotProfile_botAccountId_idx" ON "BotProfile"("botAccountId");

ALTER TABLE "BotProfile"
ADD CONSTRAINT "BotProfile_botAccountId_fkey"
FOREIGN KEY ("botAccountId") REFERENCES "BotAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
DECLARE
  row record;
  next_name text;
BEGIN
  FOR row IN
    SELECT conrelid::regclass AS table_name, conname AS old_name
    FROM pg_constraint
    WHERE conname LIKE '%BotInstance%' OR conname LIKE '%botInstance%'
  LOOP
    next_name := replace(replace(row.old_name, 'BotInstance', 'BotProfile'), 'botInstance', 'botProfile');
    EXECUTE format('ALTER TABLE %s RENAME CONSTRAINT %I TO %I', row.table_name, row.old_name, next_name);
  END LOOP;

  FOR row IN
    SELECT schemaname, indexname AS old_name
    FROM pg_indexes
    WHERE schemaname = current_schema()
      AND (indexname LIKE '%BotInstance%' OR indexname LIKE '%botInstance%')
  LOOP
    next_name := replace(replace(row.old_name, 'BotInstance', 'BotProfile'), 'botInstance', 'botProfile');
    EXECUTE format('ALTER INDEX %I.%I RENAME TO %I', row.schemaname, row.old_name, next_name);
  END LOOP;
END $$;
