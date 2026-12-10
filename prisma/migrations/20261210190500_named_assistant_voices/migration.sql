BEGIN;

ALTER TABLE "AssistantScopePersonality" ADD COLUMN name TEXT NOT NULL DEFAULT 'Voice',
  ADD COLUMN "replyStyle" JSONB, ALTER "botIdentityId" DROP NOT NULL, ALTER "scopeId" DROP NOT NULL,
  DROP CONSTRAINT "AssistantScopePersonality_botIdentityId_fkey", DROP CONSTRAINT "AssistantScopePersonality_scopeId_fkey";
ALTER TABLE "AssistantScopePersonality" ADD FOREIGN KEY ("botIdentityId") REFERENCES "WaIdentity"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD FOREIGN KEY ("scopeId") REFERENCES "Scope"(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE TABLE "AssistantVoiceAssignment" (
  "botIdentityId" TEXT NOT NULL REFERENCES "WaIdentity"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "scopeId" TEXT NOT NULL REFERENCES "Scope"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "voiceId" TEXT REFERENCES "AssistantScopePersonality"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("botIdentityId","scopeId")
);
CREATE INDEX "AssistantVoiceAssignment_voiceId_idx" ON "AssistantVoiceAssignment"("voiceId");
-- Preserve each former voice's primary key and all of its evidence, including separate voices on one shared profile.
UPDATE "AssistantScopePersonality" v SET name = p.name || ' · ' || COALESCE(a."displayName",v."botIdentityId"),
  "replyStyle" = i."configJson"->'replyStyle'
FROM "Scope" p LEFT JOIN "PluginInstance" i ON i."scopeId"=p.id AND i."pluginId"='official.nl-assistant',
  "WaIdentity" identity LEFT JOIN "WhatsAppAccount" a ON a."identityId"=identity.id
WHERE p.id=v."scopeId" AND identity.id=v."botIdentityId";
-- A configured reply style can exist without any learned evidence. Preserve it for each account that used the profile.
WITH configured AS (
  SELECT p.id AS scope, a."identityId" AS bot, i."configJson"->'replyStyle' AS style, p.name || ' · ' || COALESCE(a."displayName",a."identityId") AS label
  FROM "Scope" p JOIN "PluginInstance" i ON i."scopeId"=p.id AND i."pluginId"='official.nl-assistant'
  JOIN "WhatsAppAccount" a ON a.id=p."whatsAppAccountId" OR EXISTS (
    SELECT 1 FROM "ScopeGroup" sg JOIN "GroupRegistry" g ON g.id=sg."groupId"
      JOIN "RuntimeBinding" b ON b.id=g."runtimeBindingId"
    WHERE sg."scopeId"=p.id AND b."whatsAppAccountId"=a.id)
  WHERE a."identityId" IS NOT NULL AND jsonb_typeof(i."configJson"->'replyStyle')='object' AND i."configJson"->'replyStyle' <> '{}'::jsonb
)
INSERT INTO "AssistantScopePersonality" (id, "scopeId", "botIdentityId", name, "replyStyle", mode)
  SELECT 'voice-' || md5(jsonb_build_array(bot,scope)::text), scope, bot, label, style, 'PAUSED' FROM configured
  ON CONFLICT ("botIdentityId","scopeId") DO NOTHING;

INSERT INTO "AssistantVoiceAssignment" ("botIdentityId","scopeId","voiceId")
  SELECT "botIdentityId","scopeId",id FROM "AssistantScopePersonality" WHERE "botIdentityId" IS NOT NULL AND "scopeId" IS NOT NULL;

-- Producers using the original account/profile write path also acquire an independent named voice.
CREATE FUNCTION wabp_legacy_voice_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."botIdentityId" IS NOT NULL AND NEW."scopeId" IS NOT NULL THEN
   IF NEW.name = 'Voice' THEN
     UPDATE "AssistantScopePersonality" SET name = p.name || ' · ' || COALESCE(a."displayName", NEW."botIdentityId"),
       "replyStyle" = i."configJson"->'replyStyle'
     FROM "Scope" p LEFT JOIN "PluginInstance" i ON i."scopeId"=p.id AND i."pluginId"='official.nl-assistant',
       "WaIdentity" w LEFT JOIN "WhatsAppAccount" a ON a."identityId"=w.id
     WHERE "AssistantScopePersonality".id=NEW.id AND p.id=NEW."scopeId" AND w.id=NEW."botIdentityId";
   END IF;
   INSERT INTO "AssistantVoiceAssignment" ("botIdentityId","scopeId","voiceId") VALUES (NEW."botIdentityId",NEW."scopeId",NEW.id)
     ON CONFLICT ("botIdentityId","scopeId") DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wabp_legacy_voice_assignment AFTER INSERT ON "AssistantScopePersonality" FOR EACH ROW EXECUTE FUNCTION wabp_legacy_voice_assignment();

-- Historical evidence has a single original bot/profile, even if its voice is later shared.
ALTER TABLE "AssistantScopeEvidence" ADD COLUMN "sourceBotIdentityId" TEXT, ADD COLUMN "sourceScopeId" TEXT;
ALTER TABLE "AssistantHumourCandidate" ADD COLUMN "sourceBotIdentityId" TEXT, ADD COLUMN "sourceScopeId" TEXT;
UPDATE "AssistantScopeEvidence" e SET "sourceBotIdentityId"=v."botIdentityId", "sourceScopeId"=v."scopeId"
  FROM "AssistantScopePersonality" v WHERE e."profileId"=v.id;
UPDATE "AssistantHumourCandidate" c SET "sourceBotIdentityId"=v."botIdentityId", "sourceScopeId"=v."scopeId"
  FROM "AssistantScopePersonality" v WHERE c."profileId"=v.id;
CREATE INDEX "AssistantScopeEvidence_source_context_idx" ON "AssistantScopeEvidence"("profileId","sourceBotIdentityId","sourceScopeId");
CREATE INDEX "AssistantHumourCandidate_source_context_idx" ON "AssistantHumourCandidate"("profileId","sourceBotIdentityId","sourceScopeId","nextCheckAt");

-- The original producers can still write explicit voice rows during a rolling upgrade.
CREATE FUNCTION wabp_legacy_voice_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."sourceBotIdentityId" IS NULL AND NEW."sourceScopeId" IS NULL THEN
   SELECT v."botIdentityId", v."scopeId" INTO NEW."sourceBotIdentityId", NEW."sourceScopeId"
     FROM "AssistantScopePersonality" v WHERE v.id=NEW."profileId";
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wabp_legacy_voice_evidence_source BEFORE INSERT ON "AssistantScopeEvidence" FOR EACH ROW EXECUTE FUNCTION wabp_legacy_voice_source();
CREATE TRIGGER wabp_legacy_voice_candidate_source BEFORE INSERT ON "AssistantHumourCandidate" FOR EACH ROW EXECUTE FUNCTION wabp_legacy_voice_source();

COMMIT;
