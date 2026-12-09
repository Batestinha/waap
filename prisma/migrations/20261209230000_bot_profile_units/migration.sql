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
ALTER TABLE "PermissionSuspension" DROP CONSTRAINT "PermissionSuspension_scopeId_fkey";
ALTER TABLE "PermissionSuspension" ADD CONSTRAINT "PermissionSuspension_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Units stay in step with Bot Profiles and chats, however rows are written (console, plugins, scripts):
-- * until Bot Profiles v2 is on, each profile keeps a unit with its id (created, renamed and deleted with it);
-- * once v2 is on, profiles are settings only, and a chat that gets a profile while in no unit gets its own group unit.
CREATE FUNCTION "wabp_profiles_v2_on"() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT ("valueJson"->>'enabled')::boolean FROM "BotSetting" WHERE "key" = 'platform.profiles.v2'), false)
$$;

CREATE FUNCTION "wabp_profile_unit_sync"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF "wabp_profiles_v2_on"() THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    DELETE FROM "Unit" WHERE "id" = OLD."id";
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO "Unit" ("id", "kind", "name", "whatsAppAccountId", "createdAt", "updatedAt")
    VALUES (NEW."id",
            CASE WHEN NEW."kind" = 'GLOBAL' THEN 'ACCOUNT'::"UnitKind"
                 WHEN NEW."memberCollection" THEN 'COMMUNITY'::"UnitKind"
                 ELSE 'GROUP'::"UnitKind" END,
            NEW."name", NEW."whatsAppAccountId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT ("id") DO NOTHING;
  ELSE
    UPDATE "Unit" SET
      "name" = NEW."name",
      "whatsAppAccountId" = NEW."whatsAppAccountId",
      "kind" = CASE WHEN NEW."kind" = 'GLOBAL' THEN 'ACCOUNT'::"UnitKind"
                    WHEN NEW."memberCollection" THEN 'COMMUNITY'::"UnitKind"
                    ELSE 'GROUP'::"UnitKind" END,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = NEW."id";
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER "Scope_unit_sync"
AFTER INSERT OR DELETE OR UPDATE OF "name", "kind", "memberCollection", "whatsAppAccountId" ON "Scope"
FOR EACH ROW EXECUTE FUNCTION "wabp_profile_unit_sync"();

CREATE FUNCTION "wabp_chat_unit_ensure"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  chat RECORD;
  unit_id TEXT;
BEGIN
  IF NOT "wabp_profiles_v2_on"() THEN
    RETURN NULL;
  END IF;
  SELECT g."chatId", g."displayName", b."whatsAppAccountId" INTO chat
  FROM "GroupRegistry" g LEFT JOIN "RuntimeBinding" b ON b."id" = g."runtimeBindingId"
  WHERE g."id" = NEW."groupId";
  IF chat."chatId" IS NULL OR EXISTS (SELECT 1 FROM "UnitChat" WHERE "chatId" = chat."chatId") THEN
    RETURN NULL;
  END IF;
  unit_id := 'unit-' || md5('unit:' || chat."chatId");
  INSERT INTO "Unit" ("id", "kind", "name", "whatsAppAccountId", "rootChatId", "createdAt", "updatedAt")
  VALUES (unit_id, 'GROUP', COALESCE(NULLIF(chat."displayName", ''), chat."chatId"), chat."whatsAppAccountId", chat."chatId",
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  ON CONFLICT ("id") DO NOTHING;
  INSERT INTO "UnitChat" ("id", "unitId", "chatId", "origin", "createdAt", "updatedAt")
  VALUES (md5('unit-chat:' || chat."chatId"), unit_id, chat."chatId", 'DIRECT', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  ON CONFLICT ("chatId") DO NOTHING;
  RETURN NULL;
END
$$;

CREATE TRIGGER "ScopeGroup_chat_unit_ensure"
AFTER INSERT ON "ScopeGroup"
FOR EACH ROW EXECUTE FUNCTION "wabp_chat_unit_ensure"();
