-- Apply only against the verified predecessor. Column renames retain keys and data.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public."AccessRestriction" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."ActionRateLimit" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."AssistantHumourCandidate" RENAME COLUMN "sourceScopeId" TO "sourceUnitId";
ALTER TABLE public."AssistantPersonalityRoom" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."AssistantScopeEvidence" RENAME COLUMN "sourceScopeId" TO "sourceUnitId";
ALTER TABLE public."AssistantScopePersonality" RENAME COLUMN "scopeId" TO "profileId";
ALTER TABLE public."AssistantThread" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."AssistantThreadMessage" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."AssistantVoiceAssignment" RENAME COLUMN "scopeId" TO "profileId";
ALTER TABLE public."AuditLog" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."FlowNativeEvent" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."FlowSession" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."IdentityAccessRecord" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."LanguagePackInstallation" RENAME COLUMN "scopeId" TO "subjectId";
ALTER TABLE public."OperationalWork" RENAME COLUMN "observedScopeId" TO "observedUnitId";
ALTER TABLE public."PluginCrewItem" RENAME COLUMN "sourceScopeId" TO "sourceUnitId";
ALTER TABLE public."PluginDataRecord" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."PluginIdentityConfig" RENAME COLUMN "scopeId" TO "botProfileId";
ALTER TABLE public."PluginInstance" RENAME COLUMN "scopeId" TO "botProfileId";
ALTER TABLE public."PluginQuotaUsage" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."Scope" RENAME COLUMN "parentScopeId" TO "parentProfileId";
ALTER TABLE public."ScopeAccountTransfer" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."ScopeGroup" RENAME COLUMN "scopeId" TO "botProfileId";
ALTER TABLE public."WaChatArchiveScopeLink" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."WorkflowRun" RENAME COLUMN "scopeId" TO "unitId";
ALTER TABLE public."AccessRestriction" RENAME CONSTRAINT "AccessRestriction_scopeId_fkey" TO "AccessRestriction_unitId_fkey";
ALTER TABLE public."AssistantScopePersonality" RENAME CONSTRAINT "AssistantScopePersonality_scopeId_fkey" TO "AssistantScopePersonality_profileId_fkey";
ALTER TABLE public."AssistantThread" RENAME CONSTRAINT "AssistantThread_scopeId_fkey" TO "AssistantThread_unitId_fkey";
ALTER TABLE public."AssistantThreadMessage" RENAME CONSTRAINT "AssistantThreadMessage_scopeId_fkey" TO "AssistantThreadMessage_unitId_fkey";
ALTER TABLE public."AssistantVoiceAssignment" RENAME CONSTRAINT "AssistantVoiceAssignment_scopeId_fkey" TO "AssistantVoiceAssignment_profileId_fkey";
ALTER TABLE public."AuditLog" RENAME CONSTRAINT "AuditLog_scopeId_fkey" TO "AuditLog_unitId_fkey";
ALTER TABLE public."FlowNativeEvent" RENAME CONSTRAINT "FlowNativeEvent_binding_owner_scopeId_eventKey_key" TO "FlowNativeEvent_binding_owner_unitId_eventKey_key";
ALTER TABLE public."FlowSession" RENAME CONSTRAINT "FlowSession_scopeId_fkey" TO "FlowSession_unitId_fkey";
ALTER TABLE public."IdentityAccessRecord" RENAME CONSTRAINT "IdentityAccessRecord_scopeId_fkey" TO "IdentityAccessRecord_unitId_fkey";
ALTER TABLE public."PluginIdentityConfig" RENAME CONSTRAINT "PluginIdentityConfig_scopeId_fkey" TO "PluginIdentityConfig_botProfileId_fkey";
ALTER TABLE public."PluginInstance" RENAME CONSTRAINT "PluginInstance_scopeId_fkey" TO "PluginInstance_botProfileId_fkey";
ALTER TABLE public."PluginQuotaUsage" RENAME CONSTRAINT "PluginQuotaUsage_scopeId_fkey" TO "PluginQuotaUsage_unitId_fkey";
ALTER TABLE public."Scope" RENAME CONSTRAINT "Scope_parentScopeId_fkey" TO "Scope_parentProfileId_fkey";
ALTER TABLE public."ScopeGroup" RENAME CONSTRAINT "ScopeGroup_scopeId_fkey" TO "ScopeGroup_botProfileId_fkey";
ALTER INDEX public."AssistantPersonalityRoom_botIdentityId_scopeId_groupWid_key" RENAME TO "AssistantPersonalityRoom_botIdentityId_unitId_groupWid_key";
ALTER INDEX public."AssistantScopePersonality_botIdentityId_scopeId_key" RENAME TO "AssistantScopePersonality_botIdentityId_profileId_key";
ALTER INDEX public."AssistantScopePersonality_scopeId_idx" RENAME TO "AssistantScopePersonality_profileId_idx";
ALTER INDEX public."AssistantThread_runtimeBindingId_scopeId_lastActivityAt_idx" RENAME TO "AssistantThread_runtimeBindingId_unitId_lastActivityAt_idx";
ALTER INDEX public."AssistantThread_scopeId_expiresAt_idx" RENAME TO "AssistantThread_unitId_expiresAt_idx";
ALTER INDEX public."AssistantThreadMessage_scopeId_expiresAt_idx" RENAME TO "AssistantThreadMessage_unitId_expiresAt_idx";
ALTER INDEX public."AuditLog_scopeId_createdAt_idx" RENAME TO "AuditLog_unitId_createdAt_idx";
ALTER INDEX public."IdentityAccessRecord_runtimeBindingId_scopeId_plane_active_idx" RENAME TO "IdentityAccessRecord_runtimeBindingId_unitId_plane_active_idx";
ALTER INDEX public."IdentityAccessRecord_scopeId_plane_active_idx" RENAME TO "IdentityAccessRecord_unitId_plane_active_idx";
ALTER INDEX public."LanguagePackInstallation_scopeKind_scopeId_locale_enabled_idx" RENAME TO "LanguagePackInstallation_scopeKind_subjectId_locale_enabled_idx";
ALTER INDEX public."PluginDataRecord_pluginId_scopeId_key_key" RENAME TO "PluginDataRecord_pluginId_unitId_key_key";
ALTER INDEX public."PluginDataRecord_scopeId_idx" RENAME TO "PluginDataRecord_unitId_idx";
ALTER INDEX public."PluginIdentityConfig_scopeId_idx" RENAME TO "PluginIdentityConfig_botProfileId_idx";
ALTER INDEX public."PluginIdentityConfig_whatsAppAccountId_scopeId_idx" RENAME TO "PluginIdentityConfig_whatsAppAccountId_botProfileId_idx";
ALTER INDEX public."PluginInstance_pluginId_scopeId_key" RENAME TO "PluginInstance_pluginId_botProfileId_key";
ALTER INDEX public."PluginInstance_scopeId_enabled_idx" RENAME TO "PluginInstance_botProfileId_enabled_idx";
ALTER INDEX public."PluginQuotaUsage_runtimeBindingId_scopeId_periodKind_period_idx" RENAME TO "PluginQuotaUsage_runtimeBindingId_unitId_periodKind_period_idx";
ALTER INDEX public."PluginQuotaUsage_scopeId_periodKind_periodKey_idx" RENAME TO "PluginQuotaUsage_unitId_periodKind_periodKey_idx";
ALTER INDEX public."Scope_parentScopeId_idx" RENAME TO "Scope_parentProfileId_idx";
ALTER INDEX public."Scope_whatsAppAccountId_parentScopeId_idx" RENAME TO "Scope_whatsAppAccountId_parentProfileId_idx";
ALTER INDEX public."ScopeAccountTransfer_scopeId_createdAt_idx" RENAME TO "ScopeAccountTransfer_unitId_createdAt_idx";
ALTER INDEX public."ScopeGroup_scopeId_groupId_key" RENAME TO "ScopeGroup_botProfileId_groupId_key";
ALTER INDEX public."WaChatArchiveScopeLink_runtimeBindingId_scopeId_chatId_idx" RENAME TO "WaChatArchiveScopeLink_runtimeBindingId_unitId_chatId_idx";
CREATE OR REPLACE FUNCTION public."cascadeI18nIdentitySubjects"()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  DELETE FROM "LocalePreference"
  WHERE "subjectKind" = 'IDENTITY' AND "subjectId" = OLD."id";

  DELETE FROM "LanguagePackInstallation"
  WHERE "scopeKind" = 'IDENTITY' AND "subjectId" = OLD."id";

  RETURN OLD;
