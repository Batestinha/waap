-- Run with psql from the repository root on an EMPTY, disposable database
-- at the migration immediately before 20261215183000_bot_readers.
-- The migration commits. Discard the fixture database afterwards.
\set ON_ERROR_STOP on
DO $$ BEGIN
 IF current_database() NOT LIKE 'wabp_domain_fixture_%' OR EXISTS (SELECT FROM "WhatsAppAccount")
 THEN RAISE EXCEPTION 'Use an empty wabp_domain_fixture_* database'; END IF;
END $$;
INSERT INTO "WaIdentity"(id,wid) VALUES ('sender','sender@c.us');
INSERT INTO "WhatsAppAccount"(id,"identityId","updatedAt") VALUES ('sender-account','sender',now()), ('archive',null,now());
INSERT INTO "WhatsAppSession"(id,"whatsAppAccountId","localAuthPath","updatedAt") VALUES ('session','sender-account','',now());
INSERT INTO "RuntimeBinding"(id,"whatsAppAccountId","whatsAppSessionId","updatedAt") VALUES ('binding','sender-account','session',now());
INSERT INTO "WhatsAppSession"(id,"whatsAppAccountId","localAuthPath","updatedAt",role) VALUES ('archive-session','archive','',now(),'ARCHIVE_ONLY');
INSERT INTO "RuntimeBinding"(id,"whatsAppAccountId","whatsAppSessionId","updatedAt") VALUES ('archive-binding','archive','archive-session',now());
INSERT INTO "WaIdentity"(id,wid) VALUES ('disabled','disabled@c.us'),('standby','standby@c.us');
INSERT INTO "WhatsAppAccount"(id,"identityId","updatedAt") VALUES ('empty',null,now()),('disabled','disabled',now()),('standby','standby',now());
INSERT INTO "WhatsAppSession"(id,"whatsAppAccountId","localAuthPath","updatedAt",role) VALUES
 ('empty','empty','',now(),'ACTIVE_ROUTED'), ('disabled','disabled','',now(),'DISABLED'), ('standby','standby','',now(),'STANDBY');
INSERT INTO "RuntimeBinding"(id,"whatsAppAccountId","whatsAppSessionId","updatedAt")
 SELECT s,s,s,now() FROM unnest(array['empty','disabled','standby']) s;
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
-- Exercise an active community, historical groups and a missing retired link.
INSERT INTO "Scope"(id,name,kind,"whatsAppAccountId") VALUES ('community','Community','GROUP_BUNDLE','sender-account');
INSERT INTO "Unit"(id,name,kind,"updatedAt") VALUES ('community','Community','COMMUNITY',now());
INSERT INTO "GroupRegistry"(id,"runtimeBindingId","chatId","displayName","updatedAt","enrollmentStatus")
SELECT 'chat'||i, 'binding','chat'||i, 'Group', now(),
  CASE WHEN i<5 THEN 'ENROLLED' ELSE 'LEFT' END::"EnrollmentStatus" FROM generate_series(0,36) i;
INSERT INTO "ScopeGroup"(id,"groupId","scopeId") SELECT 'chat'||i,'chat'||i,'community' FROM generate_series(0,36) i;
INSERT INTO "Unit"(id,name,kind,"updatedAt")
SELECT 'retired'||i,'Historical','GROUP',now() FROM generate_series(5,35) i
WHERE NOT EXISTS (SELECT FROM "UnitChat" WHERE "chatId"='chat'||i);
INSERT INTO "UnitChat"(id,"unitId","chatId",origin,"updatedAt")
SELECT 'member'||i,CASE WHEN i<5 THEN 'community' ELSE 'retired'||i END,'chat'||i,'DIRECT',now()
FROM generate_series(0,35) i WHERE NOT EXISTS (SELECT FROM "UnitChat" WHERE "chatId"='chat'||i);
UPDATE "UnitChat" SET "unitId"='community' WHERE "chatId" IN ('chat0','chat1','chat2','chat3','chat4');
DELETE FROM "UnitChat" WHERE "chatId"='chat36';
INSERT INTO "AssistantScopePersonality"(id,mode,"botIdentityId","scopeId")
VALUES ('mixed','ACTIVE','sender','community');
INSERT INTO "AssistantVoiceAssignment"("botIdentityId","scopeId","voiceId") VALUES ('sender','community','mixed') ON CONFLICT DO NOTHING;
INSERT INTO "AssistantScopeEvidence"("profileId","sourceKey","memberKey",practice,weight,"occurredAt","sourceChatId","sourceBotIdentityId","sourceScopeId")
SELECT 'mixed','v'||i,'m'||i,CASE WHEN i<489 THEN 'here' ELSE 'elsewhere' END,1,now(),
 'chat'||(CASE WHEN i<489 THEN i%5 ELSE 5+i%31 END),'sender','community' FROM generate_series(0,684) i;
INSERT INTO "AssistantHumourCandidate"(id,"profileId","chatId","targetId","nextCheckAt","sourceBotIdentityId","sourceScopeId")
SELECT 'h'||i,'mixed','chat2','target'||i,now(),'sender','community' FROM generate_series(1,11) i;
\i prisma/migrations/20261215183000_bot_readers/migration.sql
\i prisma/migrations/20261215184000_persistent_bots/migration.sql
SELECT (select count(*) from "Bot") bots,(select count(*) from "BotRoute") routes, (select count(*) from "Unit" where "ownerBotId" is not null) owned;
SELECT mode,count(*) FROM "AssistantScopePersonality" GROUP BY mode;
DO $$
BEGIN
  IF (SELECT count(*) FROM "Bot") <> 1
    OR (SELECT count(*) FROM "Unit" WHERE "ownerBotId" IS NOT NULL AND kind = 'ACCOUNT') <> 1
    OR EXISTS (SELECT FROM "BotRoute")
    OR NOT EXISTS (SELECT FROM "AssistantScopePersonality" p JOIN "Bot" b ON b.id = p."ownerBotId"
      WHERE p.id = 'v1' AND p."unitId" = (SELECT "unitId" FROM "UnitChat" WHERE "chatId" = 'a') AND b."whatsAppAccountId" = 'sender-account')
    OR NOT EXISTS (SELECT FROM "AssistantScopePersonality" WHERE id = 'v2' AND "ownerBotId" IS NULL AND "unitId" IS NULL)
    OR (SELECT count(*) FROM "AssistantScopeEvidence")<>685
    OR (SELECT count(*) FROM "AssistantScopeEvidence" WHERE "profileId"='mixed')<>489
    OR (SELECT count(*) FROM "AssistantHumourCandidate" WHERE "profileId"='mixed')<>11
    OR (SELECT count(*) FROM "AssistantScopePersonality" WHERE mode='PAUSED' AND "ownerBotId" IS NOT NULL)<>31
    OR NOT EXISTS (SELECT FROM "AssistantScopePersonality" WHERE id='mixed' AND "unitId"='community'
       AND mode='ACTIVE' AND jsonb_array_length(summary)=1 AND summary->0->>'practice'='here')
    OR EXISTS (SELECT FROM "AssistantScopeEvidence" e JOIN "UnitChat" c ON c."chatId"=e."sourceChatId"
        JOIN "AssistantScopePersonality" v ON v.id=e."profileId" WHERE v."unitId" IS DISTINCT FROM c."unitId")
  THEN RAISE EXCEPTION 'Unexpected persistent bot migration result';
  END IF;
END $$;
