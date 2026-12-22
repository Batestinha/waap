BEGIN;
SET LOCAL lock_timeout = '4s';
SELECT pg_advisory_xact_lock(hashtext('runtime.crews.v1'));

-- Replace cascade edges in one transaction. The old FK already proves the
-- same key coverage, so avoid scanning the message archive under this lock.
ALTER TABLE "WaMessage" DROP CONSTRAINT "WaMessage_runtimeBindingId_fkey",
  ADD CONSTRAINT "WaMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
  REFERENCES "RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID;
ALTER TABLE "RuntimeBinding" DROP CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey",
  ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId")
  REFERENCES "WhatsAppSession"(id) ON UPDATE CASCADE ON DELETE RESTRICT;
ALTER TABLE "Bot" ADD CONSTRAINT "Bot_binding_fkey" FOREIGN KEY ("whatsAppAccountId")
  REFERENCES "RuntimeBinding"("whatsAppAccountId") ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE "Unit" ADD COLUMN "ownerIdentityId" text UNIQUE,
  ADD FOREIGN KEY ("ownerIdentityId") REFERENCES "WaIdentity"(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
UPDATE "Unit" SET "ownerIdentityId" = substr(id, length('direct:person:') + 1) WHERE kind = 'PERSONAL';
ALTER TABLE "Unit" ADD CONSTRAINT personal_owner CHECK (
  (kind = 'PERSONAL' AND "ownerIdentityId" IS NOT NULL AND "ownerIdentityId" <> ''
    AND id = 'direct:person:' || "ownerIdentityId" AND "ownerBotId" IS NULL)
  OR (kind <> 'PERSONAL' AND "ownerIdentityId" IS NULL));

-- A version or installation can disappear while a plugin's data survives.
CREATE TABLE "PluginNamespace" (id text PRIMARY KEY);
INSERT INTO "PluginNamespace" VALUES ('$private'), ('$prompt'), ('$account-delivery');
INSERT INTO "PluginNamespace"
  SELECT "pluginId" FROM "PluginDefinition" UNION SELECT "pluginId" FROM "PluginInstallation"
  UNION SELECT "pluginId" FROM "PluginInstance" ON CONFLICT DO NOTHING;
CREATE FUNCTION waap_register_plugin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "PluginNamespace" VALUES (NEW."pluginId") ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER register_plugin BEFORE INSERT OR UPDATE OF "pluginId" ON "PluginDefinition"
  FOR EACH ROW EXECUTE FUNCTION waap_register_plugin();
CREATE TRIGGER register_plugin BEFORE INSERT OR UPDATE OF "pluginId" ON "PluginInstallation"
  FOR EACH ROW EXECUTE FUNCTION waap_register_plugin();
CREATE TRIGGER register_plugin BEFORE INSERT OR UPDATE OF "pluginId" ON "PluginInstance"
  FOR EACH ROW EXECUTE FUNCTION waap_register_plugin();
ALTER TABLE "BotPluginRecord"
  ADD FOREIGN KEY ("unitId") REFERENCES "Unit"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD FOREIGN KEY ("botId") REFERENCES "Bot"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD FOREIGN KEY ("pluginId") REFERENCES "PluginNamespace"(id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PluginDataRecord"
  ADD FOREIGN KEY ("unitId") REFERENCES "Unit"(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD FOREIGN KEY ("pluginId") REFERENCES "PluginNamespace"(id) ON DELETE RESTRICT ON UPDATE CASCADE;

-- Import only a fully reconciled roster. Never guess which of two
-- conflicting memberships is entitled to serve a unit.
LOCK TABLE "BotSetting", "CrewIdentity", "CrewMembership" IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE roster_import ON COMMIT DROP AS
  SELECT c->>'id' AS id, c, ord::int AS position
  FROM "BotSetting", jsonb_array_elements("valueJson"->'crews') WITH ORDINALITY AS crews(c,ord)
  WHERE key='runtime.crews.v1';
ALTER TABLE roster_import ADD PRIMARY KEY (id);
CREATE TEMP TABLE member_import ON COMMIT DROP AS
  SELECT i.id AS "crewId", b.id AS "botId", ord::int-1 AS position, member
  FROM roster_import i CROSS JOIN LATERAL jsonb_array_elements(
    jsonb_build_array(jsonb_build_object('bindingId', c->>'employerBindingId',
      'addedAt', c->>'createdAt', 'addedBy', c->>'createdBy')) || coalesce(c->'workers','[]'))
    WITH ORDINALITY AS workers(member,ord)
  LEFT JOIN "RuntimeBinding" r ON r.id=member->>'bindingId'
  LEFT JOIN "Bot" b ON b."whatsAppAccountId"=r."whatsAppAccountId";
ALTER TABLE member_import ADD PRIMARY KEY ("crewId","botId");
DO $$
BEGIN
  IF EXISTS (SELECT FROM "BotSetting" WHERE key='runtime.crews.v1' AND
    (jsonb_typeof("valueJson"->'crews') IS DISTINCT FROM 'array' OR "valueJson"->>'version' IS DISTINCT FROM '1'))
    OR EXISTS (SELECT FROM roster_import WHERE jsonb_typeof(c->'workers') IS DISTINCT FROM 'array')
    OR EXISTS (SELECT FROM "CrewMembership" FULL JOIN member_import USING ("crewId","botId")
       WHERE member_import.position IS NULL OR "CrewMembership"."botId" IS NULL)
    THEN RAISE EXCEPTION 'Reconcile crew membership and sender bindings before upgrade'; END IF;
END $$;
-- Empty identities left by disbanded crews cannot own units (FK).
DELETE FROM "CrewIdentity" c WHERE NOT EXISTS (SELECT FROM roster_import i WHERE i.id=c.id);
ALTER TABLE "CrewIdentity" ADD COLUMN position integer, ADD COLUMN name text,
  ADD COLUMN "createdAt" text, ADD COLUMN "createdBy" text,
  ADD COLUMN "startingDefault" jsonb, ADD COLUMN "sharedData" jsonb;
UPDATE "CrewIdentity" d SET position=i.position, name=c->>'name',
  "createdAt"=coalesce(c->>'createdAt',''), "createdBy"=coalesce(c->>'createdBy',''),
  "startingDefault"=c->'startingDefault', "sharedData"=c->'sharedData'
FROM roster_import i WHERE i.id=d.id;
ALTER TABLE "CrewIdentity" ALTER position SET NOT NULL, ALTER "createdAt" SET NOT NULL,
  ALTER "createdBy" SET NOT NULL;
ALTER TABLE "CrewMembership" ADD COLUMN position integer, ADD COLUMN duties text[] NOT NULL DEFAULT '{}',
  ADD COLUMN "addedAt" text, ADD COLUMN "addedBy" text;
UPDATE "CrewMembership" m SET position=i.position,
  duties=ARRAY(SELECT jsonb_array_elements_text(member->'duties')),
  "addedAt"=coalesce(member->>'addedAt',''), "addedBy"=coalesce(member->>'addedBy','')
FROM member_import i WHERE i."crewId"=m."crewId" AND i."botId"=m."botId";
ALTER TABLE "CrewMembership" ALTER position SET NOT NULL, ALTER "addedAt" SET NOT NULL,
  ALTER "addedBy" SET NOT NULL, ADD CHECK (position >= 0 AND duties <@ ARRAY['standby','privateMessages']
    AND (position > 0 OR cardinality(duties)=0)),
  ADD UNIQUE ("crewId",position) DEFERRABLE INITIALLY DEFERRED;
-- Exactly one employer per crew, even across promotions or bulk edits.
-- The FK target must be non-deferrable. Validate the employer at commit instead
-- so a transaction may swap positions without a temporary sentinel.
CREATE FUNCTION waap_check_employer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid text;
BEGIN
  IF TG_TABLE_NAME='CrewIdentity' THEN cid:=NEW.id; ELSE cid:=OLD."crewId"; END IF;
  IF EXISTS (SELECT FROM "CrewIdentity" WHERE id=cid) AND
     NOT EXISTS (SELECT FROM "CrewMembership" WHERE "crewId"=cid AND position=0)
  THEN RAISE EXCEPTION 'A crew needs an employer'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_employer AFTER INSERT OR UPDATE ON "CrewIdentity"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_check_employer();
CREATE CONSTRAINT TRIGGER require_employer AFTER DELETE OR UPDATE ON "CrewMembership"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_check_employer();

-- The transport API and historical statistics still speak in binding IDs.
-- A single query takes a consistent snapshot, including during sender replacement.
CREATE VIEW "CrewRoster" AS
WITH members AS (
  SELECT m.*, b.id AS binding FROM "CrewMembership" m
    JOIN "Bot" b1 ON b1.id=m."botId"
    JOIN "RuntimeBinding" b ON b."whatsAppAccountId"=b1."whatsAppAccountId"
)
SELECT 'runtime.crews.v1'::text AS key, jsonb_build_object('version',1,'crews',
  coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'createdAt',c."createdAt",'createdBy',c."createdBy",
    'startingDefault',c."startingDefault",'sharedData',c."sharedData",'employerBindingId',e.binding,
    'workers',coalesce((SELECT jsonb_agg(jsonb_build_object('bindingId',w.binding,'duties',w.duties,
      'addedAt',w."addedAt",'addedBy',w."addedBy") ORDER BY w.position)
      FROM members w WHERE w."crewId"=c.id AND w.position>0),'[]'))
    ORDER BY c.position,c.id),'[]')) AS "valueJson"
