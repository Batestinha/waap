-- Preserve all object identities, data, grants and foreign keys.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TYPE public."ScopeKind" RENAME TO "BotProfileKind";
ALTER TYPE public."AssistantScopeLearningMode" RENAME TO "AssistantUnitLearningMode";
ALTER TABLE public."Scope" RENAME TO "BotProfile";
ALTER TABLE public."ScopeGroup" RENAME TO "ChatProfile";
ALTER TABLE public."WaChatArchiveScopeLink" RENAME TO "WaChatArchiveUnitLink";
ALTER TABLE public."ScopeAccountTransfer" RENAME TO "UnitAccountTransfer";
ALTER TABLE public."AssistantScopePersonality" RENAME TO "AssistantUnitPersonality";
ALTER TABLE public."AssistantScopeEvidence" RENAME TO "AssistantUnitEvidence";
ALTER TABLE public."AssistantPersonalityRoom" RENAME COLUMN "scopeGroupId" TO "chatProfileId";
ALTER TABLE public."AssistantPersonalityRoom" RENAME CONSTRAINT "AssistantPersonalityRoom_scopeGroupId_fkey" TO "AssistantPersonalityRoom_chatProfileId_fkey";
ALTER TABLE public."AssistantUnitEvidence" RENAME CONSTRAINT "AssistantScopeEvidence_pkey" TO "AssistantUnitEvidence_pkey";
ALTER TABLE public."AssistantUnitEvidence" RENAME CONSTRAINT "AssistantScopeEvidence_profileId_fkey" TO "AssistantUnitEvidence_profileId_fkey";
ALTER TABLE public."AssistantUnitEvidence" RENAME CONSTRAINT "AssistantScopeEvidence_profileId_semanticCandidateId_fkey" TO "AssistantUnitEvidence_profileId_semanticCandidateId_fkey";
ALTER TABLE public."AssistantUnitPersonality" RENAME CONSTRAINT "AssistantScopePersonality_botIdentityId_fkey" TO "AssistantUnitPersonality_botIdentityId_fkey";
ALTER TABLE public."AssistantUnitPersonality" RENAME CONSTRAINT "AssistantScopePersonality_ownerBotId_fkey" TO "AssistantUnitPersonality_ownerBotId_fkey";
ALTER TABLE public."AssistantUnitPersonality" RENAME CONSTRAINT "AssistantScopePersonality_pkey" TO "AssistantUnitPersonality_pkey";
ALTER TABLE public."AssistantUnitPersonality" RENAME CONSTRAINT "AssistantScopePersonality_profileId_fkey" TO "AssistantUnitPersonality_profileId_fkey";
ALTER TABLE public."AssistantUnitPersonality" RENAME CONSTRAINT "AssistantScopePersonality_unitId_fkey" TO "AssistantUnitPersonality_unitId_fkey";
ALTER TABLE public."BotProfile" RENAME CONSTRAINT "Scope_createdByIdentityId_fkey" TO "BotProfile_createdByIdentityId_fkey";
ALTER TABLE public."BotProfile" RENAME CONSTRAINT "Scope_parentProfileId_fkey" TO "BotProfile_parentProfileId_fkey";
ALTER TABLE public."BotProfile" RENAME CONSTRAINT "Scope_pkey" TO "BotProfile_pkey";
ALTER TABLE public."BotProfile" RENAME CONSTRAINT "Scope_whatsAppAccountId_fkey" TO "BotProfile_whatsAppAccountId_fkey";
ALTER TABLE public."UnitAccountTransfer" RENAME CONSTRAINT "ScopeAccountTransfer_pkey" TO "UnitAccountTransfer_pkey";
ALTER TABLE public."ChatProfile" RENAME CONSTRAINT "ScopeGroup_botProfileId_fkey" TO "ChatProfile_botProfileId_fkey";
ALTER TABLE public."ChatProfile" RENAME CONSTRAINT "ScopeGroup_groupId_fkey" TO "ChatProfile_groupId_fkey";
ALTER TABLE public."ChatProfile" RENAME CONSTRAINT "ScopeGroup_has_attachment_source" TO "ChatProfile_has_attachment_source";
ALTER TABLE public."ChatProfile" RENAME CONSTRAINT "ScopeGroup_inheritedFromCommunityGroupId_fkey" TO "ChatProfile_inheritedFromCommunityGroupId_fkey";
ALTER TABLE public."ChatProfile" RENAME CONSTRAINT "ScopeGroup_pkey" TO "ChatProfile_pkey";
ALTER TABLE public."WaChatArchiveUnitLink" RENAME CONSTRAINT "WaChatArchiveScopeLink_interval_check" TO "WaChatArchiveUnitLink_interval_check";
ALTER TABLE public."WaChatArchiveUnitLink" RENAME CONSTRAINT "WaChatArchiveScopeLink_pkey" TO "WaChatArchiveUnitLink_pkey";
ALTER INDEX public."AccessRestriction_plugin_capability_scope_active_idx" RENAME TO "AccessRestriction_plugin_capability_unit_active_idx";
ALTER INDEX public."AssistantPersonalityRoom_scopeGroupId_idx" RENAME TO "AssistantPersonalityRoom_chatProfileId_idx";
ALTER INDEX public."AssistantScopeEvidence_profileId_practice_occurredAt_idx" RENAME TO "AssistantUnitEvidence_profileId_practice_occurredAt_idx";
ALTER INDEX public."AssistantScopeEvidence_profileId_semanticCandidateId_idx" RENAME TO "AssistantUnitEvidence_profileId_semanticCandidateId_idx";
ALTER INDEX public."AssistantScopeEvidence_source_context_idx" RENAME TO "AssistantUnitEvidence_source_context_idx";
ALTER INDEX public."AssistantScopePersonality_botIdentityId_profileId_key" RENAME TO "AssistantUnitPersonality_botIdentityId_profileId_key";
ALTER INDEX public."AssistantScopePersonality_ownerBotId_unitId_key" RENAME TO "AssistantUnitPersonality_ownerBotId_unitId_key";
ALTER INDEX public."AssistantScopePersonality_profileId_idx" RENAME TO "AssistantUnitPersonality_profileId_idx";
ALTER INDEX public."ScopeAccountTransfer_unitId_createdAt_idx" RENAME TO "UnitAccountTransfer_unitId_createdAt_idx";
ALTER INDEX public."ScopeGroup_botProfileId_groupId_key" RENAME TO "ChatProfile_botProfileId_groupId_key";
ALTER INDEX public."ScopeGroup_derivedByPluginId_idx" RENAME TO "ChatProfile_derivedByPluginId_idx";
ALTER INDEX public."ScopeGroup_groupId_idx" RENAME TO "ChatProfile_groupId_idx";
ALTER INDEX public."ScopeGroup_inheritedFromCommunityGroupId_idx" RENAME TO "ChatProfile_inheritedFromCommunityGroupId_idx";
ALTER INDEX public."Scope_kind_idx" RENAME TO "BotProfile_kind_idx";
ALTER INDEX public."Scope_parentProfileId_idx" RENAME TO "BotProfile_parentProfileId_idx";
ALTER INDEX public."Scope_whatsAppAccountId_idx" RENAME TO "BotProfile_whatsAppAccountId_idx";
ALTER INDEX public."Scope_whatsAppAccountId_kind_idx" RENAME TO "BotProfile_whatsAppAccountId_kind_idx";
ALTER INDEX public."Scope_whatsAppAccountId_parentProfileId_idx" RENAME TO "BotProfile_whatsAppAccountId_parentProfileId_idx";
ALTER INDEX public."WaChatArchiveScopeLink_evidenceKey_key" RENAME TO "WaChatArchiveUnitLink_evidenceKey_key";
ALTER INDEX public."WaChatArchiveScopeLink_open_interval_key" RENAME TO "WaChatArchiveUnitLink_open_interval_key";
ALTER INDEX public."WaChatArchiveScopeLink_runtimeBindingId_chatId_validUntil_idx" RENAME TO "WaChatArchiveUnitLink_runtimeBindingId_chatId_validUntil_idx";
ALTER INDEX public."WaChatArchiveScopeLink_runtimeBindingId_unitId_chatId_idx" RENAME TO "WaChatArchiveUnitLink_runtimeBindingId_unitId_chatId_idx";
ALTER INDEX public."WaChatArchiveScopeLink_whatsAppAccountId_idx" RENAME TO "WaChatArchiveUnitLink_whatsAppAccountId_idx";
ALTER FUNCTION public.wabp_archive_scope_link_open(text,text,text) RENAME TO wabp_archive_unit_link_open;
CREATE OR REPLACE FUNCTION public.wabp_archive_group_lifecycle()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE owner_id TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveUnitLink" SET "validUntil" = clock_timestamp()
      WHERE "runtimeBindingId" = OLD."runtimeBindingId" AND "chatId" = OLD."chatId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."enrollmentStatus" = 'ENROLLED' AND NOT NEW."standsAside" THEN
    SELECT "unitId" INTO owner_id FROM "UnitChat" WHERE "chatId" = NEW."chatId";
    IF owner_id IS NOT NULL THEN PERFORM wabp_archive_unit_link_open(NEW.id, owner_id, 'registry:' || NEW.id); END IF;
  END IF;
  RETURN NULL;
