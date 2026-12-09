-- Bot Profiles release B, step 1: units (community / group / account) own what Bot Profiles used to own besides
-- settings: roles, permission overrides, access records and restrictions (and, in plugins, data keyed by scope_id).
-- Every existing Bot Profile ("Scope") gets a unit WITH THE SAME ID, so stored scope ids, archive links and
-- workspace=scope: links keep pointing at the same thing. Behaviour does not change until Bot Profiles v2 is on.

CREATE TYPE "UnitKind" AS ENUM ('ACCOUNT', 'COMMUNITY', 'GROUP');
CREATE TYPE "UnitChatOrigin" AS ENUM ('ROOT', 'GOVERNOR_DERIVED', 'GOVERNOR_ADOPTED', 'DIRECT');

CREATE TABLE "Unit" (
  "id" TEXT NOT NULL,
  "kind" "UnitKind" NOT NULL,
  "name" TEXT NOT NULL,
  "whatsAppAccountId" TEXT,
  "rootChatId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Unit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Unit_whatsAppAccountId_kind_idx" ON "Unit"("whatsAppAccountId", "kind");
CREATE INDEX "Unit_rootChatId_idx" ON "Unit"("rootChatId");
ALTER TABLE "Unit" ADD CONSTRAINT "Unit_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "UnitChat" (
  "id" TEXT NOT NULL,
  "unitId" TEXT NOT NULL,
  "chatId" TEXT NOT NULL,
  "origin" "UnitChatOrigin" NOT NULL,
  "derivedByPluginId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "UnitChat_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UnitChat_chatId_key" ON "UnitChat"("chatId");
CREATE INDEX "UnitChat_unitId_idx" ON "UnitChat"("unitId");
ALTER TABLE "UnitChat" ADD CONSTRAINT "UnitChat_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PrivateChatProfile" (
  "id" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "identityId" TEXT NOT NULL,
  "botProfileId" TEXT,
  "origin" TEXT NOT NULL DEFAULT 'DIRECT',
  "createdByIdentityId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PrivateChatProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PrivateChatProfile_runtimeBindingId_identityId_botProfileId_key" ON "PrivateChatProfile"("runtimeBindingId", "identityId", "botProfileId");
-- At most one "does not act" row per (bot, person); NULLs are distinct in the index above.
CREATE UNIQUE INDEX "PrivateChatProfile_stands_aside_key" ON "PrivateChatProfile"("runtimeBindingId", "identityId") WHERE "botProfileId" IS NULL;
CREATE INDEX "PrivateChatProfile_botProfileId_idx" ON "PrivateChatProfile"("botProfileId");
CREATE INDEX "PrivateChatProfile_identityId_idx" ON "PrivateChatProfile"("identityId");
ALTER TABLE "PrivateChatProfile" ADD CONSTRAINT "PrivateChatProfile_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrivateChatProfile" ADD CONSTRAINT "PrivateChatProfile_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrivateChatProfile" ADD CONSTRAINT "PrivateChatProfile_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PrivateContextChoice" (
  "id" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "identityId" TEXT NOT NULL,
  "pluginId" TEXT NOT NULL DEFAULT '',
  "unitId" TEXT,
  "botProfileId" TEXT NOT NULL,
  "chosenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PrivateContextChoice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PrivateContextChoice_runtimeBindingId_identityId_pluginId_key" ON "PrivateContextChoice"("runtimeBindingId", "identityId", "pluginId");
CREATE INDEX "PrivateContextChoice_expiresAt_idx" ON "PrivateContextChoice"("expiresAt");
ALTER TABLE "PrivateContextChoice" ADD CONSTRAINT "PrivateContextChoice_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrivateContextChoice" ADD CONSTRAINT "PrivateContextChoice_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrivateContextChoice" ADD CONSTRAINT "PrivateContextChoice_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrivateContextChoice" ADD CONSTRAINT "PrivateContextChoice_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CrewWorkClaim" (
  "id" TEXT NOT NULL,
  "crewId" TEXT NOT NULL,
  "workKey" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "rank" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'CLAIMED',
  "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "doneAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrewWorkClaim_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CrewWorkClaim_crewId_workKey_key" ON "CrewWorkClaim"("crewId", "workKey");
CREATE INDEX "CrewWorkClaim_expiresAt_idx" ON "CrewWorkClaim"("expiresAt");
CREATE INDEX "CrewWorkClaim_runtimeBindingId_state_idx" ON "CrewWorkClaim"("runtimeBindingId", "state");
ALTER TABLE "CrewWorkClaim" ADD CONSTRAINT "CrewWorkClaim_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "GroupRegistry" ADD COLUMN "standsAside" BOOLEAN NOT NULL DEFAULT false;

-- Units from Bot Profiles (same ids). Member collections are communities; their root is the WhatsApp community
-- parent among their chats.
INSERT INTO "Unit" ("id", "kind", "name", "whatsAppAccountId", "rootChatId", "createdAt", "updatedAt")
SELECT s."id",
       CASE WHEN s."kind" = 'GLOBAL' THEN 'ACCOUNT'::"UnitKind"
            WHEN s."memberCollection" THEN 'COMMUNITY'::"UnitKind"
            ELSE 'GROUP'::"UnitKind" END,
       s."name", s."whatsAppAccountId",
       CASE WHEN s."memberCollection" AND s."kind" <> 'GLOBAL' THEN (
         SELECT g."chatId" FROM "ScopeGroup" sg
         JOIN "GroupRegistry" g ON g."id" = sg."groupId"
         JOIN "GroupCommunityMetadata" m ON m."groupId" = g."id"
         WHERE sg."scopeId" = s."id" AND m."isCommunity" IS TRUE
         ORDER BY sg."directlyAttached" DESC, g."createdAt" LIMIT 1) END,
       s."createdAt", CURRENT_TIMESTAMP
FROM "Scope" s;

-- Each chat joins one unit: communities first, then the oldest profile link.
INSERT INTO "UnitChat" ("id", "unitId", "chatId", "origin", "derivedByPluginId", "createdAt", "updatedAt")
SELECT md5('unit-chat:' || pick."chatId"), pick."unitId", pick."chatId",
       CASE WHEN u."kind" <> 'COMMUNITY' THEN 'DIRECT'::"UnitChatOrigin"
            WHEN pick."chatId" = u."rootChatId" THEN 'ROOT'::"UnitChatOrigin"
            WHEN pick."linkedParentChatId" IS NOT NULL AND pick."linkedParentChatId" = u."rootChatId" THEN 'GOVERNOR_DERIVED'::"UnitChatOrigin"
            ELSE 'GOVERNOR_ADOPTED'::"UnitChatOrigin" END,
       CASE WHEN u."kind" = 'COMMUNITY' AND pick."chatId" IS DISTINCT FROM u."rootChatId" THEN pick."derivedByPluginId" END,
       pick."linkedAt", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (g."chatId") g."chatId", sg."scopeId" AS "unitId", m."linkedParentChatId",
         sg."derivedByPluginId", COALESCE(sg."derivedAt", g."createdAt") AS "linkedAt"
  FROM "ScopeGroup" sg
  JOIN "Scope" s ON s."id" = sg."scopeId" AND s."kind" <> 'GLOBAL'
  JOIN "GroupRegistry" g ON g."id" = sg."groupId"
  LEFT JOIN "GroupCommunityMetadata" m ON m."groupId" = g."id"
  ORDER BY g."chatId", s."memberCollection" DESC, s."createdAt", sg."id"
) pick
JOIN "Unit" u ON u."id" = pick."unitId";

-- Roles, overrides, access records and restrictions now belong to units (same ids, same delete behaviour).
ALTER TABLE "RoleAssignment" DROP CONSTRAINT "RoleAssignment_scopeId_fkey";
ALTER TABLE "RoleAssignment" ADD CONSTRAINT "RoleAssignment_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PermissionOverride" DROP CONSTRAINT "PermissionOverride_scopeId_fkey";
ALTER TABLE "PermissionOverride" ADD CONSTRAINT "PermissionOverride_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "IdentityAccessRecord" DROP CONSTRAINT "IdentityAccessRecord_scopeId_fkey";
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AccessRestriction" DROP CONSTRAINT "AccessRestriction_scopeId_fkey";
ALTER TABLE "AccessRestriction" ADD CONSTRAINT "AccessRestriction_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;
