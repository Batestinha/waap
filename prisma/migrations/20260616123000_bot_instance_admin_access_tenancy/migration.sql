-- Add bot-instance tenancy to administrative access records.
--
-- Existing deployments were effectively single-tenant. Rows with a scope/group
-- reference inherit that bot instance; remaining rows fall back to the first
-- known/bound bot instance or docker-local.

INSERT INTO "BotInstance" ("id")
VALUES ('docker-local')
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "OwnerOtpSession" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "OwnerOnboardingBlock" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "Subowner" ADD COLUMN "botInstanceId" TEXT;
ALTER TABLE "IdentityAccessRecord" ADD COLUMN "botInstanceId" TEXT;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "OwnerOtpSession"
SET "botInstanceId" = (SELECT "id" FROM default_bot)
WHERE "botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "OwnerOnboardingBlock"
SET "botInstanceId" = (SELECT "id" FROM default_bot)
WHERE "botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "Subowner"
SET "botInstanceId" = (SELECT "id" FROM default_bot)
WHERE "botInstanceId" IS NULL;

WITH default_bot AS (
  SELECT COALESCE(
    (SELECT "id" FROM "BotInstance" WHERE "boundWid" IS NOT NULL ORDER BY "createdAt" ASC LIMIT 1),
    (SELECT "id" FROM "BotInstance" ORDER BY "createdAt" ASC LIMIT 1),
    'docker-local'
  ) AS "id"
)
UPDATE "IdentityAccessRecord" AS iar
SET "botInstanceId" = COALESCE(
  (SELECT s."botInstanceId" FROM "Scope" AS s WHERE s."id" = iar."scopeId"),
  (SELECT g."botInstanceId" FROM "GroupRegistry" AS g WHERE g."id" = iar."groupId"),
  (SELECT "id" FROM default_bot)
)
WHERE iar."botInstanceId" IS NULL;

ALTER TABLE "OwnerOtpSession" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "OwnerOnboardingBlock" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "Subowner" ALTER COLUMN "botInstanceId" SET NOT NULL;
ALTER TABLE "IdentityAccessRecord" ALTER COLUMN "botInstanceId" SET NOT NULL;

DROP INDEX IF EXISTS "OwnerOnboardingBlock_identityId_key";
DROP INDEX IF EXISTS "Subowner_identityId_key";

CREATE INDEX "OwnerOtpSession_botInstanceId_idx" ON "OwnerOtpSession"("botInstanceId");
CREATE INDEX "OwnerOtpSession_botInstanceId_requesterIdentityId_status_expiresAt_idx"
  ON "OwnerOtpSession"("botInstanceId", "requesterIdentityId", "status", "expiresAt");
CREATE INDEX "OwnerOtpSession_botInstanceId_status_expiresAt_idx"
  ON "OwnerOtpSession"("botInstanceId", "status", "expiresAt");

CREATE UNIQUE INDEX "OwnerOnboardingBlock_botInstanceId_identityId_key"
  ON "OwnerOnboardingBlock"("botInstanceId", "identityId");
CREATE INDEX "OwnerOnboardingBlock_botInstanceId_active_createdAt_idx"
  ON "OwnerOnboardingBlock"("botInstanceId", "active", "createdAt");

CREATE UNIQUE INDEX "Subowner_botInstanceId_identityId_key"
  ON "Subowner"("botInstanceId", "identityId");
CREATE INDEX "Subowner_botInstanceId_status_idx" ON "Subowner"("botInstanceId", "status");
CREATE INDEX "Subowner_botInstanceId_createdAt_idx" ON "Subowner"("botInstanceId", "createdAt");

CREATE INDEX "IdentityAccessRecord_botInstanceId_idx" ON "IdentityAccessRecord"("botInstanceId");
CREATE INDEX "IdentityAccessRecord_botInstanceId_identityId_plane_active_idx"
  ON "IdentityAccessRecord"("botInstanceId", "identityId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botInstanceId_scopeId_plane_active_idx"
  ON "IdentityAccessRecord"("botInstanceId", "scopeId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botInstanceId_groupId_plane_active_idx"
  ON "IdentityAccessRecord"("botInstanceId", "groupId", "plane", "active");
CREATE INDEX "IdentityAccessRecord_botInstanceId_sourceKind_active_idx"
  ON "IdentityAccessRecord"("botInstanceId", "sourceKind", "active");

ALTER TABLE "OwnerOtpSession" ADD CONSTRAINT "OwnerOtpSession_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OwnerOnboardingBlock" ADD CONSTRAINT "OwnerOnboardingBlock_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Subowner" ADD CONSTRAINT "Subowner_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_botInstanceId_fkey"
  FOREIGN KEY ("botInstanceId") REFERENCES "BotInstance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
