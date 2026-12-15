-- Run with psql from the repository root on an EMPTY, disposable database
-- at the migration immediately before 20261215184000_persistent_bots.
-- The fixture and DDL roll back together. No WhatsApp data is needed.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO "WaIdentity"(id,wid) VALUES ('sender','sender@c.us');
INSERT INTO "WhatsAppAccount"(id,"identityId","updatedAt") VALUES ('sender-account','sender',now()), ('archive',null,now());
INSERT INTO "WhatsAppSession"(id,"whatsAppAccountId","localAuthPath","updatedAt") VALUES ('session','sender-account','',now());
INSERT INTO "RuntimeBinding"(id,"whatsAppAccountId","whatsAppSessionId","updatedAt") VALUES ('binding','sender-account','session',now());
INSERT INTO "WhatsAppSession"(id,"whatsAppAccountId","localAuthPath","updatedAt",role) VALUES ('archive-session','archive','',now(),'ARCHIVE_ONLY');
INSERT INTO "RuntimeBinding"(id,"whatsAppAccountId","whatsAppSessionId","updatedAt") VALUES ('archive-binding','archive','archive-session',now());
INSERT INTO "Scope"(id,name,kind,"whatsAppAccountId") SELECT s,s,'GROUP_BUNDLE','sender-account' FROM unnest(array['single','shared']) s;
INSERT INTO "GroupRegistry"(id,"runtimeBindingId","chatId","displayName","updatedAt") SELECT s,'binding',s,s,now() FROM unnest(array['a','b','c']) s;
INSERT INTO "ScopeGroup"(id,"groupId","scopeId") VALUES ('a','a','single'), ('b','b','shared'), ('c','c','shared');
-- ScopeGroup triggers populate UnitChat on upgraded databases.
-- A schema-only Prisma push has no triggers, so supply just the missing rows.
INSERT INTO "Unit"(id,name,kind,"updatedAt")
SELECT s,s,'GROUP',now() FROM unnest(array['a','b','c']) s
WHERE NOT EXISTS (SELECT FROM "UnitChat" WHERE "chatId"=s);
INSERT INTO "UnitChat"(id,"unitId","chatId",origin,"updatedAt")
SELECT s,s,s,'DIRECT',now() FROM unnest(array['a','b','c']) s
WHERE NOT EXISTS (SELECT FROM "UnitChat" WHERE "chatId"=s);
INSERT INTO "AssistantScopePersonality"(id,mode,"botIdentityId","scopeId") VALUES ('v1','ACTIVE','sender','single'),('v2','PAUSED','sender','shared');
\i prisma/migrations/20261215184000_persistent_bots/migration.sql
SELECT (select count(*) from "Bot") bots,(select count(*) from "BotRoute") routes, (select count(*) from "Unit" where "ownerBotId" is not null) owned;
SELECT id,"ownerBotId" is not null as adopted, "unitId" FROM "AssistantScopePersonality" order by id;
DO $$
BEGIN
  IF (SELECT count(*) FROM "Bot") <> 1
    OR (SELECT count(*) FROM "Unit" WHERE "ownerBotId" IS NOT NULL AND kind = 'ACCOUNT') <> 1
    OR EXISTS (SELECT FROM "BotRoute")
    OR NOT EXISTS (SELECT FROM "AssistantScopePersonality" p JOIN "Bot" b ON b.id = p."ownerBotId"
      WHERE p.id = 'v1' AND p."unitId" = (SELECT "unitId" FROM "UnitChat" WHERE "chatId" = 'a') AND b."whatsAppAccountId" = 'sender-account')
    OR NOT EXISTS (SELECT FROM "AssistantScopePersonality" WHERE id = 'v2' AND "ownerBotId" IS NULL AND "unitId" IS NULL)
  THEN RAISE EXCEPTION 'Unexpected persistent bot migration result';
  END IF;
END $$;
ROLLBACK;