FROM "CrewIdentity" c JOIN members e ON e."crewId"=c.id AND e.position=0;

DELETE FROM "BotSetting" WHERE key='runtime.crews.v1';
ALTER TABLE "BotSetting" ADD CHECK (key <> 'runtime.crews.v1');
SELECT wabp_stats_save_policy(key,"valueJson",clock_timestamp() AT TIME ZONE 'UTC') FROM "CrewRoster";
CREATE FUNCTION waap_roster_statistics() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM wabp_stats_save_policy(key,"valueJson",clock_timestamp() AT TIME ZONE 'UTC') FROM "CrewRoster";
  RETURN NULL;
END $$;
CREATE TRIGGER roster_history AFTER INSERT OR DELETE OR UPDATE OF "botId","crewId",position ON "CrewMembership"
  FOR EACH STATEMENT EXECUTE FUNCTION waap_roster_statistics();
CREATE TRIGGER sender_history AFTER UPDATE OF "whatsAppAccountId" ON "Bot"
  FOR EACH ROW WHEN (OLD."whatsAppAccountId"<>NEW."whatsAppAccountId") EXECUTE FUNCTION waap_roster_statistics();

-- The ledger is permanent. Only active rows participate in routing.
-- Park unresolved legacy choices without changing their IDs or reassigning work.
CREATE TEMP TABLE stale_assignment ON COMMIT DROP AS
  SELECT a.id FROM "OperationalAssignment" a WHERE active AND (
    NOT EXISTS (SELECT FROM "BotProfile" WHERE id=a."profileId") OR
    NOT EXISTS (SELECT FROM "UnitChat" WHERE "chatId"=a."targetId") OR
    (a."routeKind"='crew' AND NOT EXISTS (SELECT FROM "CrewIdentity" WHERE id=a."routeId")) OR
    (a."routeKind"='solo' AND NOT EXISTS (SELECT FROM "RuntimeBinding" WHERE id=a."routeId")));