END $function$
;
CREATE OR REPLACE FUNCTION public.wabp_archive_group_visibility_sync()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE registry "GroupRegistry"%ROWTYPE;
BEGIN
  SELECT * INTO registry FROM "GroupRegistry" WHERE "id" = NEW."groupId";
  IF NOT FOUND THEN RETURN NEW; END IF;
  UPDATE "WaChatArchiveUnitLink"
  SET "linkedParentChatId" = NEW."linkedParentChatId",
      "isHidden" = NEW."isHidden",
      "visibilityObservedAt" = NEW."visibilityObservedAt"
  WHERE "runtimeBindingId" = registry."runtimeBindingId" AND "chatId" = registry."chatId";
  RETURN NEW;
END $function$
;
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
    SELECT parent."chatId" INTO linked_parent
    FROM "ChatProfile" chat_profile
    JOIN "GroupRegistry" parent ON parent."id" = chat_profile."inheritedFromCommunityGroupId"
    WHERE chat_profile."groupId" = p_group_id AND EXISTS (SELECT 1 FROM "UnitChat" uc WHERE uc."chatId" = g."chatId" AND uc."unitId" = p_scope_id)
    LIMIT 1;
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
CREATE OR REPLACE FUNCTION public.wabp_archive_unit_chat_changed()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE g RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveUnitLink" SET "validUntil" = clock_timestamp()
      WHERE "chatId" = OLD."chatId" AND "unitId" = OLD."unitId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    FOR g IN SELECT id FROM "GroupRegistry" WHERE "chatId" = NEW."chatId" AND "enrollmentStatus" = 'ENROLLED' AND NOT "standsAside" LOOP
      PERFORM wabp_archive_unit_link_open(g.id, NEW."unitId", 'unit:' || NEW.id);
    END LOOP;
  END IF;
  RETURN NULL;
