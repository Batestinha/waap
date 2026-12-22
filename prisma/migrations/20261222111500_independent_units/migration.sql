BEGIN;
SET LOCAL lock_timeout='4s';
SELECT pg_advisory_xact_lock(hashtext('runtime.crews.v1'));
-- Rename in place to preserve every existing owner, index and enum reference.
ALTER TYPE "UnitKind" RENAME VALUE 'ACCOUNT' TO 'BOT';
ALTER TYPE "UnitKind" ADD VALUE 'SERVICE';
ALTER TYPE "UnitKind" ADD VALUE 'SHARED';
ALTER TABLE "Unit" DROP CONSTRAINT "Unit_ownerIdentityId_key", DROP CONSTRAINT personal_owner,
  ADD CONSTRAINT personal_owner CHECK (
    (kind='PERSONAL' AND nullif("ownerIdentityId",'') IS NOT NULL AND "ownerBotId" IS NULL)
    OR (kind<>'PERSONAL' AND "ownerIdentityId" IS NULL));
-- CreateEnum
CREATE TYPE "UnitState" AS ENUM ('DRAFT', 'ACTIVE', 'SUSPENDED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "UnitAdmission" AS ENUM ('PRIVATE', 'OPEN', 'REGISTER', 'APPROVAL', 'VERIFIED', 'ENQUIRY');

-- CreateEnum
CREATE TYPE "UnitAccess" AS ENUM ('REQUESTED', 'INVITED', 'REGISTERED', 'APPROVED', 'VERIFIED', 'BLOCKED');

-- AlterTable
ALTER TABLE "UnitAuthority"
ADD COLUMN     "admission" "UnitAdmission" NOT NULL DEFAULT 'PRIVATE',
ADD COLUMN     "endsAt" TIMESTAMP(3),
ADD COLUMN     "enquiryReply" TEXT,
ADD COLUMN     "startsAt" TIMESTAMP(3),
ADD COLUMN     "state" "UnitState" NOT NULL DEFAULT 'ACTIVE';

-- CreateTable
CREATE TABLE "UnitGrant" (
    "unitId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "access" "UnitAccess" NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UnitGrant_pkey" PRIMARY KEY ("unitId","identityId")
);

-- CreateTable
CREATE TABLE "UnitAudience" (
    "unitId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,

    CONSTRAINT "UnitAudience_pkey" PRIMARY KEY ("unitId","sourceId")
);

-- CreateTable
CREATE TABLE "UnitChannel" (
    "unitId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,

    CONSTRAINT "UnitChannel_pkey" PRIMARY KEY ("unitId","chatId")
);

-- CreateIndex
CREATE INDEX "UnitGrant_identityId_idx" ON "UnitGrant"("identityId");

-- CreateIndex
CREATE INDEX "UnitAudience_sourceId_idx" ON "UnitAudience"("sourceId");

-- CreateIndex
CREATE INDEX "UnitChannel_chatId_idx" ON "UnitChannel"("chatId");

-- CreateIndex
CREATE INDEX "Unit_ownerIdentityId_idx" ON "Unit"("ownerIdentityId");

-- AddForeignKey
ALTER TABLE "UnitGrant" ADD CONSTRAINT "UnitGrant_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "UnitAuthority"("unitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitGrant" ADD CONSTRAINT "UnitGrant_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAudience" ADD CONSTRAINT "UnitAudience_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "UnitAuthority"("unitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitAudience" ADD CONSTRAINT "UnitAudience_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "UnitAuthority"("unitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitChannel" ADD CONSTRAINT "UnitChannel_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "UnitAuthority"("unitId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnitChannel" ADD CONSTRAINT "UnitChannel_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "UnitChat"("chatId") ON DELETE CASCADE ON UPDATE CASCADE;


UPDATE "UnitAuthority" SET admission='OPEN' WHERE "acceptStrangers";
ALTER TABLE "UnitAuthority" DROP COLUMN "acceptStrangers",
  ADD CONSTRAINT contact_name_required CHECK (admission='PRIVATE' OR nullif(btrim("publicName"),'') IS NOT NULL),
  ADD CONSTRAINT enquiry_required CHECK (admission<>'ENQUIRY' OR nullif(btrim("enquiryReply"),'') IS NOT NULL),
  ADD CONSTRAINT valid_window CHECK ("endsAt" IS NULL OR "startsAt" IS NULL OR "endsAt">"startsAt");
CREATE UNIQUE INDEX unit_unique_contact ON "UnitAuthority"(lower(btrim("publicName"))) WHERE admission<>'PRIVATE';
ALTER TABLE "UnitAudience" ADD CHECK ("unitId"<>"sourceId");

-- Limit audience sharing and explicit extra channels to independent units.
CREATE FUNCTION waap_check_unit_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM "Unit" WHERE id=NEW."unitId" AND kind::text IN ('SHARED','SERVICE'))
    THEN RAISE EXCEPTION 'Choose a shared unit or service'; END IF;
  IF TG_TABLE_NAME='UnitAudience' THEN
    IF EXISTS (SELECT FROM "Unit" WHERE id=NEW."sourceId" AND kind IN ('BOT','PERSONAL'))
      THEN RAISE EXCEPTION 'Private ownership cannot be shared'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER audience_guard BEFORE INSERT OR UPDATE ON "UnitAudience" FOR EACH ROW EXECUTE FUNCTION waap_check_unit_link();
CREATE TRIGGER channel_guard BEFORE INSERT OR UPDATE ON "UnitChannel" FOR EACH ROW EXECUTE FUNCTION waap_check_unit_link();
CREATE TRIGGER grant_guard BEFORE INSERT OR UPDATE ON "UnitGrant" FOR EACH ROW EXECUTE FUNCTION waap_check_unit_link();

CREATE OR REPLACE FUNCTION public.wabp_account_default_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO "Unit"(id, kind, name, "whatsAppAccountId", "createdAt", "updatedAt")
    VALUES(NEW.id, 'BOT', NEW.name, NEW."whatsAppAccountId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO NOTHING;
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION waap_project_unit(uid text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  owner "UnitAuthority"%ROWTYPE;
  u "Unit"%ROWTYPE;
  sender waap_serving%ROWTYPE;
  g record;
  keep text;
  obsolete text[];
  route text;
BEGIN
  SELECT * INTO owner FROM "UnitAuthority" WHERE "unitId"=uid FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO STRICT u FROM "Unit" WHERE id=uid;
  SELECT * INTO sender FROM waap_serving WHERE "unitId"=uid LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reassign the unit before removing its last bot.'; END IF;
  IF EXISTS (SELECT FROM "UnitSpecialist" WHERE "unitId"=uid AND "profileId"=owner."defaultProfileId")
    OR EXISTS (SELECT FROM "UnitProfile" p WHERE p."unitId"=uid AND p.retired AND
       (p."profileId"=owner."defaultProfileId" OR EXISTS
         (SELECT FROM "UnitSpecialist" s WHERE s."profileId"=p."profileId")))
    THEN RAISE EXCEPTION 'Choose distinct, active unit profiles'; END IF;
  IF u.kind='BOT' THEN
    IF owner."soloBotId" IS NULL OR owner."soloBotId" IS DISTINCT FROM u."ownerBotId"
      THEN RAISE EXCEPTION 'A bot unit stays with its bot'; END IF;
    INSERT INTO "BotRoute" ("botId",surface,"profileId") VALUES (sender."botId",'bot',sender.profile)
      ON CONFLICT ("botId",surface) DO NOTHING;
    UPDATE "BotRoute" SET "profileId"=sender.profile, "inheritedCrewId"=NULL, "ordinarySelfPlugins"='{}'
      WHERE "botId"=sender."botId" AND surface IN ('bot','self') AND "profileId"<>sender.profile;
  ELSIF u.kind='PERSONAL' THEN
    -- Remove only links belonging to this unit. A person may have other units
    -- and a binding-wide opt-out must survive every handover.
    DELETE FROM "PrivateChatProfile" p USING "UnitProfile" up
      WHERE up."unitId"=uid AND p."botProfileId"=up."profileId"
        AND (p."identityId"<>u."ownerIdentityId" OR owner.state<>'ACTIVE' OR
          NOT EXISTS (SELECT FROM waap_serving s WHERE s."unitId"=uid AND s.binding=p."runtimeBindingId" AND s.profile=p."botProfileId"));
    INSERT INTO "PrivateChatProfile" (id,"identityId","runtimeBindingId","botProfileId")
      SELECT gen_random_uuid()::text,u."ownerIdentityId",s.binding,s.profile FROM waap_serving s
      WHERE s."unitId"=uid AND owner.state='ACTIVE' AND NOT EXISTS (SELECT FROM "PrivateChatProfile" p
        WHERE p."runtimeBindingId"=s.binding AND p."identityId"=u."ownerIdentityId"
          AND (p."botProfileId" IS NULL OR p."botProfileId"=s.profile));
  ELSIF u.kind IN ('GROUP','COMMUNITY') THEN
    FOR g IN
      SELECT r.id, s.profile FROM "UnitChat" c
      JOIN "GroupRegistry" r USING ("chatId")
      LEFT JOIN waap_serving s ON s."unitId"=uid AND s.binding=r."runtimeBindingId" AND NOT r."standsAside"
      WHERE c."unitId"=uid AND r."enrollmentStatus"='ENROLLED' AND r."whatsAppDeparture" IS NULL
        AND NOT EXISTS (SELECT FROM "DismantledChat" d WHERE d."chatId"=r."chatId")
    LOOP
      keep:=NULL;
      IF g.profile IS NOT NULL THEN
        SELECT id INTO keep FROM "ChatProfile" WHERE "groupId"=g.id
          ORDER BY ("botProfileId"=g.profile) DESC,id LIMIT 1;
        IF keep IS NULL THEN
          keep:=gen_random_uuid()::text;
          INSERT INTO "ChatProfile" (id,"groupId","botProfileId") VALUES (keep,g.id,g.profile);
        ELSE
          UPDATE "ChatProfile" SET "botProfileId"=g.profile WHERE id=keep AND "botProfileId"<>g.profile;
        END IF;
      END IF;
      SELECT array_agg(id) INTO obsolete FROM "ChatProfile" WHERE "groupId"=g.id AND id IS DISTINCT FROM keep;
      IF obsolete IS NOT NULL THEN
        IF EXISTS (SELECT FROM "AssistantPersonalityRoom" WHERE "chatProfileId"=ANY(obsolete))
          THEN RAISE EXCEPTION 'Review historical voice rooms before detaching this bot.'; END IF;
        DELETE FROM "ChatProfile" WHERE id=ANY(obsolete);
      END IF;
    END LOOP;
    route:=coalesce(owner."crewId",sender.binding);
    FOR g IN
      SELECT DISTINCT ON (a."targetId") a.id,a."targetId" FROM "OperationalAssignment" a
      JOIN "UnitChat" c ON c."chatId"=a."targetId" WHERE c."unitId"=uid
        AND a."targetKind" IN ('group','community')
        AND EXISTS (SELECT FROM "OperationalAssignment" x WHERE x."targetId"=a."targetId" AND x.active)
      ORDER BY a."targetId",(a."profileId"=owner."defaultProfileId") DESC,a.active DESC,a.id
    LOOP
      UPDATE "OperationalAssignment" SET active=false,revision=revision+1,"updatedAt"=now()
        WHERE active AND "targetId"=g."targetId" AND id<>g.id;
      UPDATE "OperationalAssignment" SET active=true,"profileId"=owner."defaultProfileId",
        "routeKind"=CASE WHEN owner."crewId" IS NULL THEN 'solo' ELSE 'crew' END,
        "routeId"=route,revision=revision+1,"updatedAt"=now()
        WHERE id=g.id AND (NOT active OR "profileId"<>owner."defaultProfileId" OR "routeId"<>route
          OR ("routeKind"='crew')<>(owner."crewId" IS NOT NULL));
    END LOOP;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION waap_refresh_links() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  row_data jsonb;
  uid text;
BEGIN
  FOR row_data IN SELECT DISTINCT d FROM unnest(ARRAY[to_jsonb(OLD),to_jsonb(NEW)]) d WHERE d IS NOT NULL
  LOOP
    CASE TG_TABLE_NAME
    WHEN 'UnitAuthority','UnitProfile','UnitSpecialist','UnitChat' THEN
      PERFORM waap_project_unit(row_data->>'unitId');
    WHEN 'Unit' THEN
      PERFORM waap_project_unit(row_data->>'id');
    WHEN 'CrewMembership' THEN
      FOR uid IN SELECT "unitId" FROM "UnitAuthority" WHERE "crewId"=row_data->>'crewId' ORDER BY 1
      LOOP PERFORM waap_project_unit(uid); END LOOP;
    WHEN 'Bot' THEN
      FOR uid IN SELECT "unitId" FROM waap_serving WHERE "botId"=row_data->>'id' ORDER BY 1
      LOOP PERFORM waap_project_unit(uid); END LOOP;
    WHEN 'BotRoute' THEN
      PERFORM waap_project_unit(id) FROM "Unit" WHERE kind='BOT' AND "ownerBotId"=row_data->>'botId';
    WHEN 'PrivateChatProfile' THEN
      PERFORM waap_project_unit(id) FROM "Unit" WHERE "ownerIdentityId"=row_data->>'identityId';
    WHEN 'ChatProfile' THEN
      PERFORM waap_project_unit(c."unitId") FROM "GroupRegistry" r JOIN "UnitChat" c USING ("chatId")
        WHERE r.id=row_data->>'groupId';
    WHEN 'OperationalAssignment','GroupRegistry','DismantledChat' THEN
      PERFORM waap_project_unit("unitId") FROM "UnitChat" WHERE "chatId"=coalesce(row_data->>'chatId',row_data->>'targetId');
    END CASE;
  END LOOP;
  RETURN NULL;
END $$;
COMMIT;