DO $$
BEGIN
  IF EXISTS (SELECT FROM stale_assignment a JOIN "OperationalWork" w ON w."assignmentId"=a.id
             WHERE w.state NOT IN ('DONE','EXPIRED'))
  THEN RAISE EXCEPTION 'Reconcile outstanding work on orphan routes before continuing'; END IF;
END $$;
UPDATE "OperationalAssignment" SET active=false, revision=revision+1, "updatedAt"=now()
  WHERE id IN (SELECT id FROM stale_assignment);
ALTER TABLE "OperationalAssignment"
  ADD COLUMN "activeProfile" text GENERATED ALWAYS AS (CASE WHEN active THEN "profileId" END) STORED
    REFERENCES "BotProfile"(id) ON DELETE RESTRICT,
  ADD COLUMN "activeChat" text GENERATED ALWAYS AS (CASE WHEN active THEN "targetId" END) STORED
    REFERENCES "UnitChat"("chatId") DEFERRABLE INITIALLY DEFERRED,
  ADD COLUMN "activeCrew" text GENERATED ALWAYS AS (CASE WHEN active AND "routeKind"='crew' THEN "routeId" END) STORED
    REFERENCES "CrewIdentity"(id) DEFERRABLE INITIALLY DEFERRED,
  ADD COLUMN "activeBinding" text GENERATED ALWAYS AS (CASE WHEN active AND "routeKind"='solo' THEN "routeId" END) STORED
    REFERENCES "RuntimeBinding"(id) ON DELETE RESTRICT;

-- Bind a specialist to both the responsible party and the serving bot.
-- Composite FKs protect reverse edits and concurrent membership removal.
ALTER TABLE "UnitAuthority" ADD UNIQUE ("unitId","crewId"), ADD UNIQUE ("unitId","soloBotId");
ALTER TABLE "UnitSpecialist" ADD COLUMN "crewId" text, ADD COLUMN "soloBotId" text;
UPDATE "UnitSpecialist" s SET "crewId"=a."crewId","soloBotId"=a."soloBotId"
  FROM "UnitAuthority" a WHERE a."unitId"=s."unitId";
ALTER TABLE "UnitSpecialist"
  ADD CHECK (num_nonnulls("crewId","soloBotId")=1 AND ("soloBotId" IS NULL OR "botId"="soloBotId")),
  ADD FOREIGN KEY ("unitId","crewId") REFERENCES "UnitAuthority"("unitId","crewId"),
  ADD FOREIGN KEY ("unitId","soloBotId") REFERENCES "UnitAuthority"("unitId","soloBotId"),
  ADD FOREIGN KEY ("crewId","botId") REFERENCES "CrewMembership"("crewId","botId");
