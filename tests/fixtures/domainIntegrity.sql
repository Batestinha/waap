-- Run with psql against an empty disposable fixture at the preceding migration.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF current_database() !~ '^waap_unit_fixture_[a-z0-9_]+$' THEN RAISE EXCEPTION 'Use a disposable fixture'; END IF;
END $$;
INSERT INTO "WhatsAppAccount" (id,"updatedAt") VALUES ('sender',now()), ('second',now());
INSERT INTO "WhatsAppSession" (id,"whatsAppAccountId","localAuthPath","updatedAt")
  SELECT id,id,id,now() FROM "WhatsAppAccount";
INSERT INTO "RuntimeBinding" (id,"whatsAppAccountId","whatsAppSessionId","updatedAt")
  SELECT id,id,id,now() FROM "WhatsAppAccount";
INSERT INTO "Bot" (id,name,"whatsAppAccountId","updatedAt")
  SELECT 'bot-'||id,id,id,now() FROM "WhatsAppAccount";
INSERT INTO "CrewIdentity" (id) VALUES ('crew');
INSERT INTO "CrewMembership" ("crewId","botId") SELECT 'crew',id FROM "Bot";
INSERT INTO "BotSetting" (key,"valueJson","updatedAt") VALUES ('runtime.crews.v1',
  '{"version":1,"crews":[{"id":"crew","name":"First","employerBindingId":"sender","createdAt":"2026","createdBy":"fixture",
    "workers":[{"bindingId":"second","addedAt":"2026","addedBy":"fixture","duties":["standby"]}]}]}',now());
INSERT INTO "WaIdentity" (id,wid) VALUES ('owner','owner@c.us');
INSERT INTO "Unit" (id,kind,name,"updatedAt") VALUES ('direct:person:owner','PERSONAL','Person',now());
INSERT INTO "WaMessage" (id,"runtimeBindingId","waMsgId","chatId","timestamp","messageType")
  VALUES ('msg','sender','one','group',now(),'chat');
INSERT INTO "OperationalAssignment" (id,"targetKind","targetId","profileId","routeKind","routeId","updatedAt")
  VALUES ('old','group','gone','gone','crew','crew',now());
INSERT INTO "OperationalWork" (id,"assignmentId","workKey",state,"updatedAt") VALUES ('job','old','previous','DONE',now());
\ir ../../prisma/migrations/20261222021000_domain_integrity/migration.sql
DO $$ BEGIN
  IF EXISTS (SELECT FROM "BotSetting" WHERE key='runtime.crews.v1')
    OR NOT EXISTS (SELECT FROM "CrewMembership" WHERE "botId"='bot-second' AND position=1 AND duties=ARRAY['standby'])
    OR NOT EXISTS (SELECT FROM "CrewRoster" WHERE "valueJson"#>>'{crews,0,workers,0,bindingId}'='second')
    OR NOT EXISTS (SELECT FROM "Unit" WHERE "ownerIdentityId"='owner')
    OR NOT EXISTS (SELECT FROM "WaMessage" WHERE id='msg')
    OR NOT EXISTS (SELECT FROM "OperationalAssignment" a JOIN "OperationalWork" w ON a.id=w."assignmentId"
      WHERE NOT active AND w.state='DONE' AND w.id='job')
  THEN RAISE EXCEPTION 'Incomplete domain backfill'; END IF;
END $$;
