CREATE TABLE "DismantledChat" (
  "chatId" TEXT PRIMARY KEY,
  "formerParentChatId" TEXT,
  "formerUnitId" TEXT, "formerRelationOwner" TEXT, "formerAttachment" JSONB,
  "runtimeBindingId" TEXT,
  "dismantledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "DismantledChat_formerUnitId_idx" ON "DismantledChat"("formerUnitId");

-- Older native-control receipts also recorded the chat that completed dismantling.
INSERT INTO "DismantledChat" ("chatId", "formerParentChatId", "formerUnitId", "formerRelationOwner", "formerAttachment", "runtimeBindingId", "dismantledAt")
SELECT DISTINCT ON (a."targetJson"->>'chatId') a."targetJson"->>'chatId', m."linkedParentChatId", u."unitId", u."derivedByPluginId", to_jsonb(u),
       a."targetJson"->>'runtimeBindingId', a."createdAt"
FROM "AuditLog" a LEFT JOIN "GroupCommunityMetadata" m ON m."groupId" = a."groupId"
LEFT JOIN "UnitChat" u ON u."chatId" = a."targetJson"->>'chatId'
WHERE (a."action" = 'group.dismantled' OR
       (a."action" = 'whatsapp.native_control.mutated' AND a."targetJson"->>'controlId' IN ('group.dismantle', 'community.dismantle')))
  AND a."targetJson"->>'chatId' IS NOT NULL
ORDER BY a."targetJson"->>'chatId', a."createdAt" DESC;

UPDATE "GroupCommunityMetadata" m SET "linkedParentChatId" = NULL
FROM "GroupRegistry" g JOIN "DismantledChat" d ON d."chatId" = g."chatId"
WHERE m."groupId" = g."id" AND m."linkedParentChatId" IS NOT NULL;
DELETE FROM "UnitChat" uc USING "DismantledChat" d, "Unit" u
WHERE uc."chatId" = d."chatId" AND uc."unitId" = u."id" AND u."kind" = 'COMMUNITY'
AND u."rootChatId" IS DISTINCT FROM uc."chatId";
