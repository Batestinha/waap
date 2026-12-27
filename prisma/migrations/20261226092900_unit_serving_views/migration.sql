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

CREATE TABLE "PrivateExclusion" (
  "runtimeBindingId" text NOT NULL REFERENCES "RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE,
  "identityId" text NOT NULL REFERENCES "WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE,
  "createdByIdentityId" text,
  "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("runtimeBindingId","identityId")
);
CREATE INDEX "PrivateExclusion_identityId_idx" ON "PrivateExclusion"("identityId");
INSERT INTO "PrivateExclusion"
  SELECT "runtimeBindingId","identityId","createdByIdentityId","createdAt"
  FROM "PrivateChatProfile" WHERE "botProfileId" IS NULL;

ALTER TABLE "UnitAuthority"
  ADD COLUMN "selfChatEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN "ordinarySelfPlugins" text[] NOT NULL DEFAULT '{}';
UPDATE "UnitAuthority" a SET "selfChatEnabled"=true, "ordinarySelfPlugins"=r."ordinarySelfPlugins"
FROM "BotRoute" r JOIN "Unit" u ON u."ownerBotId"=r."botId" AND u.kind='BOT'
WHERE r.surface='self' AND u.id=a."unitId" AND a."defaultProfileId"=r."profileId";

CREATE VIEW waap_active_serving AS
SELECT s.* FROM waap_serving s JOIN "UnitAuthority" a USING ("unitId")
WHERE a.state='ACTIVE'
  AND (a."startsAt" IS NULL OR a."startsAt" <= timezone('UTC',statement_timestamp()))
  AND (a."endsAt" IS NULL OR a."endsAt" > timezone('UTC',statement_timestamp()));

CREATE VIEW "UnitCoverage" AS
SELECT g.id, g.id AS "groupId", c."unitId", s.profile AS "botProfileId",
       c.origin, c."derivedByPluginId", u."rootChatId"
FROM "UnitChat" c JOIN "Unit" u ON u.id=c."unitId" AND u.kind IN ('GROUP','COMMUNITY')
JOIN waap_active_serving s ON s."unitId"=c."unitId"
JOIN "GroupRegistry" g ON g."chatId"=c."chatId" AND g."runtimeBindingId"=s.binding
WHERE g."enrollmentStatus"='ENROLLED' AND NOT g."standsAside" AND g."whatsAppDeparture" IS NULL
  AND NOT EXISTS (SELECT FROM "DismantledChat" d WHERE d."chatId"=c."chatId");

CREATE VIEW "PersonalAccess" AS
SELECT s.binding AS "runtimeBindingId", u."ownerIdentityId" AS "identityId",
       u.id AS "unitId", s.profile AS "botProfileId", u."createdAt"
FROM "Unit" u JOIN waap_active_serving s ON s."unitId"=u.id
WHERE u.kind='PERSONAL' AND NOT EXISTS (SELECT FROM "PrivateExclusion" e
  WHERE e."runtimeBindingId"=s.binding AND e."identityId"=u."ownerIdentityId")
UNION ALL SELECT "runtimeBindingId","identityId",NULL,NULL,"createdAt" FROM "PrivateExclusion";

CREATE VIEW "BotUnitSurface" AS
SELECT s."botId", s."unitId", f.surface, s.profile AS "profileId",
       CASE WHEN f.surface='self' THEN a."ordinarySelfPlugins" ELSE '{}'::text[] END AS "ordinarySelfPlugins"
FROM waap_active_serving s JOIN "UnitAuthority" a USING ("unitId")
JOIN "Unit" u ON u.id=s."unitId" AND u.kind='BOT' AND u."ownerBotId"=s."botId"
CROSS JOIN (VALUES ('bot'), ('self')) f(surface)
WHERE f.surface='bot' OR a."selfChatEnabled";
COMMIT;
