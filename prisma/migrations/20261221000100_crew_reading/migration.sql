BEGIN;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM "UnitAuthority" a JOIN "UnitProfile" u USING ("unitId")
 JOIN "BotProfile" d ON d.id=a."defaultProfileId" JOIN "BotProfile" p ON p.id=u."profileId"
 WHERE NOT u.retired AND (p."groupReadReceipts",p."privateReadReceipts") IS DISTINCT FROM (d."groupReadReceipts",d."privateReadReceipts"))
 THEN RAISE EXCEPTION 'Resolve conflicting read preferences before migrating'; END IF;
END $$;
ALTER TABLE "UnitAuthority" ADD COLUMN "groupReadReceipts" boolean NOT NULL DEFAULT false, ADD COLUMN "privateReadReceipts" boolean NOT NULL DEFAULT false;
UPDATE "UnitAuthority" a SET "groupReadReceipts"=p."groupReadReceipts", "privateReadReceipts"=p."privateReadReceipts"
FROM "BotProfile" p WHERE p.id=a."defaultProfileId" AND (p."groupReadReceipts" OR p."privateReadReceipts");
CREATE TABLE "OperatorChoice" ("operatorId" text NOT NULL, key text NOT NULL, value text NOT NULL, PRIMARY KEY ("operatorId",key));
CREATE TABLE "ChatReadQueue" ("chatId" text PRIMARY KEY, state jsonb NOT NULL, due bigint NOT NULL, lease text);
CREATE INDEX "ChatReadQueue_due" ON "ChatReadQueue"(due);

-- Normalize the per-device direction prefix, retaining the group as part of the key.
CREATE INDEX "WaMessage_group_stanza" ON "WaMessage" ("chatId",(CASE WHEN "waMsgId" ~ '^(true|false)_[^_]+_[^_]+' THEN split_part("waMsgId",'_',3) ELSE "waMsgId" END),"runtimeBindingId") WHERE "chatId" LIKE '%@g.us';
CREATE VIEW "ArchivePeerCopy" AS
 SELECT d.id AS "documentId", peer.id AS "peerId", peer."runtimeBindingId" AS binding
 FROM "WaMessageSearchDocument" d JOIN "WaMessage" m ON m.id=d."waMessageId"
 JOIN "WaMessage" peer ON peer."chatId"=m."chatId" AND peer."runtimeBindingId"<>m."runtimeBindingId"
 AND (CASE WHEN peer."waMsgId" ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(peer."waMsgId",'_',3) ELSE peer."waMsgId" END)=(CASE WHEN m."waMsgId" ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(m."waMsgId",'_',3) ELSE m."waMsgId" END)
 JOIN "WaMessageSearchDocument" other ON other."waMessageId"=peer.id
 WHERE m."chatId" LIKE '%@g.us' AND peer."chatId" LIKE '%@g.us';
COMMIT;
