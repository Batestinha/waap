BEGIN;
-- Serialize the one-time snapshot with legacy profile edits and attachments.
LOCK TABLE "Scope", "ScopeGroup", "Unit", "UnitChat", "BotSetting" IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF NOT wabp_profiles_v2_on() THEN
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
    FROM "Scope" s
    ON CONFLICT ("id") DO NOTHING;

    -- Old profile inserts created the unit before a root group was attached.
    WITH roots AS (
      SELECT DISTINCT ON (sg."scopeId") sg."scopeId", g."chatId" FROM "ScopeGroup" sg
      JOIN "GroupRegistry" g ON g.id = sg."groupId" JOIN "GroupCommunityMetadata" m ON m."groupId" = g.id AND m."isCommunity"
      ORDER BY sg."scopeId", sg."directlyAttached" DESC, g."createdAt", g.id
    )
    UPDATE "Unit" u SET "rootChatId" = r."chatId", "updatedAt" = CURRENT_TIMESTAMP
      FROM roots r WHERE u.id = r."scopeId" AND u.kind = 'COMMUNITY' AND u."rootChatId" IS NULL;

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
    JOIN "Unit" u ON u."id" = pick."unitId"
    ON CONFLICT ("chatId") DO NOTHING;
  END IF;
END $$;

-- Pin the legacy archive's effective succession before profiles cease to represent ownership.
-- Only old applied transfers lack this fact. New transfers record it transactionally.
WITH applied AS (
  SELECT id, "fromAccountId", "fromBindingId", "toBindingId", row_number() OVER (ORDER BY "appliedAt",id) AS step
  FROM "ScopeAccountTransfer" WHERE status = 'applied' AND "appliedAt" IS NOT NULL
), succession AS (
  SELECT t.id, (SELECT count(*) FROM "Scope" s WHERE s."whatsAppAccountId" = t."fromAccountId" AND s.kind <> 'GLOBAL')
    + (SELECT count(*) FROM applied later WHERE later.step > t.step AND later."fromBindingId" = t."fromBindingId")
    - (SELECT count(*) FROM applied later WHERE later.step > t.step AND later."toBindingId" = t."fromBindingId") <= 0 AS succeeded
  FROM applied t
)
UPDATE "ScopeAccountTransfer" t SET "receiptJson" = jsonb_set(t."receiptJson", '{succeededSource}', to_jsonb(s.succeeded))
FROM succession s WHERE t.id = s.id AND jsonb_typeof(t."receiptJson") = 'object' AND NOT (t."receiptJson" ? 'succeededSource');

-- Transfer receipts predating the separation changed the profile owner. Align the corresponding legacy unit once.
WITH last_move AS (
  SELECT DISTINCT ON ("scopeId") "scopeId", "toAccountId" FROM "ScopeAccountTransfer"
  WHERE status = 'applied' AND "appliedAt" IS NOT NULL ORDER BY "scopeId", "appliedAt" DESC, id DESC
)
UPDATE "Unit" u SET "whatsAppAccountId" = m."toAccountId", "updatedAt" = CURRENT_TIMESTAMP
FROM last_move m WHERE u.id = m."scopeId" AND u.kind <> 'ACCOUNT' AND u."whatsAppAccountId" IS DISTINCT FROM m."toAccountId";

DROP TRIGGER "Scope_unit_sync" ON "Scope";
DROP FUNCTION wabp_profile_unit_sync();
CREATE OR REPLACE FUNCTION "wabp_chat_unit_ensure"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  chat RECORD;
  unit_id TEXT;
BEGIN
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

-- A database that already split profiles from units can have a previously unlinked chat.
-- Give it an independent group unit without inventing a community or overriding Governor membership.
WITH missing AS (
  SELECT DISTINCT ON (g."chatId") g."chatId", g."displayName", b."whatsAppAccountId"
  FROM "ScopeGroup" sg JOIN "GroupRegistry" g ON g.id = sg."groupId"
  JOIN "RuntimeBinding" b ON b.id = g."runtimeBindingId"
  LEFT JOIN "UnitChat" c ON c."chatId" = g."chatId" WHERE c.id IS NULL
  ORDER BY g."chatId", g."createdAt", g.id
), groups AS (
  INSERT INTO "Unit" (id,kind,name,"whatsAppAccountId","rootChatId","createdAt","updatedAt")
    SELECT 'unit-' || md5('unit:' || "chatId"), 'GROUP', "displayName", "whatsAppAccountId", "chatId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      FROM missing ON CONFLICT(id) DO NOTHING
)
INSERT INTO "UnitChat"(id,"unitId","chatId",origin,"createdAt","updatedAt")
  SELECT md5('unit-chat:' || "chatId"), 'unit-' || md5('unit:' || "chatId"), "chatId", 'DIRECT', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
  FROM missing ON CONFLICT("chatId") DO NOTHING;

DROP FUNCTION wabp_profiles_v2_on();