CREATE FUNCTION waap_specialist_party() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT "crewId","soloBotId" INTO STRICT NEW."crewId",NEW."soloBotId"
    FROM "UnitAuthority" WHERE "unitId"=NEW."unitId" FOR UPDATE;
  RETURN NEW;
END $$;
CREATE TRIGGER specialist_party BEFORE INSERT OR UPDATE ON "UnitSpecialist"
  FOR EACH ROW EXECUTE FUNCTION waap_specialist_party();

CREATE VIEW waap_serving AS
SELECT a."unitId",a."crewId",a."soloBotId",a."defaultProfileId",b.id AS "botId",
       r.id AS binding, coalesce(s."profileId",a."defaultProfileId") AS profile
FROM "UnitAuthority" a
LEFT JOIN "CrewMembership" m ON m."crewId"=a."crewId"
JOIN "Bot" b ON b.id=coalesce(a."soloBotId",m."botId")
JOIN "RuntimeBinding" r ON r."whatsAppAccountId"=b."whatsAppAccountId"
LEFT JOIN "UnitSpecialist" s ON s."unitId"=a."unitId" AND s."botId"=b.id;

-- Only the compatibility links are derived. Keep opt-outs, optional self
-- consent, voice-room references, and work ledger identities intact.
CREATE FUNCTION waap_project_unit(uid text) RETURNS void LANGUAGE plpgsql AS $$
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
  IF u.kind='ACCOUNT' THEN
    IF owner."soloBotId" IS NULL OR owner."soloBotId" IS DISTINCT FROM u."ownerBotId"
      THEN RAISE EXCEPTION 'A bot unit stays with its bot'; END IF;
    INSERT INTO "BotRoute" ("botId",surface,"profileId") VALUES (sender."botId",'bot',sender.profile)
      ON CONFLICT ("botId",surface) DO NOTHING;
    UPDATE "BotRoute" SET "profileId"=sender.profile, "inheritedCrewId"=NULL, "ordinarySelfPlugins"='{}'
      WHERE "botId"=sender."botId" AND surface IN ('bot','self') AND "profileId"<>sender.profile;
  ELSIF u.kind='PERSONAL' THEN
    DELETE FROM "PrivateChatProfile" p WHERE p."identityId"=u."ownerIdentityId" AND p."botProfileId" IS NOT NULL
      AND NOT EXISTS (SELECT FROM waap_serving s WHERE s."unitId"=uid AND s.binding=p."runtimeBindingId" AND s.profile=p."botProfileId");
    INSERT INTO "PrivateChatProfile" (id,"identityId","runtimeBindingId","botProfileId")
      SELECT gen_random_uuid()::text,u."ownerIdentityId",s.binding,s.profile FROM waap_serving s
      WHERE s."unitId"=uid AND NOT EXISTS (SELECT FROM "PrivateChatProfile" p
        WHERE p."runtimeBindingId"=s.binding AND p."identityId"=u."ownerIdentityId");
  ELSE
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

-- Schedule only affected units. Deferred execution sees the final roster
-- and handover, irrespective of the order in which the caller wrote rows.
CREATE FUNCTION waap_refresh_links() RETURNS trigger LANGUAGE plpgsql AS $$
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
      PERFORM waap_project_unit(id) FROM "Unit" WHERE kind='ACCOUNT' AND "ownerBotId"=row_data->>'botId';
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
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['UnitAuthority','UnitSpecialist','UnitChat','CrewMembership',
      'BotRoute','PrivateChatProfile','ChatProfile','OperationalAssignment','DismantledChat']
  LOOP
    EXECUTE format('CREATE CONSTRAINT TRIGGER refresh_links AFTER INSERT OR UPDATE OR DELETE ON %I
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_refresh_links()',tbl);
  END LOOP;
END $$;
CREATE CONSTRAINT TRIGGER refresh_links AFTER UPDATE OF retired ON "UnitProfile"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_refresh_links();
CREATE CONSTRAINT TRIGGER refresh_links AFTER UPDATE OF "whatsAppAccountId" ON "Bot"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_refresh_links();
CREATE CONSTRAINT TRIGGER refresh_links AFTER UPDATE OF kind,"ownerBotId","ownerIdentityId" ON "Unit"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_refresh_links();
CREATE CONSTRAINT TRIGGER refresh_links AFTER INSERT OR UPDATE OF "chatId","runtimeBindingId","enrollmentStatus","whatsAppDeparture","standsAside" ON "GroupRegistry"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION waap_refresh_links();
SELECT waap_project_unit("unitId") FROM "UnitAuthority" ORDER BY "unitId";
COMMIT;
-- Validation uses a weaker lock and allows normal writes during the scan.
ALTER TABLE "WaMessage" VALIDATE CONSTRAINT "WaMessage_runtimeBindingId_fkey";
