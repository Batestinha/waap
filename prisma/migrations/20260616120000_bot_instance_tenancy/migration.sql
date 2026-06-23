-- Add bot-instance tenancy to scopes and groups.
--
-- Existing deployments were effectively single-tenant. Backfill all existing
-- scope/group rows to the first known bot instance, or create/use docker-local
-- when no BotInstance row exists yet.

INSERT INTO "BotInstance" ("id")
VALUES ('docker-local')
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "Scope" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "GroupRegistry" ADD COLUMN "botInstanceId" TEXT;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "Scope"
SET "botInstanceId" = (SELECT "id" FROM default_bot)
WHERE "botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "GroupRegistry"
SET "botInstanceId" = (SELECT "id" FROM default_bot)
WHERE "botInstanceId" IS NULL;

ALTER TABLE "Scope" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "GroupRegistry" ALTER COLUMN "botInstanceId" SET NOT NULL;

DROP INDEX IF EXISTS "GroupRegistry_chatId_key";

CREATE INDEX "Scope_botInstanceId_idx" ON "Scope"("botInstanceId");
CREATE INDEX "Scope_botInstanceId_parentScopeId_idx" ON "Scope"("botInstanceId", "parentScopeId");
CREATE INDEX "Scope_botInstanceId_kind_idx" ON "Scope"("botInstanceId", "kind");

CREATE UNIQUE INDEX "GroupRegistry_botInstanceId_chatId_key" ON "GroupRegistry"("botInstanceId", "chatId");
CREATE INDEX "GroupRegistry_botInstanceId_idx" ON "GroupRegistry"("botInstanceId");
CREATE INDEX "GroupRegistry_botInstanceId_enrollmentStatus_idx" ON "GroupRegistry"("botInstanceId", "enrollmentStatus");
CREATE INDEX "GroupRegistry_botInstanceId_managementMode_idx" ON "GroupRegistry"("botInstanceId", "managementMode");

ALTER TABLE "Scope" ADD CONSTRAINT "Scope_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "GroupRegistry" ADD CONSTRAINT "GroupRegistry_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
