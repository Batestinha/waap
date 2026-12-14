-- 12-14 (USER: schema change). A plugin's scope id is its unit's (Bot Profiles v2), but plugin quota usage and audit
-- rows referenced the Bot Profile ("Scope"). Units made from a release-A profile kept its id, so it held until a profile
-- with its own id: the AI Assistant's quota count then failed its foreign key and the assistant could not answer.
-- Both now reference Unit. No row is lost: quota rows all name a unit (12-14: 72 units, 124 null), audit rows about a
-- Bot Profile itself keep its id in metadataJson.botProfileId.

ALTER TABLE "PluginQuotaUsage" DROP CONSTRAINT IF EXISTS "PluginQuotaUsage_scopeId_fkey";
ALTER TABLE "AuditLog" DROP CONSTRAINT IF EXISTS "AuditLog_scopeId_fkey";

-- A quota count that names no unit counts nowhere (none on 12-14).
DELETE FROM "PluginQuotaUsage" q
WHERE q."scopeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = q."scopeId");

-- An audit row about a Bot Profile that is no unit keeps the profile id in its metadata.
UPDATE "AuditLog" a
SET "metadataJson" = CASE
      WHEN a."metadataJson" IS NULL THEN jsonb_build_object('botProfileId', a."scopeId")
      WHEN jsonb_typeof(a."metadataJson") = 'object' THEN a."metadataJson" || jsonb_build_object('botProfileId', a."scopeId")
      ELSE jsonb_build_object('value', a."metadataJson", 'botProfileId', a."scopeId")
    END,
    "scopeId" = NULL
WHERE a."scopeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = a."scopeId");

-- Rows written since 12-10 kept their unit in metadataJson.unitId because it was no Bot Profile: it goes back in the column.
UPDATE "AuditLog" a
SET "scopeId" = a."metadataJson"->>'unitId'
WHERE a."scopeId" IS NULL
  AND jsonb_typeof(a."metadataJson") = 'object'
  AND EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = a."metadataJson"->>'unitId');

ALTER TABLE "PluginQuotaUsage" ADD CONSTRAINT "PluginQuotaUsage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