-- A newly linked sender needs its own account-wide authorization domain.
CREATE FUNCTION wabp_account_default_unit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "Unit"(id, kind, name, "whatsAppAccountId", "createdAt", "updatedAt")
    VALUES(NEW.id, 'ACCOUNT', NEW.name, NEW."whatsAppAccountId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER account_default_unit AFTER INSERT ON "Scope" FOR EACH ROW
  WHEN (NEW.kind = 'GLOBAL') EXECUTE FUNCTION wabp_account_default_unit();
INSERT INTO "Unit"(id, kind, name, "whatsAppAccountId", "createdAt", "updatedAt")
  SELECT id, 'ACCOUNT', name, "whatsAppAccountId", "createdAt", CURRENT_TIMESTAMP FROM "Scope" WHERE kind = 'GLOBAL'
  ON CONFLICT(id) DO NOTHING;

-- Member archive windows follow a chat's unit and its serving registry row.
-- Retain historical windows. A profile edit alone cannot close or open a member's archive.
DROP TRIGGER "WaArchiveScopeGroupInserted" ON "ScopeGroup";
DROP TRIGGER "WaArchiveScopeGroupDeleted" ON "ScopeGroup";
DROP TRIGGER "WaArchiveScopeGroupMoved" ON "ScopeGroup";
DROP FUNCTION wabp_archive_scope_group_lifecycle();
DROP TRIGGER "WaArchiveGroupEnrollmentChanged" ON "GroupRegistry";
DROP TRIGGER "WaArchiveGroupDeleted" ON "GroupRegistry";

CREATE FUNCTION wabp_archive_unit_chat_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE g RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp()
      WHERE "chatId" = OLD."chatId" AND "scopeId" = OLD."unitId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    FOR g IN SELECT id FROM "GroupRegistry" WHERE "chatId" = NEW."chatId" AND "enrollmentStatus" = 'ENROLLED' AND NOT "standsAside" LOOP
      PERFORM wabp_archive_scope_link_open(g.id, NEW."unitId", 'unit:' || NEW.id);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER archive_unit_chat_added AFTER INSERT ON "UnitChat" FOR EACH ROW EXECUTE FUNCTION wabp_archive_unit_chat_changed();
CREATE TRIGGER archive_unit_chat_removed AFTER DELETE ON "UnitChat" FOR EACH ROW EXECUTE FUNCTION wabp_archive_unit_chat_changed();
CREATE TRIGGER archive_unit_chat_moved AFTER UPDATE OF "chatId","unitId" ON "UnitChat" FOR EACH ROW
  WHEN (OLD."chatId" <> NEW."chatId" OR OLD."unitId" <> NEW."unitId") EXECUTE FUNCTION wabp_archive_unit_chat_changed();

CREATE OR REPLACE FUNCTION wabp_archive_group_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp()
      WHERE "runtimeBindingId" = OLD."runtimeBindingId" AND "chatId" = OLD."chatId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."enrollmentStatus" = 'ENROLLED' AND NOT NEW."standsAside" THEN
    SELECT "unitId" INTO owner_id FROM "UnitChat" WHERE "chatId" = NEW."chatId";
    IF owner_id IS NOT NULL THEN PERFORM wabp_archive_scope_link_open(NEW.id, owner_id, 'registry:' || NEW.id); END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER archive_registry_added AFTER INSERT ON "GroupRegistry" FOR EACH ROW EXECUTE FUNCTION wabp_archive_group_lifecycle();
CREATE TRIGGER archive_registry_removed AFTER DELETE ON "GroupRegistry" FOR EACH ROW EXECUTE FUNCTION wabp_archive_group_lifecycle();
CREATE TRIGGER archive_registry_changed AFTER UPDATE OF "enrollmentStatus","standsAside" ON "GroupRegistry" FOR EACH ROW
  WHEN (OLD."enrollmentStatus" IS DISTINCT FROM NEW."enrollmentStatus" OR OLD."standsAside" IS DISTINCT FROM NEW."standsAside")
  EXECUTE FUNCTION wabp_archive_group_lifecycle();
UPDATE "WaChatArchiveScopeLink" w SET "validUntil" = CURRENT_TIMESTAMP
  WHERE w."validUntil" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "UnitChat" c JOIN "GroupRegistry" g ON g."chatId" = c."chatId"
    WHERE c."unitId" = w."scopeId" AND c."chatId" = w."chatId" AND g."runtimeBindingId" = w."runtimeBindingId"
      AND g."enrollmentStatus" = 'ENROLLED' AND NOT g."standsAside");
SELECT wabp_archive_scope_link_open(g.id, c."unitId", 'profile-cutover:' || c.id)
  FROM "UnitChat" c JOIN "GroupRegistry" g ON c."chatId" = g."chatId"
  WHERE g."enrollmentStatus" = 'ENROLLED' AND NOT g."standsAside"
    AND NOT EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" w WHERE w."scopeId" = c."unitId"
      AND w."chatId" = c."chatId" AND w."runtimeBindingId" = g."runtimeBindingId" AND w."validUntil" IS NULL);

-- Readers from the previous release need an enabled marker during the rolling bot restart.
INSERT INTO "BotSetting"(key, "valueJson", description, "createdAt", "updatedAt")
  VALUES('platform.profiles.v2','{"enabled":true}', 'Rolling upgrade compatibility', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  ON CONFLICT(key) DO UPDATE SET "valueJson" = EXCLUDED."valueJson", "updatedAt" = CURRENT_TIMESTAMP
  WHERE "BotSetting"."valueJson"->'enabled' IS DISTINCT FROM 'true'::jsonb;
CREATE FUNCTION wabp_fence_profile_mode() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Shared profiles are permanent';
END $$;
CREATE TRIGGER fence_profile_mode_update BEFORE UPDATE ON "BotSetting" FOR EACH ROW
  WHEN (OLD.key = 'platform.profiles.v2' AND (NEW.key <> OLD.key OR NEW."valueJson"->'enabled' IS DISTINCT FROM 'true'::jsonb))
  EXECUTE FUNCTION wabp_fence_profile_mode();
CREATE TRIGGER fence_profile_mode_delete BEFORE DELETE ON "BotSetting" FOR EACH ROW
  WHEN (OLD.key = 'platform.profiles.v2') EXECUTE FUNCTION wabp_fence_profile_mode();

COMMIT;