END;
$function$;
CREATE OR REPLACE FUNCTION public."enforceLanguagePackIdentityScope"()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW."scopeKind" = 'IDENTITY'
     AND NOT EXISTS (
       SELECT 1 FROM "WaIdentity" identity WHERE identity."id" = NEW."subjectId"
     ) THEN
    RAISE EXCEPTION 'LanguagePackInstallation IDENTITY scope % is not an authoritative WaIdentity id.', NEW."subjectId"
      USING ERRCODE = '23503',
            CONSTRAINT = 'LanguagePackInstallation_identity_scope_fkey';
  END IF;
  RETURN NEW;
END;
$function$;
CREATE OR REPLACE FUNCTION public.wabp_archive_scope_link_open(p_group_id text, p_scope_id text, p_evidence text)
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
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId" AND "unitId" = p_scope_id AND "validUntil" IS NULL) THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId") THEN starts_at := clock_timestamp(); END IF;

  SELECT metadata."linkedParentChatId", metadata."isHidden", metadata."visibilityObservedAt"
    INTO linked_parent, hidden, visibility_observed_at
  FROM "GroupCommunityMetadata" metadata
  WHERE metadata."groupId" = p_group_id;
  IF linked_parent IS NULL THEN
    SELECT parent."chatId" INTO linked_parent
    FROM "ScopeGroup" scope_group
    JOIN "GroupRegistry" parent ON parent."id" = scope_group."inheritedFromCommunityGroupId"
    WHERE scope_group."groupId" = p_group_id AND EXISTS (SELECT 1 FROM "UnitChat" uc WHERE uc."chatId" = g."chatId" AND uc."unitId" = p_scope_id)
    LIMIT 1;
  END IF;

  INSERT INTO "WaChatArchiveScopeLink" (
    "id", "whatsAppAccountId", "runtimeBindingId", "chatId", "unitId", "displayName",
    "linkedParentChatId", "isHidden", "visibilityObservedAt", "validFrom", "provenance", "evidenceKey"
  ) VALUES (
    md5(random()::TEXT || clock_timestamp()::TEXT), account_id, g."runtimeBindingId", g."chatId", p_scope_id, g."displayName",
    linked_parent, hidden, visibility_observed_at, starts_at, 'scope-lifecycle', p_evidence || ':' || clock_timestamp()::TEXT
  );
