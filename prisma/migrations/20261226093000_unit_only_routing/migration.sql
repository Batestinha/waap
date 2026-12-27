BEGIN;
SET LOCAL lock_timeout='4s';
SELECT pg_advisory_xact_lock(hashtext('runtime.crews.v1'));
LOCK TABLE "ChatProfile", "PrivateChatProfile", "CrewProfileRule", "BotAssignmentOverride",
  "UnitAuthority", "UnitChat", "UnitSpecialist", "CrewMembership", "GroupRegistry" IN SHARE ROW EXCLUSIVE MODE;

-- Never discard an active assignment that is not represented by the same unit and bot.
DO $$
BEGIN
  IF EXISTS (SELECT FROM "CrewProfileRule") OR EXISTS (SELECT FROM "BotAssignmentOverride") THEN
    RAISE EXCEPTION 'Reconcile crew rules and overrides with unit responsibility before upgrading';
  END IF;
  IF EXISTS (
    SELECT FROM "ChatProfile" p JOIN "GroupRegistry" g ON g.id=p."groupId"
    WHERE g."enrollmentStatus"='ENROLLED' AND NOT g."standsAside" AND g."whatsAppDeparture" IS NULL
      AND NOT EXISTS (SELECT FROM "DismantledChat" d WHERE d."chatId"=g."chatId")
      AND NOT EXISTS (SELECT FROM "UnitChat" c JOIN waap_serving s USING ("unitId")
        WHERE c."chatId"=g."chatId" AND s.binding=g."runtimeBindingId" AND s.profile=p."botProfileId")
  ) THEN RAISE EXCEPTION 'Reconcile active chat assignments with their units before upgrading'; END IF;
  IF EXISTS (
    SELECT FROM "PrivateChatProfile" p WHERE p."botProfileId" IS NOT NULL AND NOT EXISTS (
      SELECT FROM "Unit" u JOIN waap_serving s ON s."unitId"=u.id
      WHERE u.kind='PERSONAL' AND u."ownerIdentityId"=p."identityId"
        AND s.binding=p."runtimeBindingId" AND s.profile=p."botProfileId")
  ) THEN RAISE EXCEPTION 'Reconcile private assignments with personal units before upgrading'; END IF;
  IF EXISTS (SELECT FROM "BotRoute" r WHERE r.surface NOT IN ('bot','self') OR NOT EXISTS (
      SELECT FROM "Unit" u JOIN "UnitAuthority" a ON a."unitId"=u.id
      WHERE u.kind='BOT' AND u."ownerBotId"=r."botId" AND a."defaultProfileId"=r."profileId"))
    THEN RAISE EXCEPTION 'Reconcile bot routes with bot units before upgrading'; END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT FROM "PrivateChatProfile" p WHERE p."botProfileId" IS NULL AND NOT EXISTS (
    SELECT FROM "PrivateExclusion" e WHERE e."runtimeBindingId"=p."runtimeBindingId" AND e."identityId"=p."identityId"))
    THEN RAISE EXCEPTION 'Reconcile changes to private exclusions before retiring old writers'; END IF;
END $$;

-- Preserve configuration and historical work references under the sole importing
-- unit. Never choose between multiple possible owners or serve the original.
INSERT INTO "UnitProfile" ("profileId", "unitId", retired)
SELECT b.id, min(p."unitId"), true
FROM "BotProfile" b JOIN "UnitProfile" p ON p."importedFrom"=b.id
WHERE NOT EXISTS (SELECT FROM "UnitProfile" owned WHERE owned."profileId"=b.id)
GROUP BY b.id HAVING count(DISTINCT p."unitId")=1;

-- The room already carries its bot identity, unit and chat. Keep all evidence.
ALTER TABLE "AssistantPersonalityRoom" DROP COLUMN "chatProfileId";
DROP TABLE "ChatProfile", "PrivateChatProfile", "CrewProfileRule", "BotAssignmentOverride";
DROP FUNCTION wabp_chat_unit_ensure();
ALTER TABLE "GroupRegistry" DROP COLUMN "inheritedCrewId", DROP COLUMN "enabledByCrew";
DROP TABLE "BotRoute";