END $function$
;
CREATE OR REPLACE FUNCTION public.wabp_legacy_voice_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
 IF NEW."botIdentityId" IS NOT NULL AND NEW."profileId" IS NOT NULL THEN
   IF NEW.name = 'Voice' THEN
     UPDATE "AssistantUnitPersonality" SET name = p.name || ' · ' || COALESCE(a."displayName", NEW."botIdentityId"),
       "replyStyle" = i."configJson"->'replyStyle'
     FROM "BotProfile" p LEFT JOIN "PluginInstance" i ON i."botProfileId"=p.id AND i."pluginId"='official.nl-assistant',
       "WaIdentity" w LEFT JOIN "WhatsAppAccount" a ON a."identityId"=w.id
     WHERE "AssistantUnitPersonality".id=NEW.id AND p.id=NEW."profileId" AND w.id=NEW."botIdentityId";
   END IF;
   INSERT INTO "AssistantVoiceAssignment" ("botIdentityId","profileId","voiceId") VALUES (NEW."botIdentityId",NEW."profileId",NEW.id)
     ON CONFLICT ("botIdentityId","profileId") DO NOTHING;
 END IF;
 RETURN NEW;
END $function$
;
CREATE OR REPLACE FUNCTION public.wabp_legacy_voice_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
 IF NEW."sourceBotIdentityId" IS NULL AND NEW."sourceUnitId" IS NULL THEN
   SELECT v."botIdentityId", v."unitId" INTO NEW."sourceBotIdentityId", NEW."sourceUnitId"
     FROM "AssistantUnitPersonality" v WHERE v.id=NEW."profileId";
 END IF;
 RETURN NEW;
END $function$
;
COMMIT;