END $function$;
CREATE OR REPLACE FUNCTION public.wabp_archive_unit_chat_changed()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE g RECORD;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp()
      WHERE "chatId" = OLD."chatId" AND "unitId" = OLD."unitId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    FOR g IN SELECT id FROM "GroupRegistry" WHERE "chatId" = NEW."chatId" AND "enrollmentStatus" = 'ENROLLED' AND NOT "standsAside" LOOP
      PERFORM wabp_archive_scope_link_open(g.id, NEW."unitId", 'unit:' || NEW.id);
    END LOOP;
  END IF;
  RETURN NULL;
END $function$;
CREATE OR REPLACE FUNCTION public.wabp_legacy_voice_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
 IF NEW."botIdentityId" IS NOT NULL AND NEW."profileId" IS NOT NULL THEN
   IF NEW.name = 'Voice' THEN
     UPDATE "AssistantScopePersonality" SET name = p.name || ' · ' || COALESCE(a."displayName", NEW."botIdentityId"),
       "replyStyle" = i."configJson"->'replyStyle'
     FROM "Scope" p LEFT JOIN "PluginInstance" i ON i."botProfileId"=p.id AND i."pluginId"='official.nl-assistant',
       "WaIdentity" w LEFT JOIN "WhatsAppAccount" a ON a."identityId"=w.id
     WHERE "AssistantScopePersonality".id=NEW.id AND p.id=NEW."profileId" AND w.id=NEW."botIdentityId";
   END IF;
   INSERT INTO "AssistantVoiceAssignment" ("botIdentityId","profileId","voiceId") VALUES (NEW."botIdentityId",NEW."profileId",NEW.id)
     ON CONFLICT ("botIdentityId","profileId") DO NOTHING;
 END IF;
 RETURN NEW;
END $function$;
CREATE OR REPLACE FUNCTION public.wabp_legacy_voice_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
 IF NEW."sourceBotIdentityId" IS NULL AND NEW."sourceUnitId" IS NULL THEN
   SELECT v."botIdentityId", v."unitId" INTO NEW."sourceBotIdentityId", NEW."sourceUnitId"
     FROM "AssistantScopePersonality" v WHERE v.id=NEW."profileId";
 END IF;
 RETURN NEW;
END $function$;
COMMIT;