CREATE OR REPLACE FUNCTION public.wabp_archive_unit_link_open(p_group_id text, p_scope_id text, p_evidence text)
 RETURNS void
 LANGUAGE plpgsql
AS $function$
DECLARE
  g "GroupRegistry"%ROWTYPE;
  account_id TEXT;
  starts_at TIMESTAMP(3);
  linked_parent TEXT;
  hidden BOOLEAN;
  visibility_observed_at TIMESTAMP(3);
BEGIN
  SELECT * INTO g FROM "GroupRegistry" WHERE "id" = p_group_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT "whatsAppAccountId" INTO account_id FROM "RuntimeBinding" WHERE "id" = g."runtimeBindingId";
  IF EXISTS (SELECT 1 FROM "WaChatArchiveUnitLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId" AND "unitId" = p_scope_id AND "validUntil" IS NULL) THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "WaChatArchiveUnitLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId") THEN starts_at := clock_timestamp(); END IF;

  SELECT metadata."linkedParentChatId", metadata."isHidden", metadata."visibilityObservedAt"
    INTO linked_parent, hidden, visibility_observed_at
  FROM "GroupCommunityMetadata" metadata
  WHERE metadata."groupId" = p_group_id;
  IF linked_parent IS NULL THEN
    SELECT u."rootChatId" INTO linked_parent
    FROM "UnitChat" c JOIN "Unit" u ON u.id=c."unitId"
    WHERE c."chatId"=g."chatId" AND u.id=p_scope_id AND u.kind='COMMUNITY'
      AND u."rootChatId"<>g."chatId";
  END IF;

  INSERT INTO "WaChatArchiveUnitLink" (
    "id", "whatsAppAccountId", "runtimeBindingId", "chatId", "unitId", "displayName",
    "linkedParentChatId", "isHidden", "visibilityObservedAt", "validFrom", "provenance", "evidenceKey"
  ) VALUES (
    md5(random()::TEXT || clock_timestamp()::TEXT), account_id, g."runtimeBindingId", g."chatId", p_scope_id, g."displayName",
    linked_parent, hidden, visibility_observed_at, starts_at, 'scope-lifecycle', p_evidence || ':' || clock_timestamp()::TEXT
  );
END $function$
;

CREATE OR REPLACE FUNCTION waap_project_unit(uid text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  owner "UnitAuthority"%ROWTYPE;
  u "Unit"%ROWTYPE;
  sender waap_serving%ROWTYPE;
  g record;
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
  ELSIF u.kind IN ('GROUP','COMMUNITY') THEN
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
    WHEN 'OperationalAssignment','GroupRegistry','DismantledChat' THEN
      PERFORM waap_project_unit("unitId") FROM "UnitChat" WHERE "chatId"=coalesce(row_data->>'chatId',row_data->>'targetId');
    END CASE;
  END LOOP;
  RETURN NULL;
END $$;
CREATE OR REPLACE VIEW "CrewRoster" AS
WITH members AS (
  SELECT m.*, b.id AS binding FROM "CrewMembership" m
    JOIN "Bot" b1 ON b1.id=m."botId"
    JOIN "RuntimeBinding" b ON b."whatsAppAccountId"=b1."whatsAppAccountId"
)
SELECT 'runtime.crews.v1'::text AS key, jsonb_build_object('version',1,'crews',
  coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'createdAt',c."createdAt",'createdBy',c."createdBy",
    'sharedData',c."sharedData",'employerBindingId',e.binding,
    'workers',coalesce((SELECT jsonb_agg(jsonb_build_object('bindingId',w.binding,'duties',w.duties,
      'addedAt',w."addedAt",'addedBy',w."addedBy") ORDER BY w.position)
      FROM members w WHERE w."crewId"=c.id AND w.position>0),'[]'))
    ORDER BY c.position,c.id),'[]')) AS "valueJson"
FROM "CrewIdentity" c JOIN members e ON e."crewId"=c.id AND e.position=0;
ALTER TABLE "CrewIdentity" DROP COLUMN "startingDefault";
COMMIT;
