-- 12-14 (USER: schema change, continued from 20261214150000_unit_scoped_quota_audit). Assistant threads, their messages
-- and flow sessions are kept under a plugin's scope id, which is its unit's, but they referenced the Bot Profile
-- ("Scope"): in a chat whose profile has its own id the AI Assistant failed AssistantThread_scopeId_fkey and could not
-- answer. All three now reference Unit. Live 12-14 every non-null scopeId in them is already a unit id (4 threads,
-- 8 messages, 165 flow sessions), so no row changes; the cleanup below only guards a database where that is not so.

ALTER TABLE "AssistantThreadMessage" DROP CONSTRAINT IF EXISTS "AssistantThreadMessage_scopeId_fkey";
ALTER TABLE "AssistantThread" DROP CONSTRAINT IF EXISTS "AssistantThread_scopeId_fkey";
ALTER TABLE "FlowSession" DROP CONSTRAINT IF EXISTS "FlowSession_scopeId_fkey";

DELETE FROM "AssistantThreadMessage" m WHERE NOT EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = m."scopeId");
DELETE FROM "AssistantThread" t WHERE NOT EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = t."scopeId");
UPDATE "FlowSession" f SET "scopeId" = NULL
WHERE f."scopeId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Unit" u WHERE u."id" = f."scopeId");

ALTER TABLE "AssistantThread" ADD CONSTRAINT "AssistantThread_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FlowSession" ADD CONSTRAINT "FlowSession_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
