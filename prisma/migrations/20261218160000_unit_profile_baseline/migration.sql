SET check_function_bodies = false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wabp_lifecycle_broker') THEN
    CREATE ROLE wabp_lifecycle_broker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'wabp_lifecycle_agent') THEN
    CREATE ROLE wabp_lifecycle_agent LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;
  END IF;
END
$$;

ALTER ROLE wabp_lifecycle_broker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT -1;
ALTER ROLE wabp_lifecycle_agent LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4;
ALTER ROLE wabp_lifecycle_broker RESET ALL;
ALTER ROLE wabp_lifecycle_agent RESET ALL;
ALTER ROLE wabp_lifecycle_agent SET default_transaction_read_only = on;
ALTER ROLE wabp_lifecycle_agent SET statement_timeout = '5s';
ALTER ROLE wabp_lifecycle_agent SET search_path = pg_catalog, public;


REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT wabp_lifecycle_broker TO wabp_lifecycle_agent;


CREATE TYPE public."AssistantLearningMode" AS ENUM (
    'REVIEW',
    'LOCAL',
    'SHARED',
    'PAUSED'
);

CREATE TYPE public."AssistantScopeLearningMode" AS ENUM (
    'REVIEW',
    'ACTIVE',
    'PAUSED'
);

CREATE TYPE public."ChatContext" AS ENUM (
    'PRIVATE',
    'GROUP'
);

CREATE TYPE public."ConfigRestartRequirement" AS ENUM (
    'NO_RESTART',
    'RUNTIME_RESTART',
    'PLATFORM_RESTART'
);

CREATE TYPE public."EnrollmentStatus" AS ENUM (
    'DISCOVERED',
    'ENROLLED',
    'IGNORED',
    'LEFT'
);

CREATE TYPE public."FlowPromptStatus" AS ENUM (
    'PENDING_DELIVERY',
    'OPEN',
    'LOCKED',
    'CANCELLED',
    'EXPIRED'
);

CREATE TYPE public."FlowSessionStatus" AS ENUM (
    'ACTIVE',
    'COMPLETED',
    'CANCELLED',
    'EXPIRED'
);

CREATE TYPE public."JobRecordStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'COMPLETED',
    'FAILED'
);

CREATE TYPE public."KnownAccessPlane" AS ENUM (
    'GROUP_ADMIN',
    'GROUP_MEMBER'
);

CREATE TYPE public."KnownAccessSourceKind" AS ENUM (
    'MANAGED_GROUP_MEMBER',
    'MANAGED_GROUP_ADMIN',
    'MANUAL'
);

CREATE TYPE public."LocalePreferenceSubjectKind" AS ENUM (
    'GLOBAL',
    'SCOPE',
    'GROUP',
    'IDENTITY'
);

CREATE TYPE public."ManagementMode" AS ENUM (
    'OBSERVE',
    'ASSIST',
    'MANAGE'
);

CREATE TYPE public."OutboxDeliveryClass" AS ENUM (
    'INTERACTIVE',
    'BACKGROUND'
);

CREATE TYPE public."OutboxStatus" AS ENUM (
    'PENDING',
    'RETRYING',
    'SENT',
    'FAILED'
);

CREATE TYPE public."PluginInstallationStatus" AS ENUM (
    'INSTALLED',
    'FAILED',
    'REMOVED',
    'REMOVING'
);

CREATE TYPE public."PluginMigrationStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'APPLIED',
    'FAILED'
);

CREATE TYPE public."PluginRuntimeActivationState" AS ENUM (
    'LOADING',
    'ACTIVE',
    'FAILED',
    'STOPPED',
    'DRAINING'
);

CREATE TYPE public."PluginRuntimeConsumerKind" AS ENUM (
    'ACCOUNT_RUNTIME',
    'STANDALONE_WORKER'
);

CREATE TYPE public."PluginSourceKind" AS ENUM (
    'BUNDLED',
    'DIRECTORY',
    'ARCHIVE',
    'NPM',
    'GIT'
);

CREATE TYPE public."PluginTrustLevel" AS ENUM (
    'OFFICIAL',
    'VERIFIED',
    'LOCAL_DEV',
    'UNSAFE'
);

CREATE TYPE public."PollSelectionRule" AS ENUM (
    'SINGLE',
    'MULTIPLE'
);

CREATE TYPE public."ScopeKind" AS ENUM (
    'GLOBAL',
    'GROUP_BUNDLE',
    'STANDALONE_GROUP',
    'SINGLE_GROUP'
);

CREATE TYPE public."UnitChatOrigin" AS ENUM (
    'ROOT',
    'GOVERNOR_DERIVED',
    'GOVERNOR_ADOPTED',
    'DIRECT'
);

CREATE TYPE public."UnitKind" AS ENUM (
    'ACCOUNT',
    'COMMUNITY',
    'GROUP',
    'PERSONAL'
);

CREATE TYPE public."WhatsAppGroupDeparture" AS ENUM (
    'LEFT',
    'REMOVED',
    'UNKNOWN'
);

CREATE TYPE public."WhatsAppProviderLinkStatus" AS ENUM (
    'UNLINKED',
    'LINKING',
    'LINKED',
    'MISMATCHED',
    'ERROR'
);

CREATE TYPE public."WhatsAppSessionRole" AS ENUM (
    'ACTIVE_ROUTED',
    'ARCHIVE_ONLY',
    'STANDBY',
    'DISABLED'
);

CREATE TYPE public."WhatsAppSessionState" AS ENUM (
    'STARTING',
    'QR_WAITING',
    'PAIRING_CODE_WAITING',
    'READY',
    'UNLINKING',
    'UNLINKED',
    'DISCONNECTED',
    'FAILED'
);

CREATE FUNCTION public."cascadeI18nIdentitySubjects"() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  DELETE FROM "LocalePreference"
  WHERE "subjectKind" = 'IDENTITY' AND "subjectId" = OLD."id";

  DELETE FROM "LanguagePackInstallation"
  WHERE "scopeKind" = 'IDENTITY' AND "subjectId" = OLD."id";

  RETURN OLD;
END;
$$;

CREATE FUNCTION public."enforceLanguagePackIdentityScope"() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
$$;

CREATE FUNCTION public."enforceLocalePreferenceIdentitySubject"() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."subjectKind" = 'IDENTITY'
     AND NOT EXISTS (
       SELECT 1 FROM "WaIdentity" identity WHERE identity."id" = NEW."subjectId"
     ) THEN
    RAISE EXCEPTION 'LocalePreference IDENTITY subject % is not an authoritative WaIdentity id.', NEW."subjectId"
      USING ERRCODE = '23503',
            CONSTRAINT = 'LocalePreference_identity_subject_fkey';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.enforce_wa_identity_alias_wid_ownership() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  conflicting_identity_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."wid", 7649231::bigint));

  SELECT identity."id"
  INTO conflicting_identity_id
  FROM "WaIdentity" identity
  WHERE identity."wid" = NEW."wid"
    AND identity."id" <> NEW."identityId"
  LIMIT 1;

  IF conflicting_identity_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Authoritative identity address conflict for WID %: alias identity % conflicts with primary identity %',
      NEW."wid", NEW."identityId", conflicting_identity_id
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION public.enforce_wa_identity_primary_wid_ownership() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  conflicting_identity_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."wid", 7649231::bigint));

  SELECT alias."identityId"
  INTO conflicting_identity_id
  FROM "WaIdentityAlias" alias
  WHERE alias."wid" = NEW."wid"
    AND alias."identityId" <> NEW."id"
  LIMIT 1;

  IF conflicting_identity_id IS NOT NULL THEN
    RAISE EXCEPTION
      'Authoritative identity address conflict for WID %: primary identity % conflicts with alias identity %',
      NEW."wid", NEW."id", conflicting_identity_id
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION public.prevent_retired_binding() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "WhatsAppAccount" WHERE id=NEW."whatsAppAccountId" AND "retiredAt" IS NOT NULL)
    THEN RAISE EXCEPTION 'This WhatsApp account is retired'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.protect_retired_sender() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD."retiredAt" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW."retiredAt" IS NOT NULL)
    THEN RAISE EXCEPTION 'Restore this retired WhatsApp account before using it'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.wabp_account_default_unit() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO "Unit"(id, kind, name, "whatsAppAccountId", "createdAt", "updatedAt")
    VALUES(NEW.id, 'ACCOUNT', NEW.name, NEW."whatsAppAccountId", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO NOTHING;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_archive_group_lifecycle() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE owner_id TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp()
      WHERE "runtimeBindingId" = OLD."runtimeBindingId" AND "chatId" = OLD."chatId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW."enrollmentStatus" = 'ENROLLED' AND NOT NEW."standsAside" THEN
    SELECT "unitId" INTO owner_id FROM "UnitChat" WHERE "chatId" = NEW."chatId";
    IF owner_id IS NOT NULL THEN PERFORM wabp_archive_scope_link_open(NEW.id, owner_id, 'registry:' || NEW.id); END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_archive_group_visibility_sync() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE registry "GroupRegistry"%ROWTYPE;
BEGIN
  SELECT * INTO registry FROM "GroupRegistry" WHERE "id" = NEW."groupId";
  IF NOT FOUND THEN RETURN NEW; END IF;
  UPDATE "WaChatArchiveScopeLink"
  SET "linkedParentChatId" = NEW."linkedParentChatId",
      "isHidden" = NEW."isHidden",
      "visibilityObservedAt" = NEW."visibilityObservedAt"
  WHERE "runtimeBindingId" = registry."runtimeBindingId" AND "chatId" = registry."chatId";
  RETURN NEW;
END $$;

CREATE FUNCTION public.wabp_archive_scope_link_open(p_group_id text, p_scope_id text, p_evidence text) RETURNS void
    LANGUAGE plpgsql
    AS $$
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
END $$;

CREATE FUNCTION public.wabp_archive_unit_chat_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
END $$;

CREATE FUNCTION public.wabp_chat_unit_ensure() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  chat RECORD;
  unit_id TEXT;
BEGIN
  SELECT g."chatId", g."displayName", b."whatsAppAccountId" INTO chat
  FROM "GroupRegistry" g LEFT JOIN "RuntimeBinding" b ON b."id" = g."runtimeBindingId"
  WHERE g."id" = NEW."groupId";
  IF chat."chatId" IS NULL OR EXISTS (SELECT 1 FROM "UnitChat" WHERE "chatId" = chat."chatId") THEN
    RETURN NULL;
  END IF;
  unit_id := 'unit-' || md5('unit:' || chat."chatId");
  INSERT INTO "Unit" ("id", "kind", "name", "whatsAppAccountId", "rootChatId", "createdAt", "updatedAt")
  VALUES (unit_id, 'GROUP', COALESCE(NULLIF(chat."displayName", ''), chat."chatId"), chat."whatsAppAccountId", chat."chatId",
          CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  ON CONFLICT ("id") DO NOTHING;
  INSERT INTO "UnitChat" ("id", "unitId", "chatId", "origin", "createdAt", "updatedAt")
  VALUES (md5('unit-chat:' || chat."chatId"), unit_id, chat."chatId", 'DIRECT', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  ON CONFLICT ("chatId") DO NOTHING;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.wabp_cleanup_orphan_flow_continuation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."flowSessionId" IS NULL AND NEW."resumedSessionId" IS NULL THEN
    DELETE FROM "FlowContinuation" WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_companion_routes_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  UPDATE "WhatsmeowRouteRevision" SET revision = revision + 1 WHERE id = 1;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.wabp_fence_profile_mode() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Shared profiles are permanent';
END $$;

CREATE FUNCTION public.wabp_legacy_voice_assignment() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
END $$;

CREATE FUNCTION public.wabp_legacy_voice_source() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
 IF NEW."sourceBotIdentityId" IS NULL AND NEW."sourceUnitId" IS NULL THEN
   SELECT v."botIdentityId", v."unitId" INTO NEW."sourceBotIdentityId", NEW."sourceUnitId"
     FROM "AssistantScopePersonality" v WHERE v.id=NEW."profileId";
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.wabp_stats_address(wid text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $_$
  SELECT regexp_replace(regexp_replace(wid, ':[0-9]+@','@'), '@s\.whatsapp\.net$', '@c.us')
$_$;

CREATE FUNCTION public.wabp_stats_binding_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW."whatsAppSessionId"=OLD."whatsAppSessionId" THEN RETURN NULL; END IF;
  INSERT INTO "StatisticPolicy" VALUES ('binding/'||NEW.id,clock_timestamp() AT TIME ZONE 'UTC',to_jsonb(NEW."whatsAppSessionId"))
    ON CONFLICT(kind,since) DO UPDATE SET document=EXCLUDED.document;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_disconnect() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM wabp_stats_emit(b.id,'',NULL,COALESCE(NEW."disconnectedAt",NEW."updatedAt"),'disconnects',
    NEW.id || '/' || NEW."updatedAt"::text) FROM "RuntimeBinding" b WHERE b."whatsAppSessionId"=NEW.id;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_emit(b text, chat text, sender text, event_at timestamp without time zone, m text, identity text, label text DEFAULT ''::text, duration bigint DEFAULT 0, origin text DEFAULT NULL::text) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE category text; crew_id text; group_chat text; event_key text;
BEGIN
  IF event_at IS NULL OR event_at < (now() AT TIME ZONE 'UTC')-interval '90 days' THEN RETURN; END IF;
  category := wabp_stats_traffic(b,chat,sender,event_at);
  IF origin='fixture' THEN category:='fixture';
  ELSIF origin='unclassified' AND category='production' THEN category:='unclassified'; END IF;
  SELECT document->>b INTO crew_id FROM "StatisticPolicy" WHERE kind='runtime.crews.v1' AND since<=event_at
    ORDER BY since DESC LIMIT 1;
  group_chat := CASE WHEN chat LIKE '%@g.us' THEN chat ELSE '' END;
  event_key := CASE WHEN m='messages' AND group_chat<>'' THEN group_chat ELSE b END;
  INSERT INTO "StatisticInput"(at,binding,crew,traffic,metric,source,room,detail,millis)
  VALUES(event_at,b,COALESCE(crew_id,''),category,m,encode(sha256(convert_to(jsonb_build_array(event_key,identity)::text,'UTF8')),'hex'),
    group_chat,label,greatest(0,duration));
END $$;

CREATE FUNCTION public.wabp_stats_fact_at(k text, at_time timestamp without time zone) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
  SELECT NULLIF(document, 'null'::jsonb) FROM "StatisticPolicy"
  WHERE kind = k AND since <= at_time ORDER BY since DESC LIMIT 1
$$;

CREATE FUNCTION public.wabp_stats_import_page(batch integer) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE task "StatisticImport"%ROWTYPE; rec record; n integer:=0;
BEGIN
  SELECT * INTO task FROM "StatisticImport" WHERE NOT done ORDER BY binding,kind
    LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF task.kind='messages' THEN
    FOR rec IN SELECT id,timestamp AS at,"chatId","authorWid","waMsgId" FROM "WaMessage"
      WHERE "runtimeBindingId"=task.binding AND "archiveDisposition"='user_content'
      AND (timestamp,id)>(task.cursor_at,task.cursor_id) AND timestamp<task.cutoff ORDER BY timestamp,id LIMIT batch
    LOOP
      PERFORM wabp_stats_message(task.binding,rec."chatId",rec."authorWid",rec.at,rec."waMsgId");
      task.cursor_at:=rec.at; task.cursor_id:=rec.id; n:=n+1;
    END LOOP;
  ELSE
    FOR rec IN SELECT id,"sentAt","chatId","lastError","createdAt","payloadJson"->>'statisticsTraffic' AS origin
      FROM "OutboxMessage" WHERE "runtimeBindingId"=task.binding AND status='SENT'
      AND ("sentAt",id)>(task.cursor_at,task.cursor_id) AND "sentAt"<task.cutoff ORDER BY "sentAt",id LIMIT batch
    LOOP
      PERFORM wabp_stats_emit(task.binding,rec."chatId",NULL,rec."sentAt",
        CASE WHEN rec."lastError" LIKE 'Handed to crew worker %' THEN 'handoffs' ELSE 'sent' END,rec.id,'',
        (extract(epoch FROM rec."sentAt"-rec."createdAt")*1000)::bigint,rec.origin);
      task.cursor_at:=rec."sentAt"; task.cursor_id:=rec.id; n:=n+1;
    END LOOP;
  END IF;
  UPDATE "StatisticImport" SET cursor_at=task.cursor_at,cursor_id=task.cursor_id,done=n<batch
    WHERE binding=task.binding AND kind=task.kind;
  RETURN 1;
END $$;

CREATE FUNCTION public.wabp_stats_mark_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.key LIKE 'chat.fixture/%' AND (TG_OP = 'DELETE' OR OLD.key <> NEW.key) THEN
    PERFORM wabp_stats_record_fact(OLD.key, NULL);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.key LIKE 'chat.fixture/%' AND
    (TG_OP = 'INSERT' OR OLD.key <> NEW.key OR OLD."valueJson"->'fixture' IS DISTINCT FROM NEW."valueJson"->'fixture') THEN
    PERFORM wabp_stats_record_fact(NEW.key, CASE WHEN jsonb_typeof(NEW."valueJson"->'fixture') = 'boolean' THEN NEW."valueJson"->'fixture' END);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_message(b text, chat text, sender text, event_at timestamp without time zone, wa_id text) RETURNS void
    LANGUAGE sql
    AS $$
  SELECT wabp_stats_emit(b,chat,sender,event_at,'messages',
    CASE WHEN wa_id ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(wa_id,'_',3) ELSE wa_id END)
$$;

CREATE FUNCTION public.wabp_stats_message_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD."archiveDisposition" IS DISTINCT FROM 'user_content' THEN
    PERFORM wabp_stats_message(NEW."runtimeBindingId",NEW."chatId",NEW."authorWid",NEW.timestamp,NEW."waMsgId");
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_native_parent_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE k text;
BEGIN
  IF TG_TABLE_NAME = 'GroupRegistry' THEN
    PERFORM wabp_stats_record_fact('chat.parent/' || OLD."runtimeBindingId" || '/' || OLD."chatId", NULL);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."linkedParentChatId" IS NOT DISTINCT FROM OLD."linkedParentChatId" THEN RETURN NULL; END IF;
  SELECT 'chat.parent/' || g."runtimeBindingId" || '/' || g."chatId" INTO k FROM "GroupRegistry" g
    WHERE g.id = CASE WHEN TG_OP = 'DELETE' THEN OLD."groupId" ELSE NEW."groupId" END;
  IF k IS NOT NULL THEN PERFORM wabp_stats_record_fact(k, CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW."linkedParentChatId") END); END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_outbox_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE m text; event_at timestamp; duration bigint:=0; identity text:=NEW.id;
BEGIN
  event_at:=clock_timestamp() AT TIME ZONE 'UTC';
  IF NEW.status='SENT' AND OLD.status<>'SENT' THEN
    m:=CASE WHEN NEW."lastError" LIKE 'Handed to crew worker %' THEN 'handoffs' ELSE 'sent' END;
    event_at:=COALESCE(NEW."sentAt",event_at);
    duration:=(extract(epoch FROM event_at-NEW."createdAt")*1000)::bigint;
  ELSIF NEW.status='FAILED' AND OLD.status<>'FAILED' THEN
    m:=CASE WHEN NEW."lastError"='Not sent by the crew worker in time; back with the employer.' THEN 'reclaimed' ELSE 'failed' END;
    identity:=NEW.id || '/' || event_at::text;
  ELSIF NEW.status='RETRYING' AND NEW.attempts=OLD.attempts AND NEW.attempts>0 AND NEW."lastError" IS NOT NULL
    AND NEW."lastError" NOT LIKE 'Private message held%' AND NEW."nextAttemptAt" IS DISTINCT FROM OLD."nextAttemptAt" THEN
    m:='retries'; identity:=NEW.id || '/' || NEW.attempts::text || '/' || NEW."nextAttemptAt"::text;
  ELSE RETURN NULL; END IF;
  PERFORM wabp_stats_emit(NEW."runtimeBindingId",NEW."chatId",NULL,event_at,m,identity,'',duration,NEW."payloadJson"->>'statisticsTraffic');
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_outbox_origin() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE traffic text;
BEGIN
  traffic:=wabp_stats_traffic(NEW."runtimeBindingId",NEW."chatId",NULL,NEW."createdAt");
  IF NEW."payloadJson"->>'statisticsTraffic'='fixture' OR traffic='fixture' THEN traffic:='fixture';
  ELSIF NEW."payloadJson"->>'statisticsTraffic'='unclassified' THEN traffic:='unclassified'; END IF;
  IF traffic<>'production' THEN
    NEW."payloadJson":=NEW."payloadJson" || jsonb_build_object('statisticsTraffic',traffic);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.wabp_stats_policy_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW."valueJson" IS NOT DISTINCT FROM OLD."valueJson" THEN RETURN NULL; END IF;
  IF TG_OP='DELETE' THEN
    PERFORM wabp_stats_save_policy(OLD.key,CASE WHEN OLD.key='runtime.crews.v1' THEN '{}'::jsonb ELSE '[]'::jsonb END,clock_timestamp() AT TIME ZONE 'UTC');
  ELSE
    PERFORM wabp_stats_save_policy(NEW.key,NEW."valueJson",clock_timestamp() AT TIME ZONE 'UTC');
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_record_fact(k text, value jsonb) RETURNS void
    LANGUAGE sql
    AS $$
  INSERT INTO "StatisticPolicy"(kind, since, document)
  VALUES (k, clock_timestamp() AT TIME ZONE 'UTC', COALESCE(value, 'null'::jsonb))
  ON CONFLICT(kind, since) DO UPDATE SET document = EXCLUDED.document
$$;

CREATE FUNCTION public.wabp_stats_resolve_targets(targets jsonb, previous jsonb) RETURNS jsonb
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(jsonb_agg(CASE WHEN t ? 'groupName' AND resolved.chat IS NOT NULL
    THEN t || jsonb_build_object('groupChatId',resolved.chat) ELSE t - 'groupChatId' END), '[]'::jsonb)
  FROM jsonb_array_elements(targets) t
  LEFT JOIN LATERAL (
    SELECT COALESCE(
      (SELECT g."chatId" FROM "GroupRegistry" g JOIN "RuntimeBinding" b ON b.id=g."runtimeBindingId"
       WHERE b."whatsAppSessionId"=t->>'sessionId' AND g."chatId"=t->>'groupChatId' AND g."displayName"=t->>'groupName' LIMIT 1),
      (SELECT p->>'groupChatId' FROM jsonb_array_elements(previous) p
       WHERE p->>'sessionId'=t->>'sessionId' AND p->>'groupName'=t->>'groupName' LIMIT 1),
      (SELECT min(g."chatId") FROM "GroupRegistry" g JOIN "RuntimeBinding" b ON b.id=g."runtimeBindingId"
       WHERE b."whatsAppSessionId"=t->>'sessionId' AND g."displayName"=t->>'groupName'
       HAVING count(DISTINCT g."chatId")=1)
    ) AS chat
  ) resolved ON true
$$;

CREATE FUNCTION public.wabp_stats_rollup(batch integer) RETURNS integer
    LANGUAGE sql
    AS $$
  WITH pending AS (
    SELECT id FROM "StatisticInput" ORDER BY id LIMIT batch FOR UPDATE SKIP LOCKED
  ), taken AS (
    DELETE FROM "StatisticInput" i USING pending p WHERE i.id=p.id RETURNING i.*
  ), scopes AS (
    SELECT DISTINCT ON (scope,traffic,metric,source) scope,t.*
    FROM taken t CROSS JOIN LATERAL unnest(ARRAY['all','account/'||binding,
      CASE WHEN crew<>'' THEN 'crew/'||crew END]) AS s(scope)
    WHERE scope IS NOT NULL ORDER BY scope,traffic,metric,source,at,id
  ), novel AS (
    INSERT INTO "StatisticSeen" SELECT scope,traffic,metric,source,at FROM scopes
    ORDER BY scope,traffic,metric,source ON CONFLICT DO NOTHING RETURNING scope,traffic,metric,source
  ), rolled AS (
    INSERT INTO "StatisticHour" SELECT s.scope,s.traffic,date_trunc('hour',s.at),s.metric,s.room,s.detail,
      count(*),sum(s.millis) FROM scopes s JOIN novel USING(scope,traffic,metric,source)
    GROUP BY 1,2,3,4,5,6 ORDER BY 1,2,3,4,5,6
    ON CONFLICT(scope,traffic,hour,metric,room,detail) DO UPDATE SET
      count="StatisticHour".count+EXCLUDED.count,millis="StatisticHour".millis+EXCLUDED.millis
  ) SELECT count(*)::integer FROM taken
$$;

CREATE FUNCTION public.wabp_stats_save_policy(k text, setting_value jsonb, effective timestamp without time zone) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE doc jsonb;
BEGIN
  IF k='runtime.crews.v1' THEN
    -- Keep enough information to name a crew after the operator removes it.
    INSERT INTO "StatisticPolicy" SELECT 'crew-directory', effective,
      COALESCE(jsonb_object_agg(crew->>'id',jsonb_build_object('employer',crew->>'employerBindingId',
        'members',COALESCE((SELECT jsonb_agg(w->>'bindingId') FROM jsonb_array_elements(crew->'workers') w),'[]'))),'{}'::jsonb)
      FROM jsonb_array_elements(setting_value->'crews') crew WHERE crew ? 'id'
      ON CONFLICT(kind,since) DO UPDATE SET document=EXCLUDED.document;
    SELECT COALESCE(jsonb_object_agg(member,crew->>'id'),'{}'::jsonb) INTO doc
    FROM jsonb_array_elements(setting_value->'crews') crew CROSS JOIN LATERAL
      (SELECT crew->>'employerBindingId' AS member UNION ALL
       SELECT w->>'bindingId' FROM jsonb_array_elements(crew->'workers') w) members WHERE member IS NOT NULL;
  ELSE
    SELECT jsonb_build_object(
      'sessions',COALESCE(jsonb_agg(DISTINCT t->>'sessionId') FILTER (WHERE t->>'designated'='true'),'[]'),
      'groups',COALESCE(jsonb_agg(DISTINCT t->>'groupChatId') FILTER (WHERE t ? 'groupChatId'),'[]'),
      'unresolved',COALESCE(jsonb_agg(DISTINCT t->>'groupName') FILTER
         (WHERE t ? 'groupName' AND NOT t ? 'groupChatId'),'[]'),
      'ambiguousGroups',COALESCE((SELECT jsonb_agg(DISTINCT g."chatId") FROM jsonb_array_elements(setting_value) u
        JOIN "RuntimeBinding" b ON b."whatsAppSessionId"=u->>'sessionId'
        JOIN "GroupRegistry" g ON g."runtimeBindingId"=b.id AND g."displayName"=u->>'groupName'
        WHERE NOT u ? 'groupChatId'),'[]'),
      'identities',COALESCE(jsonb_agg(DISTINCT a."identityId") FILTER
         (WHERE t->>'designated'='true' AND a."identityId" IS NOT NULL),'[]'),
      'senders',COALESCE(jsonb_agg(DISTINCT wabp_stats_address(addresses.wid)) FILTER
         (WHERE t->>'designated'='true' AND addresses.wid IS NOT NULL),'[]')
    ) INTO doc FROM jsonb_array_elements(setting_value) t LEFT JOIN "WhatsAppSession" s ON s.id=t->>'sessionId'
      LEFT JOIN "WhatsAppAccount" a ON a.id=s."whatsAppAccountId"
      CROSS JOIN LATERAL unnest(ARRAY[a.wid,s.wid]) AS addresses(wid);
  END IF;
  INSERT INTO "StatisticPolicy" VALUES(k,effective,doc)
    ON CONFLICT(kind,since) DO UPDATE SET document=EXCLUDED.document;
END $$;

CREATE FUNCTION public.wabp_stats_stabilize_target() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW."valueJson" := wabp_stats_resolve_targets(NEW."valueJson",
    CASE WHEN TG_OP='UPDATE' THEN OLD."valueJson" ELSE '[]'::jsonb END);
  RETURN NEW;
END $$;

CREATE FUNCTION public.wabp_stats_traffic(b text, chat text, sender text, event_at timestamp without time zone) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN current_setting('wabp.statistics_origin',true)='fixture' THEN 'fixture'
    WHEN p.document->'sessions' ? (rb.document #>> '{}')
      OR p.document->'senders' ? wabp_stats_address(sender) OR p.document->'senders' ? wabp_stats_address(chat) THEN 'fixture'
    -- Transport LIDs can differ from the account's phone WID. Use the indexed
    -- identity mapping only when it was already known at the time of the event.
    WHEN EXISTS (SELECT 1 FROM "WaIdentityAlias" alias JOIN "WaIdentity" identity ON identity.id=alias."identityId"
      WHERE alias.wid IN (wabp_stats_address(sender),wabp_stats_address(chat),sender,chat)
        AND alias."firstSeenAt"<=event_at AND (p.document->'identities' ? identity.id
          OR p.document->'senders' ? wabp_stats_address(identity.wid))) THEN 'fixture'
    WHEN mark.value = 'true'::jsonb THEN 'fixture'
    WHEN mark.value = 'false'::jsonb THEN 'production'
    WHEN p.document IS NULL THEN 'unclassified'
    WHEN p.document->'groups' ? chat THEN 'fixture'
    WHEN rb.document IS NULL OR p.document->'ambiguousGroups' ? chat THEN 'unclassified'
    WHEN chat LIKE '%@g.us' AND jsonb_array_length(p.document->'unresolved')>0 AND NOT EXISTS
      (SELECT 1 FROM "GroupRegistry" g WHERE g."runtimeBindingId"=b AND g."chatId"=chat
       AND g."displayName" IS NOT NULL AND NOT p.document->'unresolved' ? g."displayName") THEN 'unclassified'
    ELSE 'production' END
  FROM (VALUES(1)) dummy(n) LEFT JOIN LATERAL (SELECT document FROM "StatisticPolicy" WHERE kind='binding/'||b
    AND since<=event_at ORDER BY since DESC LIMIT 1) rb ON true
  LEFT JOIN LATERAL (SELECT document FROM "StatisticPolicy" WHERE kind='whatsappWeb.compatibility.targets.v1'
    AND since<=event_at ORDER BY since DESC LIMIT 1) p ON true
  LEFT JOIN LATERAL (SELECT COALESCE(wabp_stats_fact_at('chat.fixture/' || chat, event_at),
    wabp_stats_fact_at('chat.fixture/' || COALESCE(
      wabp_stats_fact_at('unit.root/' || (wabp_stats_fact_at('chat.unit/' || chat,event_at) #>> '{}'),event_at) #>> '{}',
      wabp_stats_fact_at('chat.parent/' || b || '/' || chat,event_at) #>> '{}'), event_at)) AS value
    WHERE chat LIKE '%@g.us') mark ON true
$$;

CREATE FUNCTION public.wabp_stats_unit_chat_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR OLD."chatId" <> NEW."chatId") THEN
    PERFORM wabp_stats_record_fact('chat.unit/' || OLD."chatId", NULL);
  END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR (OLD."chatId", OLD."unitId") IS DISTINCT FROM (NEW."chatId", NEW."unitId")) THEN
    PERFORM wabp_stats_record_fact('chat.unit/' || NEW."chatId", to_jsonb(NEW."unitId"));
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_stats_unit_root_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."rootChatId" IS NOT NULL THEN PERFORM wabp_stats_record_fact('unit.root/' || OLD.id, NULL); END IF;
  ELSIF TG_OP = 'INSERT' OR (OLD.kind, OLD."rootChatId") IS DISTINCT FROM (NEW.kind, NEW."rootChatId") THEN
    PERFORM wabp_stats_record_fact('unit.root/' || NEW.id, CASE WHEN NEW.kind = 'COMMUNITY' THEN to_jsonb(NEW."rootChatId") END);
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.wabp_terminal_native_link() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW."linkedParentChatId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM "GroupRegistry" g JOIN "DismantledChat" d ON d."chatId"=g."chatId" WHERE g.id=NEW."groupId"
  ) THEN NEW."linkedParentChatId"=NULL; END IF;
  RETURN NEW;
END $$;

CREATE TABLE public."AccessRestriction" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "pluginId" text NOT NULL,
    ref text NOT NULL,
    capability text NOT NULL,
    "unitId" text NOT NULL,
    "identityId" text NOT NULL,
    "allowedGroupIds" jsonb DEFAULT '[]'::jsonb NOT NULL,
    reason text NOT NULL,
    "startedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "endsAt" timestamp(3) without time zone,
    "endedAt" timestamp(3) without time zone,
    active boolean DEFAULT true NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."AccountRestriction" (
    "accountId" text NOT NULL,
    kind text NOT NULL,
    source text NOT NULL,
    "enforcementType" text,
    "observedAt" timestamp(3) without time zone NOT NULL,
    "endsAt" timestamp(3) without time zone,
    active boolean NOT NULL
);

CREATE TABLE public."ActionRateLimit" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "actorIdentityId" text NOT NULL,
    action text NOT NULL,
    "unitId" text,
    "scopeKey" text DEFAULT ''::text NOT NULL,
    "lastAttemptAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."ArchiveMemberSession" (
    id text NOT NULL,
    "tokenHash" text NOT NULL,
    "csrfTokenHash" text NOT NULL,
    "identityId" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone
);

CREATE TABLE public."ArchiveSignInLink" (
    id text NOT NULL,
    "tokenHash" text NOT NULL,
    "identityId" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "usedAt" timestamp(3) without time zone
);

CREATE TABLE public."AssistantHumourCandidate" (
    id text NOT NULL,
    "profileId" text NOT NULL,
    "chatId" text NOT NULL,
    "targetId" text NOT NULL,
    "discoveredAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "nextCheckAt" timestamp(3) without time zone NOT NULL,
    "leaseUntil" timestamp(3) without time zone,
    "inputKey" text,
    result jsonb,
    "sourceIds" text[] DEFAULT ARRAY[]::text[] NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    "inputTokens" integer DEFAULT 0 NOT NULL,
    "outputTokens" integer DEFAULT 0 NOT NULL,
    "cacheHits" integer DEFAULT 0 NOT NULL,
    "sourceBotIdentityId" text,
    "sourceUnitId" text
);

CREATE TABLE public."AssistantModelAccount" (
    id text NOT NULL,
    label text NOT NULL,
    provider text NOT NULL,
    "accessType" text NOT NULL,
    model text NOT NULL,
    endpoint text,
    enabled boolean DEFAULT true NOT NULL,
    "position" integer NOT NULL,
    "encryptedCredential" text,
    "identityJson" jsonb,
    health text DEFAULT 'untested'::text NOT NULL,
    "lastErrorCode" text,
    "consecutiveFailures" integer DEFAULT 0 NOT NULL,
    "cooldownUntil" timestamp(3) without time zone,
    "lastCheckedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "reasoningEffort" text,
    "conversationEnabled" boolean DEFAULT true NOT NULL,
    "monthlyCallLimit" integer,
    "monthlyTokenLimit" integer,
    "contextTokens" integer,
    "fastModel" text,
    "frontierModel" text,
    "balancedTierEnabled" boolean DEFAULT true NOT NULL,
    "modelCooldowns" jsonb,
    "preferBaseModel" boolean DEFAULT true NOT NULL,
    "inventoryCheckedAt" timestamp(3) without time zone,
    "modelGrades" jsonb,
    "modelInventory" jsonb,
    CONSTRAINT "AssistantModelAccount_accessType_check" CHECK (("accessType" = ANY (ARRAY['api'::text, 'subscription'::text]))),
    CONSTRAINT "AssistantModelAccount_contextTokens_check" CHECK ((("contextTokens" IS NULL) OR ("contextTokens" > 0))),
    CONSTRAINT "AssistantModelAccount_monthlyCallLimit_check" CHECK ((("monthlyCallLimit" IS NULL) OR ("monthlyCallLimit" >= 0))),
    CONSTRAINT "AssistantModelAccount_monthlyTokenLimit_check" CHECK ((("monthlyTokenLimit" IS NULL) OR ("monthlyTokenLimit" >= 0))),
    CONSTRAINT "AssistantModelAccount_provider_check" CHECK ((provider = ANY (ARRAY['openai'::text, 'anthropic'::text, 'google'::text, 'openrouter'::text, 'ollama'::text]))),
    CONSTRAINT "AssistantModelAccount_reasoningEffort_check" CHECK ((("reasoningEffort" IS NULL) OR ("reasoningEffort" = ANY (ARRAY['minimal'::text, 'low'::text, 'medium'::text, 'high'::text, 'xhigh'::text, 'max'::text])))),
    CONSTRAINT "AssistantModelAccount_subscription_provider_check" CHECK ((("accessType" = 'api'::text) OR (provider = ANY (ARRAY['openai'::text, 'anthropic'::text]))))
);

CREATE TABLE public."AssistantModelUsage" (
    id text NOT NULL,
    "subjectKind" text NOT NULL,
    "subjectId" text NOT NULL,
    "periodKey" text NOT NULL,
    calls integer DEFAULT 0 NOT NULL,
    "failedCalls" integer DEFAULT 0 NOT NULL,
    "inputTokens" integer DEFAULT 0 NOT NULL,
    "outputTokens" integer DEFAULT 0 NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "AssistantModelUsage_counts_check" CHECK (((calls >= 0) AND ("failedCalls" >= 0) AND ("inputTokens" >= 0) AND ("outputTokens" >= 0))),
    CONSTRAINT "AssistantModelUsage_periodKey_check" CHECK (("periodKey" ~ '^[0-9]{4}-[0-9]{2}$'::text)),
    CONSTRAINT "AssistantModelUsage_subjectKind_check" CHECK (("subjectKind" = ANY (ARRAY['installation'::text, 'account'::text, 'plugin'::text, 'task'::text])))
);

CREATE TABLE public."AssistantPersonalityRoom" (
    id text NOT NULL,
    "botIdentityId" text NOT NULL,
    "unitId" text NOT NULL,
    "groupWid" text NOT NULL,
    "scopeGroupId" text NOT NULL,
    mode public."AssistantLearningMode" NOT NULL,
    generation integer DEFAULT 1 NOT NULL,
    summary jsonb DEFAULT '[]'::jsonb NOT NULL,
    "portableMoves" text[] DEFAULT ARRAY[]::text[]
);

CREATE TABLE public."AssistantPracticeEvidence" (
    "roomId" text NOT NULL,
    "sourceKey" text NOT NULL,
    "memberKey" text NOT NULL,
    practice text NOT NULL,
    weight integer NOT NULL,
    "occurredAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."AssistantScopeEvidence" (
    "profileId" text NOT NULL,
    "sourceKey" text NOT NULL,
    "memberKey" text NOT NULL,
    practice text NOT NULL,
    weight integer NOT NULL,
    "occurredAt" timestamp(3) without time zone NOT NULL,
    "seedBatchId" text,
    "seededAt" timestamp(3) without time zone,
    "sourceChatId" text,
    "sourceMessageId" text,
    "semanticCandidateId" text,
    "sourceBotIdentityId" text,
    "sourceUnitId" text
);

CREATE TABLE public."AssistantScopePersonality" (
    id text NOT NULL,
    "botIdentityId" text,
    "profileId" text,
    mode public."AssistantScopeLearningMode" NOT NULL,
    generation integer DEFAULT 1 NOT NULL,
    summary jsonb DEFAULT '[]'::jsonb NOT NULL,
    name text DEFAULT 'Voice'::text NOT NULL,
    "replyStyle" jsonb,
    "ownerBotId" text,
    "unitId" text,
    CONSTRAINT voice_complete_owner CHECK ((("ownerBotId" IS NULL) = ("unitId" IS NULL)))
);

CREATE TABLE public."AssistantThread" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "unitId" text NOT NULL,
    "chatSurface" text NOT NULL,
    "starterInvocation" text NOT NULL,
    "rootMessageId" text,
    "createdByWid" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "lastActivityAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."AssistantThreadMessage" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "threadId" text NOT NULL,
    "parentId" text,
    "unitId" text NOT NULL,
    role text NOT NULL,
    "providerMessageId" text NOT NULL,
    "quotedProviderMessageId" text,
    "chatId" text NOT NULL,
    "actorWid" text,
    "fromMe" boolean DEFAULT false NOT NULL,
    "messageType" text NOT NULL,
    text text DEFAULT ''::text NOT NULL,
    source text NOT NULL,
    "runId" text,
    "messageTimestamp" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."AssistantVoiceAssignment" (
    "botIdentityId" text NOT NULL,
    "profileId" text NOT NULL,
    "voiceId" text,
    "assignedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."AuditLog" (
    id text NOT NULL,
    "actorIdentityId" text,
    "unitId" text,
    "groupId" text,
    action text NOT NULL,
    "targetJson" jsonb,
    "metadataJson" jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."Bot" (
    id text NOT NULL,
    name text NOT NULL,
    avatar text,
    "whatsAppAccountId" text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."BotAccountChange" (
    id text NOT NULL,
    "botId" text NOT NULL,
    "fromAccountId" text,
    "toAccountId" text,
    actor text NOT NULL,
    "changedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."BotAssignmentOverride" (
    "botId" text NOT NULL,
    surface text NOT NULL,
    "targetId" text NOT NULL
);

CREATE TABLE public."BotPluginRecord" (
    "botId" text NOT NULL,
    "unitId" text NOT NULL,
    "pluginId" text NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."BotRoute" (
    "botId" text NOT NULL,
    surface text NOT NULL,
    "profileId" text NOT NULL,
    "ordinarySelfPlugins" text[] DEFAULT ARRAY[]::text[],
    "inheritedCrewId" text,
    CONSTRAINT bot_surface CHECK (((surface = ANY (ARRAY['bot'::text, 'self'::text, 'public_pm'::text])) AND ((surface = 'self'::text) OR (cardinality("ordinarySelfPlugins") = 0))))
);

CREATE TABLE public."BotSetting" (
    key text NOT NULL,
    "valueJson" jsonb NOT NULL,
    description text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."CommandConversation" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "actorIdentityId" text NOT NULL,
    "originChatId" text NOT NULL,
    "originContext" public."ChatContext" NOT NULL,
    "originMessageId" text,
    "targetGroupWid" text,
    "requesterChatId" text NOT NULL,
    "requesterMentionWid" text,
    "policyJson" jsonb NOT NULL,
    "groupPromptKeysJson" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "privateStarted" boolean DEFAULT false NOT NULL,
    "noticeDeliveredAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."CrewIdentity" (
    id text NOT NULL
);

CREATE TABLE public."CrewMembership" (
    "crewId" text NOT NULL,
    "botId" text NOT NULL
);

CREATE TABLE public."CrewProfileRule" (
    "crewId" text NOT NULL,
    surface text NOT NULL,
    "targetId" text NOT NULL,
    "profileId" text NOT NULL,
    "ordinarySelfPlugins" text[] DEFAULT ARRAY[]::text[]
);

CREATE TABLE public."CrewWorkClaim" (
    id text NOT NULL,
    "crewId" text NOT NULL,
    "workKey" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    rank integer NOT NULL,
    state text DEFAULT 'CLAIMED'::text NOT NULL,
    "claimedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "doneAt" timestamp(3) without time zone,
    "expiresAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."DismantledChat" (
    "chatId" text NOT NULL,
    "formerParentChatId" text,
    "formerUnitId" text,
    "formerRelationOwner" text,
    "formerAttachment" jsonb,
    "runtimeBindingId" text,
    "dismantledAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    via text DEFAULT 'group'::text NOT NULL,
    CONSTRAINT "DismantledChat_via_check" CHECK ((via = ANY (ARRAY['group'::text, 'community'::text])))
);

CREATE TABLE public."FederatedSubjectLink" (
    issuer text NOT NULL,
    subject text NOT NULL,
    "identityId" text NOT NULL,
    "verifiedAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "topomareUserId" uuid,
    "accountId" text
);

CREATE TABLE public."FlowCompletionDelivery" (
    "flowSessionId" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "payloadJson" jsonb NOT NULL,
    "completedAt" timestamp(3) without time zone
);

CREATE TABLE public."FlowContinuation" (
    id text NOT NULL,
    "flowSessionId" text,
    "resumedSessionId" text,
    "deliveryKey" text NOT NULL,
    "sourceBindingId" text NOT NULL,
    "targetBindingId" text NOT NULL,
    "inviteBindingId" text NOT NULL,
    "crewId" text NOT NULL,
    "identityId" text NOT NULL,
    "chatId" text NOT NULL,
    "targetChatId" text NOT NULL,
    status text DEFAULT 'OFFERED'::text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "decidedAt" timestamp(3) without time zone,
    CONSTRAINT "FlowContinuation_status_check" CHECK ((status = ANY (ARRAY['OFFERED'::text, 'ACCEPTED'::text, 'DECLINED'::text, 'CANCELLED'::text])))
);

CREATE TABLE public."FlowNativeEvent" (
    id text NOT NULL,
    binding text NOT NULL,
    owner text NOT NULL,
    "unitId" text NOT NULL,
    "eventKey" text NOT NULL,
    "chatId" text NOT NULL,
    "requestId" text NOT NULL,
    "messageId" text,
    "stanzaId" text,
    cancelled boolean DEFAULT false NOT NULL,
    "groupId" text,
    "desiredJson" jsonb,
    "publishedJson" jsonb,
    revision integer DEFAULT 0 NOT NULL,
    "publishedRevision" integer DEFAULT 0 NOT NULL,
    "lastError" text,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."FlowNativeRsvp" (
    "eventId" text NOT NULL,
    "participantId" text NOT NULL,
    "sourceId" text NOT NULL,
    "occurredAt" timestamp(3) without time zone NOT NULL,
    response text NOT NULL,
    guests integer
);

CREATE TABLE public."FlowPrompt" (
    id text NOT NULL,
    "flowSessionId" text,
    "stepId" text,
    purpose text NOT NULL,
    "subjectType" text,
    "subjectId" text,
    question text NOT NULL,
    "optionsJson" jsonb NOT NULL,
    "eligibleVoterIdentityIdsJson" jsonb,
    "selectionRule" public."PollSelectionRule" DEFAULT 'SINGLE'::public."PollSelectionRule" NOT NULL,
    "minSelections" integer DEFAULT 1 NOT NULL,
    "maxSelections" integer,
    status public."FlowPromptStatus" DEFAULT 'PENDING_DELIVERY'::public."FlowPromptStatus" NOT NULL,
    "expiresAt" timestamp(3) without time zone,
    "lockedOptionIdsJson" jsonb,
    "lockedOptionLabelsJson" jsonb,
    "lockedByWid" text,
    "lockedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "deliveryKey" text,
    "deliveryPlanJson" jsonb,
    "deliveryRoute" text,
    "deliveryLastOutcome" text,
    "deliveryLastError" text,
    "deliveryFailedAt" timestamp(3) without time zone,
    "deliveryCompletedAt" timestamp(3) without time zone,
    "lockedByIdentityId" text,
    "expirationNoticeText" text,
    "expirationNoticeSentAt" timestamp(3) without time zone,
    "expirationNoticeLastError" text,
    "commandConversationId" text,
    "nativeBindingId" text,
    "nativeRecipientIdentityId" text,
    "nativeStanzaId" text,
    "nativeReplyJson" jsonb,
    "nativeReplyPending" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."FlowPromptMessage" (
    id text NOT NULL,
    "flowPromptId" text NOT NULL,
    "chatId" text NOT NULL,
    "pollWaMsgId" text NOT NULL,
    "messageKind" text DEFAULT 'poll'::text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "deliveryPartKey" text
);

CREATE TABLE public."FlowPromptVote" (
    id text NOT NULL,
    "flowPromptId" text NOT NULL,
    "flowPromptMessageId" text,
    "voterWid" text NOT NULL,
    "selectedOptionIdsJson" jsonb NOT NULL,
    "selectedOptionNamesJson" jsonb NOT NULL,
    "selectedOptionNumbersJson" jsonb NOT NULL,
    source text DEFAULT 'event'::text NOT NULL,
    "observedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "voterIdentityId" text NOT NULL
);

CREATE TABLE public."FlowSession" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "flowType" text NOT NULL,
    "chatId" text NOT NULL,
    "originChatId" text,
    "originContext" public."ChatContext",
    "conversationChatId" text,
    "conversationContext" public."ChatContext",
    "unitId" text,
    "identityId" text NOT NULL,
    "stateJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    status public."FlowSessionStatus" DEFAULT 'ACTIVE'::public."FlowSessionStatus" NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "externalIdempotencyKey" text,
    "commandConversationId" text,
    "ownerPluginId" text,
    "continuationMinutes" integer,
    CONSTRAINT "FlowSession_continuationMinutes_check" CHECK ((("continuationMinutes" >= 1) AND ("continuationMinutes" <= 1440)))
);

CREATE TABLE public."GroupCapabilitySnapshot" (
    id text NOT NULL,
    "groupId" text NOT NULL,
    "botIsMember" boolean DEFAULT false NOT NULL,
    "botIsAdmin" boolean DEFAULT false NOT NULL,
    "botIsSuperAdmin" boolean DEFAULT false NOT NULL,
    "canSend" boolean DEFAULT false NOT NULL,
    "canChangeInfo" boolean DEFAULT false NOT NULL,
    "canAddMembers" boolean DEFAULT false NOT NULL,
    "canRemoveMembers" boolean DEFAULT false NOT NULL,
    "canPromoteDemote" boolean DEFAULT false NOT NULL,
    "canDeleteMessages" boolean DEFAULT false NOT NULL,
    "canApproveMembers" boolean DEFAULT false NOT NULL,
    "canManageInvite" boolean DEFAULT false NOT NULL,
    "canSetSubject" boolean DEFAULT false NOT NULL,
    "canSetDescription" boolean DEFAULT false NOT NULL,
    "checkedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."GroupCommunityMetadata" (
    id text NOT NULL,
    "groupId" text NOT NULL,
    "linkedParentChatId" text,
    "isCommunity" boolean,
    "isCommunityAnnounce" boolean,
    "metadataSource" text NOT NULL,
    "metadataKeysJson" jsonb NOT NULL,
    "rawJson" jsonb,
    "observedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "isHidden" boolean,
    "visibilityObservedAt" timestamp(3) without time zone
);

CREATE TABLE public."GroupDiscoverySuppression" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "chatId" text NOT NULL,
    "displayName" text,
    reason text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."GroupRegistry" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "chatId" text NOT NULL,
    "displayName" text NOT NULL,
    "enrollmentStatus" public."EnrollmentStatus" DEFAULT 'DISCOVERED'::public."EnrollmentStatus" NOT NULL,
    "managementMode" public."ManagementMode" DEFAULT 'OBSERVE'::public."ManagementMode" NOT NULL,
    "participantsSyncedAt" timestamp(3) without time zone,
    "participantSyncStatus" text,
    "participantSyncError" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "whatsAppDeparture" public."WhatsAppGroupDeparture",
    "membershipObservedAt" timestamp(3) without time zone,
    "standsAside" boolean DEFAULT false NOT NULL,
    "enabledByCrew" boolean DEFAULT false NOT NULL,
    "inheritedCrewId" text
);

CREATE TABLE public."HostDecisionOwnership" (
    "runtimeBindingId" text NOT NULL,
    decision text NOT NULL,
    owner text NOT NULL,
    "pluginId" text,
    revision integer,
    "receiptJson" jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."IdentityAccessRecord" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "identityId" text NOT NULL,
    plane public."KnownAccessPlane" NOT NULL,
    "sourceKind" public."KnownAccessSourceKind" NOT NULL,
    "sourceId" text,
    "unitId" text,
    "groupId" text,
    active boolean DEFAULT true NOT NULL,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."JobRecord" (
    id text NOT NULL,
    type text NOT NULL,
    "payloadJson" jsonb NOT NULL,
    status public."JobRecordStatus" DEFAULT 'PENDING'::public."JobRecordStatus" NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    "lastError" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."LanguagePackInstallation" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "scopeKind" public."LocalePreferenceSubjectKind" DEFAULT 'GLOBAL'::public."LocalePreferenceSubjectKind" NOT NULL,
    "subjectId" text DEFAULT 'global'::text NOT NULL,
    "packId" text NOT NULL,
    version text NOT NULL,
    locale text NOT NULL,
    "displayName" text NOT NULL,
    source text,
    enabled boolean DEFAULT true NOT NULL,
    "manifestJson" jsonb NOT NULL,
    "catalogsJson" jsonb NOT NULL,
    "installedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "sourceCatalogsJson" jsonb,
    "sourceProvenanceJson" jsonb,
    "refreshConflictsJson" jsonb,
    "activeRevisionId" text
);

CREATE TABLE public."LanguagePackRevision" (
    id text NOT NULL,
    "installationId" text NOT NULL,
    "sourceDigest" text NOT NULL,
    "previousId" text DEFAULT ''::text NOT NULL,
    state text NOT NULL,
    "sourceHashesJson" jsonb NOT NULL,
    "changedKeysJson" jsonb NOT NULL,
    "generatedJson" jsonb NOT NULL,
    "publicCatalogsJson" jsonb,
    "errorCode" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."LocalePreference" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "subjectKind" public."LocalePreferenceSubjectKind" NOT NULL,
    "subjectId" text NOT NULL,
    locale text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."MenuOption" (
    id text NOT NULL,
    "flowSessionId" text NOT NULL,
    "optionNumber" integer NOT NULL,
    label text NOT NULL,
    "valueJson" jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."OperationalAssignment" (
    id text NOT NULL,
    "targetKind" text NOT NULL,
    "targetId" text NOT NULL,
    "profileId" text NOT NULL,
    "routeKind" text NOT NULL,
    "routeId" text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "OperationalAssignment_routeKind_check" CHECK (("routeKind" = ANY (ARRAY['crew'::text, 'solo'::text])))
);

CREATE TABLE public."OperationalWork" (
    id text NOT NULL,
    "assignmentId" text NOT NULL,
    "workKey" text NOT NULL,
    state text DEFAULT 'WAITING'::text NOT NULL,
    "actorId" text,
    fence integer DEFAULT 0 NOT NULL,
    revision integer,
    "leaseUntil" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "observedBindingId" text,
    "observedRevision" integer,
    "observedUnitId" text,
    "recoveryJson" jsonb,
    "expiresAt" timestamp(3) without time zone,
    "localReplayOnly" boolean DEFAULT false NOT NULL,
    CONSTRAINT "OperationalWork_state_check" CHECK ((state = ANY (ARRAY['WAITING'::text, 'LEASED'::text, 'EXECUTING'::text, 'DONE'::text, 'UNCERTAIN'::text, 'EXPIRED'::text])))
);

CREATE TABLE public."OperatorConsoleAccount" (
    id text NOT NULL,
    username text NOT NULL,
    "passwordHash" text NOT NULL,
    role text DEFAULT 'owner'::text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "passwordChangedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "disabledAt" timestamp(3) without time zone,
    "externalIssuer" text,
    "externalSubject" text,
    "displayName" text
);

CREATE TABLE public."OperatorConsoleAttachment" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    filename text NOT NULL,
    "mimeType" text NOT NULL,
    path text NOT NULL,
    "sizeBytes" integer NOT NULL,
    sha256 text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."OperatorConsoleNotification" (
    id text NOT NULL,
    "sourceKind" text NOT NULL,
    "sourceId" text NOT NULL,
    "contentHash" text NOT NULL,
    severity text NOT NULL,
    domain text NOT NULL,
    title text NOT NULL,
    detail text NOT NULL,
    "primaryLabel" text,
    "referenceId" text,
    "actionsJson" jsonb,
    "metadataJson" jsonb,
    "occurredAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "readAt" timestamp(3) without time zone,
    "dismissedAt" timestamp(3) without time zone,
    "resolvedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    category text DEFAULT 'routine-activity'::text NOT NULL,
    "occurrenceCount" integer DEFAULT 1 NOT NULL,
    "lastOccurredAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "archivedAt" timestamp(3) without time zone
);

CREATE TABLE public."OperatorConsoleSession" (
    id text NOT NULL,
    "accountId" text NOT NULL,
    "tokenHash" text NOT NULL,
    "csrfTokenHash" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "userAgent" text
);

CREATE TABLE public."OutboxMessage" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "dedupeKey" text NOT NULL,
    "chatId" text NOT NULL,
    "payloadJson" jsonb NOT NULL,
    status public."OutboxStatus" DEFAULT 'PENDING'::public."OutboxStatus" NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    "lastError" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "sentAt" timestamp(3) without time zone,
    "deliveryClass" public."OutboxDeliveryClass" DEFAULT 'BACKGROUND'::public."OutboxDeliveryClass" NOT NULL,
    "nextAttemptAt" timestamp(3) without time zone,
    "operatorPrincipalId" text,
    "providerMessageId" text
);

CREATE TABLE public."PiwigoGalleryCallbackReceipt" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "eventId" text NOT NULL,
    "payloadSha256" text NOT NULL,
    state text NOT NULL,
    "claimToken" text,
    "claimExpiresAt" timestamp(3) without time zone,
    "processedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    CONSTRAINT "PiwigoGalleryCallbackReceipt_event_id_check" CHECK (("eventId" ~ '^piwigo-image:[a-f0-9]{64}$'::text)),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_lifecycle_check" CHECK ((((state = 'PROCESSING'::text) AND ("claimToken" IS NOT NULL) AND ("claimExpiresAt" IS NOT NULL) AND ("processedAt" IS NULL)) OR ((state = 'PROCESSED'::text) AND ("claimToken" IS NULL) AND ("claimExpiresAt" IS NULL) AND ("processedAt" IS NOT NULL)))),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_payload_sha256_check" CHECK (("payloadSha256" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_state_check" CHECK ((state = ANY (ARRAY['PROCESSING'::text, 'PROCESSED'::text])))
);

CREATE TABLE public."PluginCrewItem" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    "crewId" text NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    "sourceBindingId" text NOT NULL,
    "sourceUnitId" text NOT NULL,
    deleted boolean DEFAULT false NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."PluginCrewReceipt" (
    "itemId" text NOT NULL,
    "bindingId" text NOT NULL,
    revision integer NOT NULL,
    status text NOT NULL,
    "updatedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."PluginDataMigration" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    "fromDataVersion" text,
    "toDataVersion" text NOT NULL,
    status public."PluginMigrationStatus" DEFAULT 'PENDING'::public."PluginMigrationStatus" NOT NULL,
    error text,
    "startedAt" timestamp(3) without time zone,
    "appliedAt" timestamp(3) without time zone,
    "whatsAppAccountId" text NOT NULL
);

CREATE TABLE public."PluginDataRecord" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    "unitId" text,
    key text NOT NULL,
    "valueJson" jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."PluginDefinition" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    version text NOT NULL,
    name text,
    description text NOT NULL,
    "authorJson" jsonb,
    "manifestJson" jsonb,
    "compatibilityJson" jsonb,
    "dependencyJson" jsonb,
    "checksumSha256" text
);

CREATE TABLE public."PluginIdentityConfig" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "pluginId" text NOT NULL,
    "identityId" text NOT NULL,
    "botProfileId" text,
    "configJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."PluginInstallation" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    version text NOT NULL,
    status public."PluginInstallationStatus" DEFAULT 'INSTALLED'::public."PluginInstallationStatus" NOT NULL,
    "sourceKind" public."PluginSourceKind" NOT NULL,
    "sourceUri" text,
    "installedPath" text,
    "packageName" text,
    "checksumSha256" text,
    "trustLevel" public."PluginTrustLevel" NOT NULL,
    "manifestJson" jsonb NOT NULL,
    "packageManifestJson" jsonb NOT NULL,
    "compatibilityJson" jsonb NOT NULL,
    "dependencyJson" jsonb NOT NULL,
    "dataVersion" text,
    "installedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "removedAt" timestamp(3) without time zone,
    "lastVerifiedAt" timestamp(3) without time zone,
    "lastError" text,
    "removalStateJson" jsonb,
    CONSTRAINT "PluginInstallation_retired_predecessor_not_installed" CHECK ((((status)::text <> 'INSTALLED'::text) OR ("pluginId" <> ALL (ARRAY['official.moderation'::text, 'official.doas'::text, 'official.community-subgroups'::text]))))
);

CREATE TABLE public."PluginInstance" (
    id text NOT NULL,
    "pluginId" text NOT NULL,
    "botProfileId" text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    "configJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."PluginQuotaUsage" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "pluginId" text NOT NULL,
    "identityId" text NOT NULL,
    "unitId" text,
    "scopeKey" text DEFAULT '__global__'::text NOT NULL,
    provider text NOT NULL,
    "periodKind" text NOT NULL,
    "periodKey" text NOT NULL,
    "requestCount" integer DEFAULT 0 NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."PluginRegistrySource" (
    id text NOT NULL,
    name text,
    url text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    "trustLabel" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "lastCheckedAt" timestamp(3) without time zone,
    "lastStatus" text,
    "lastError" text
);

CREATE TABLE public."PluginRemovalAccountAck" (
    id text NOT NULL,
    "pluginInstallationId" text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "removalGeneration" text NOT NULL,
    "consumerKey" text NOT NULL,
    "processInstanceId" text NOT NULL,
    "releasedOwnedDataRows" integer DEFAULT 0 NOT NULL,
    "acknowledgedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."PluginRuntimeActivation" (
    "consumerKey" text NOT NULL,
    "consumerKind" public."PluginRuntimeConsumerKind" NOT NULL,
    "runtimeBindingId" text,
    "whatsAppAccountId" text,
    "processInstanceId" text NOT NULL,
    "targetRevision" integer NOT NULL,
    "targetFingerprint" text NOT NULL,
    "loadedRevision" integer,
    "loadedFingerprint" text,
    "effectiveFingerprint" text,
    state public."PluginRuntimeActivationState" NOT NULL,
    "startedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "heartbeatAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "activatedAt" timestamp(3) without time zone,
    "failedAt" timestamp(3) without time zone,
    "stoppedAt" timestamp(3) without time zone,
    "lastError" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    CONSTRAINT "PluginRuntimeActivation_positive_loaded_revision_check" CHECK ((("loadedRevision" IS NULL) OR ("loadedRevision" > 0))),
    CONSTRAINT "PluginRuntimeActivation_positive_target_revision_check" CHECK (("targetRevision" > 0))
);

CREATE TABLE public."PluginRuntimeDrainAck" (
    id text NOT NULL,
    "consumerKey" text NOT NULL,
    "consumerKind" public."PluginRuntimeConsumerKind" NOT NULL,
    "runtimeBindingId" text,
    "whatsAppAccountId" text,
    "processInstanceId" text NOT NULL,
    "startedAt" timestamp(3) without time zone NOT NULL,
    "heartbeatAt" timestamp(3) without time zone NOT NULL,
    "drainingAt" timestamp(3) without time zone,
    "stoppedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "recycleFromRevision" integer,
    "recycleRevision" integer,
    "recycleRequestedAt" timestamp(3) without time zone
);

CREATE TABLE public."PluginRuntimeRevision" (
    id text NOT NULL,
    revision integer NOT NULL,
    "desiredFingerprint" text NOT NULL,
    reason text NOT NULL,
    "changeMetadataJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "requestedBy" text,
    "requestedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "activateAfter" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    CONSTRAINT "PluginRuntimeRevision_positive_revision_check" CHECK ((revision > 0)),
    CONSTRAINT "PluginRuntimeRevision_singleton_check" CHECK ((id = 'global'::text))
);

CREATE TABLE public."PrivateChatProfile" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "identityId" text NOT NULL,
    "botProfileId" text,
    origin text DEFAULT 'DIRECT'::text NOT NULL,
    "createdByIdentityId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."PrivateContextChoice" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "identityId" text NOT NULL,
    "pluginId" text DEFAULT ''::text NOT NULL,
    "unitId" text,
    "botProfileId" text NOT NULL,
    "chosenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."RuntimeBinding" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "whatsAppSessionId" text NOT NULL,
    "displayName" text,
    "envFile" text,
    "appPort" integer,
    "appBaseUrl" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "firstReadyAt" timestamp(3) without time zone,
    "lastReadyAt" timestamp(3) without time zone,
    "autoRecoverEnabled" boolean DEFAULT false NOT NULL,
    "desiredRunning" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."RuntimeBindingConfig" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "configJson" jsonb NOT NULL,
    "restartRequirement" public."ConfigRestartRequirement" DEFAULT 'NO_RESTART'::public."ConfigRestartRequirement" NOT NULL,
    "importedFromEnvAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."RuntimeLease" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "workflowKey" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "fencingToken" integer DEFAULT 1 NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."RuntimeSetting" (
    id text NOT NULL,
    "whatsAppAccountId" text,
    key text NOT NULL,
    "valueJson" jsonb NOT NULL,
    "restartRequirement" public."ConfigRestartRequirement" DEFAULT 'NO_RESTART'::public."ConfigRestartRequirement" NOT NULL,
    description text,
    "importedFromEnvAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."Scope" (
    id text NOT NULL,
    "whatsAppAccountId" text,
    "parentProfileId" text,
    kind public."ScopeKind" NOT NULL,
    name text NOT NULL,
    "createdByIdentityId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    timezone text,
    "memberCollection" boolean DEFAULT false NOT NULL,
    "groupReadReceipts" boolean DEFAULT false NOT NULL,
    "privateReadReceipts" boolean DEFAULT false NOT NULL,
    "settingsReview" text[] DEFAULT '{}'::text[] NOT NULL
);

CREATE TABLE public."ScopeAccountTransfer" (
    id text NOT NULL,
    "unitId" text NOT NULL,
    "fromAccountId" text NOT NULL,
    "toAccountId" text NOT NULL,
    "fromBindingId" text NOT NULL,
    "toBindingId" text NOT NULL,
    status text NOT NULL,
    actor text NOT NULL,
    reason text NOT NULL,
    "planJson" jsonb NOT NULL,
    "receiptJson" jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "appliedAt" timestamp(3) without time zone,
    "rolledBackAt" timestamp(3) without time zone
);

CREATE TABLE public."ScopeGroup" (
    id text NOT NULL,
    "botProfileId" text NOT NULL,
    "groupId" text NOT NULL,
    "directlyAttached" boolean DEFAULT true NOT NULL,
    "inheritedFromCommunityGroupId" text,
    "derivedByPluginId" text,
    "derivedAt" timestamp(3) without time zone,
    CONSTRAINT "ScopeGroup_has_attachment_source" CHECK ((("directlyAttached" = true) OR ("inheritedFromCommunityGroupId" IS NOT NULL)))
);

CREATE TABLE public."SensitiveMessageSuppression" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "providerMessageId" text NOT NULL,
    purpose text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."StatisticCoverage" (
    id integer NOT NULL,
    started timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."StatisticHour" (
    scope text NOT NULL,
    traffic text NOT NULL,
    hour timestamp(3) without time zone NOT NULL,
    metric text NOT NULL,
    room text NOT NULL,
    detail text NOT NULL,
    count bigint NOT NULL,
    millis bigint NOT NULL
);

CREATE TABLE public."StatisticImport" (
    binding text NOT NULL,
    kind text NOT NULL,
    cutoff timestamp(3) without time zone NOT NULL,
    cursor_at timestamp(3) without time zone NOT NULL,
    cursor_id text DEFAULT ''::text NOT NULL,
    done boolean DEFAULT false NOT NULL
);

CREATE TABLE public."StatisticInput" (
    id bigint NOT NULL,
    at timestamp(3) without time zone NOT NULL,
    binding text NOT NULL,
    crew text NOT NULL,
    traffic text NOT NULL,
    metric text NOT NULL,
    source text NOT NULL,
    room text NOT NULL,
    detail text NOT NULL,
    millis bigint NOT NULL
);

CREATE SEQUENCE public."StatisticInput_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public."StatisticInput_id_seq" OWNED BY public."StatisticInput".id;

CREATE TABLE public."StatisticPolicy" (
    kind text NOT NULL,
    since timestamp(3) without time zone NOT NULL,
    document jsonb NOT NULL
);

CREATE TABLE public."StatisticSeen" (
    scope text NOT NULL,
    traffic text NOT NULL,
    metric text NOT NULL,
    source text NOT NULL,
    at timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."TopologyCoverageGrant" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "rootGroupId" text NOT NULL,
    "pluginId" text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    source text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."TopologyCoverageOwnership" (
    "runtimeBindingId" text NOT NULL,
    owner text NOT NULL,
    "pluginId" text,
    revision integer,
    "receiptJson" jsonb,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."TopologyCoverageRequest" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "rootChatId" text NOT NULL,
    reason text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "processedAt" timestamp(3) without time zone,
    error text
);

CREATE TABLE public."TopologyCoverageShadowDecision" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "childGroupId" text NOT NULL,
    "rootGroupId" text NOT NULL,
    "pluginId" text NOT NULL,
    trigger text NOT NULL,
    matched boolean NOT NULL,
    "legacyJson" jsonb NOT NULL,
    "pluginJson" jsonb NOT NULL,
    "observedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."TopomareMfaWhatsappRateWindow" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    dimension text NOT NULL,
    "fingerprintKeyNamespace" text NOT NULL,
    "fingerprintKeyId" text NOT NULL,
    "dimensionHmac" text NOT NULL,
    "windowStartedAt" timestamp(3) without time zone NOT NULL,
    "windowExpiresAt" timestamp(3) without time zone NOT NULL,
    count integer DEFAULT 1 NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    CONSTRAINT "TopomareMfaWhatsappRateWindow_bounds_check" CHECK (("windowExpiresAt" > "windowStartedAt")),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_count_check" CHECK ((count > 0)),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_dimension_check" CHECK ((dimension = ANY (ARRAY['ACCOUNT'::text, 'RECIPIENT'::text]))),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_dimension_hmac_check" CHECK (("dimensionHmac" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_fingerprint_key_id_check" CHECK (("fingerprintKeyId" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_fingerprint_namespace_check" CHECK (("fingerprintKeyNamespace" = 'wabp-topomare-mfa-hmac-v1'::text))
);

CREATE TABLE public."TopomareMfaWhatsappReceipt" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    purpose text NOT NULL,
    "fingerprintKeyNamespace" text NOT NULL,
    "fingerprintKeyId" text NOT NULL,
    "challengeHmac" text NOT NULL,
    "recipientHmac" text NOT NULL,
    "payloadHmac" text NOT NULL,
    state text NOT NULL,
    "claimToken" text,
    "claimExpiresAt" timestamp(3) without time zone,
    "providerReceiptHmac" text,
    "providerAcceptedAt" timestamp(3) without time zone,
    "failureCode" text,
    "sentAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    CONSTRAINT "TopomareMfaWhatsappReceipt_challenge_hmac_check" CHECK (("challengeHmac" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappReceipt_fingerprint_key_id_check" CHECK (("fingerprintKeyId" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappReceipt_fingerprint_namespace_check" CHECK (("fingerprintKeyNamespace" = 'wabp-topomare-mfa-hmac-v1'::text)),
    CONSTRAINT "TopomareMfaWhatsappReceipt_lifecycle_check" CHECK ((((state = 'PROCESSING'::text) AND ("claimToken" IS NOT NULL) AND ("claimExpiresAt" IS NOT NULL) AND ("providerReceiptHmac" IS NULL) AND ("providerAcceptedAt" IS NULL) AND ("failureCode" IS NULL) AND ("sentAt" IS NULL)) OR ((state = 'SENT'::text) AND ("claimToken" IS NULL) AND ("claimExpiresAt" IS NULL) AND ("providerReceiptHmac" IS NOT NULL) AND ("providerReceiptHmac" ~ '^[a-f0-9]{64}$'::text) AND ("providerAcceptedAt" IS NOT NULL) AND ("failureCode" IS NULL) AND ("sentAt" IS NOT NULL)) OR ((state = ANY (ARRAY['FAILED'::text, 'AMBIGUOUS'::text])) AND ("claimToken" IS NULL) AND ("claimExpiresAt" IS NULL) AND ("providerReceiptHmac" IS NULL) AND ("providerAcceptedAt" IS NULL) AND ("failureCode" IS NOT NULL) AND ("failureCode" <> ''::text) AND ("sentAt" IS NULL)))),
    CONSTRAINT "TopomareMfaWhatsappReceipt_payload_hmac_check" CHECK (("payloadHmac" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check" CHECK ((purpose = ANY (ARRAY['TOPOMARE_LOGIN_OTP'::text, 'TOPOMARE_PASSWORD_RECOVERY_OTP'::text, 'TOPOMARE_REGISTRATION_OTP'::text]))),
    CONSTRAINT "TopomareMfaWhatsappReceipt_recipient_hmac_check" CHECK (("recipientHmac" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareMfaWhatsappReceipt_state_check" CHECK ((state = ANY (ARRAY['PROCESSING'::text, 'SENT'::text, 'FAILED'::text, 'AMBIGUOUS'::text])))
);

CREATE TABLE public."TopomareProviderSignInNoticeReceipt" (
    "idempotencyKey" character varying(36) NOT NULL,
    "requestSha256" character(64) NOT NULL,
    "recipientSha256" character(64) NOT NULL,
    state text NOT NULL,
    "claimToken" text,
    "claimExpiresAt" timestamp(3) without time zone,
    "providerMessageId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "sentAt" timestamp(3) without time zone,
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_recipient_sha256_check" CHECK (("recipientSha256" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_request_sha256_check" CHECK (("requestSha256" ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_state_check" CHECK ((((state = 'PROCESSING'::text) AND ("claimToken" IS NOT NULL) AND ("claimExpiresAt" IS NOT NULL)) OR ((state = 'SENT'::text) AND ("claimToken" IS NULL) AND ("providerMessageId" IS NOT NULL) AND ("sentAt" IS NOT NULL))))
);

CREATE TABLE public."TopomareRegistrationLinkReceipt" (
    "idempotencyKey" character varying(512) NOT NULL,
    "requestSha256" character(64) NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT "TopomareRegistrationLinkReceipt_request_sha256_check" CHECK (("requestSha256" ~ '^[a-f0-9]{64}$'::text))
);

CREATE TABLE public."Unit" (
    id text NOT NULL,
    kind public."UnitKind" NOT NULL,
    name text NOT NULL,
    "whatsAppAccountId" text,
    "rootChatId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "ownerBotId" text
);

CREATE TABLE public."UnitAuthority" (
    "unitId" text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    "crewId" text,
    "soloBotId" text,
    "publicName" text,
    "acceptStrangers" boolean DEFAULT false NOT NULL,
    "defaultProfileId" text NOT NULL,
    CONSTRAINT one_responsible_party CHECK ((num_nonnulls("crewId", "soloBotId") = 1)),
    CONSTRAINT public_contact_name_required CHECK (((NOT "acceptStrangers") OR (NULLIF(btrim("publicName"), ''::text) IS NOT NULL)))
);

CREATE TABLE public."UnitChat" (
    id text NOT NULL,
    "unitId" text NOT NULL,
    "chatId" text NOT NULL,
    origin public."UnitChatOrigin" NOT NULL,
    "derivedByPluginId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."UnitProfile" (
    "profileId" text NOT NULL,
    "unitId" text NOT NULL,
    "importedFrom" text,
    retired boolean DEFAULT false NOT NULL
);

CREATE TABLE public."UnitSpecialist" (
    "unitId" text NOT NULL,
    "botId" text NOT NULL,
    "profileId" text NOT NULL
);

CREATE TABLE public."WaArchiveAvatar" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    wid text NOT NULL,
    "mimeType" text,
    sha256 text,
    "storageKey" text,
    "refreshedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "refreshRequestedAt" timestamp(3) without time zone,
    "refreshAttemptedAt" timestamp(3) without time zone
);

CREATE TABLE public."WaChat" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "chatId" text NOT NULL,
    context public."ChatContext" NOT NULL,
    "groupId" text,
    "displayName" text,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastMessageAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."WaChatArchiveScopeLink" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "chatId" text NOT NULL,
    "unitId" text NOT NULL,
    "displayName" text,
    "validFrom" timestamp(3) without time zone,
    "validUntil" timestamp(3) without time zone,
    provenance text NOT NULL,
    "evidenceKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "linkedParentChatId" text,
    "isHidden" boolean,
    "visibilityObservedAt" timestamp(3) without time zone,
    CONSTRAINT "WaChatArchiveScopeLink_interval_check" CHECK ((("validFrom" IS NULL) OR ("validUntil" IS NULL) OR ("validFrom" <= "validUntil")))
);

CREATE TABLE public."WaContactSnapshot" (
    id text NOT NULL,
    wid text NOT NULL,
    "displayName" text,
    active boolean DEFAULT true NOT NULL,
    "missedRefreshes" integer DEFAULT 0 NOT NULL,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastRefreshAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WaIdentity" (
    id text NOT NULL,
    wid text NOT NULL,
    "displayName" text,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WaIdentityAlias" (
    id text NOT NULL,
    "identityId" text NOT NULL,
    wid text NOT NULL,
    kind text,
    source text,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WaMessage" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "waMsgId" text NOT NULL,
    "chatId" text NOT NULL,
    "authorWid" text,
    "fromMe" boolean DEFAULT false NOT NULL,
    "timestamp" timestamp(3) without time zone NOT NULL,
    "messageType" text NOT NULL,
    "payloadJson" jsonb,
    "bodyHash" text,
    "hasMedia" boolean DEFAULT false NOT NULL,
    "pollId" text,
    "processedAt" timestamp(3) without time zone,
    "archiveDisposition" text DEFAULT 'user_content'::text NOT NULL,
    "archiveDiagnosticType" text,
    "transportProviderId" text,
    "archiveObservationKind" text,
    "archiveSourceEventId" text,
    "archiveDetectedObjectTypes" jsonb,
    "fromPrimaryPhone" boolean DEFAULT false NOT NULL,
    "operatorReactionId" text,
    "archiveViewOnce" boolean,
    "archiveDisappearing" boolean,
    CONSTRAINT "WaMessage_archiveDetectedObjectTypes_check" CHECK ((("archiveDetectedObjectTypes" IS NULL) OR (jsonb_typeof("archiveDetectedObjectTypes") = 'array'::text))),
    CONSTRAINT "WaMessage_archiveDisposition_check" CHECK (("archiveDisposition" = ANY (ARRAY['user_content'::text, 'semantic_system'::text, 'technical_hidden'::text, 'unsupported_diagnostic'::text]))),
    CONSTRAINT "WaMessage_archiveObservationKind_check" CHECK ((("archiveObservationKind" IS NULL) OR ("archiveObservationKind" = ANY (ARRAY['content'::text, 'update'::text, 'system'::text]))))
);

CREATE TABLE public."WaMessageMedia" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "waMessageId" text NOT NULL,
    filename text,
    "mimeType" text,
    "sizeBytes" integer,
    sha256 text,
    "storageKey" text,
    "retentionClass" text DEFAULT 'METADATA_ONLY'::text NOT NULL,
    "expiresAt" timestamp(3) without time zone,
    "storedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "redactedAt" timestamp(3) without time zone
);

CREATE TABLE public."WaMessageMention" (
    id text NOT NULL,
    "searchDocumentId" text NOT NULL,
    "mentionedWid" text NOT NULL,
    token text NOT NULL,
    "startOffset" integer,
    length integer,
    ordinal integer NOT NULL
);

CREATE TABLE public."WaMessageReaction" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "sourceWaMessageId" text NOT NULL,
    "targetWaMsgId" text NOT NULL,
    "reactorWid" text NOT NULL,
    emoji text NOT NULL,
    removed boolean DEFAULT false NOT NULL,
    "reactedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."WaMessageReply" (
    id text NOT NULL,
    "waMessageId" text NOT NULL,
    "targetWaMsgId" text NOT NULL,
    "targetAuthorWid" text,
    "targetMessageType" text,
    "targetBodyText" text,
    "targetHasMedia" boolean
);

CREATE TABLE public."WaMessageSearchDocument" (
    id text NOT NULL,
    "waMessageId" text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "chatId" text NOT NULL,
    "authorWid" text,
    "fromMe" boolean DEFAULT false NOT NULL,
    "timestamp" timestamp(3) without time zone NOT NULL,
    "messageType" text NOT NULL,
    "bodyText" text NOT NULL,
    "bodyLength" integer NOT NULL,
    language text,
    "expiresAt" timestamp(3) without time zone,
    "storedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "redactedAt" timestamp(3) without time zone,
    "searchText" text NOT NULL,
    "firstArchivedAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "paginationTimestamp" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "nativeContentJson" jsonb
);

CREATE TABLE public."WaObjectStateEvent" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "sourceWaMsgId" text NOT NULL,
    "targetWaMessageId" text NOT NULL,
    "targetWaMsgId" text NOT NULL,
    "eventKind" text NOT NULL,
    "actorWid" text,
    "payloadJson" jsonb NOT NULL,
    "occurredAt" timestamp(3) without time zone NOT NULL,
    removed boolean DEFAULT false NOT NULL,
    "receivedAt" timestamp(3) without time zone,
    "receiptOrderingReviewRequired" boolean DEFAULT false NOT NULL
);

CREATE TABLE public."WhatsAppAccount" (
    id text NOT NULL,
    "displayName" text,
    wid text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "firstSeenAt" timestamp(3) without time zone,
    "lastReadyAt" timestamp(3) without time zone,
    "phoneNumber" text,
    "phoneNumberVerifiedAt" timestamp(3) without time zone,
    "identityId" text,
    "appTypeVerifiedAt" timestamp(3) without time zone,
    "verifiedAppPhone" text,
    "verifiedAppType" text,
    "retiredAt" timestamp(3) without time zone
);

CREATE TABLE public."WhatsAppAccountContact" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    wid text NOT NULL,
    "displayName" text,
    active boolean DEFAULT true NOT NULL,
    "missedRefreshes" integer DEFAULT 0 NOT NULL,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastRefreshAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WhatsAppAccountProcessingReceipt" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "waMsgId" text NOT NULL,
    "chatId" text NOT NULL,
    "firstRuntimeBindingId" text,
    "firstSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WhatsAppCloudBinding" (
    "runtimeBindingId" text NOT NULL,
    "phoneNumberId" text NOT NULL,
    "wabaId" text NOT NULL,
    "displayPhone" text NOT NULL,
    "encryptedBinding" text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    "credentialsCheckedAt" timestamp(3) without time zone NOT NULL,
    "webhookVerifiedAt" timestamp(3) without time zone,
    "signedEventAt" timestamp(3) without time zone
);

CREATE TABLE public."WhatsAppCloudWindow" (
    "runtimeBindingId" text NOT NULL,
    "phoneNumberId" text NOT NULL,
    "wabaId" text NOT NULL,
    "recipientHash" text NOT NULL,
    "serviceUntil" timestamp(3) without time zone,
    "freeUntil" timestamp(3) without time zone
);

CREATE TABLE public."WhatsAppProviderLink" (
    id text NOT NULL,
    "whatsAppAccountId" text NOT NULL,
    "whatsAppSessionId" text,
    "providerId" text NOT NULL,
    status public."WhatsAppProviderLinkStatus" DEFAULT 'UNLINKED'::public."WhatsAppProviderLinkStatus" NOT NULL,
    role text,
    "linkedWid" text,
    "authStateRef" text,
    "configJson" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "lastReadyAt" timestamp(3) without time zone,
    "lastError" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."WhatsAppSession" (
    id text NOT NULL,
    "whatsAppAccountId" text,
    "displayName" text,
    wid text,
    role public."WhatsAppSessionRole" DEFAULT 'ACTIVE_ROUTED'::public."WhatsAppSessionRole" NOT NULL,
    "authStrategy" text DEFAULT 'local'::text NOT NULL,
    "localAuthPath" text NOT NULL,
    state public."WhatsAppSessionState" DEFAULT 'STARTING'::public."WhatsAppSessionState" NOT NULL,
    "qrCodeJson" jsonb,
    "pairingCodeJson" jsonb,
    "lastQrAt" timestamp(3) without time zone,
    "readyAt" timestamp(3) without time zone,
    "disconnectedAt" timestamp(3) without time zone,
    "lastError" text,
    logs text DEFAULT ''::text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."WhatsmeowCompanion" (
    slot integer NOT NULL,
    "accountId" text,
    "sessionId" text,
    catalogue integer DEFAULT 1 NOT NULL,
    "pendingKey" text,
    "appliedKey" text,
    "appliedDevice" text,
    "manualExit" text,
    "targetNumber" text,
    "routeKey" uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT "WhatsmeowCompanion_check" CHECK ((num_nonnulls("accountId", "sessionId") = 1)),
    CONSTRAINT "WhatsmeowCompanion_slot_check" CHECK (((slot >= 1) AND (slot <= 65535)))
);

CREATE TABLE public."WhatsmeowRouteRevision" (
    id integer NOT NULL,
    revision bigint NOT NULL,
    CONSTRAINT "WhatsmeowRouteRevision_id_check" CHECK ((id = 1))
);

CREATE TABLE public."WorkflowApproval" (
    id text NOT NULL,
    "runId" text NOT NULL,
    "proposalDigest" text NOT NULL,
    "actorIdentityId" text NOT NULL,
    decision text NOT NULL,
    "sourceMessageId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WorkflowNodeExecution" (
    id text NOT NULL,
    "runId" text NOT NULL,
    "nodeId" text NOT NULL,
    status text NOT NULL,
    "stateJson" jsonb NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE TABLE public."WorkflowProposal" (
    id text NOT NULL,
    "runId" text NOT NULL,
    revision integer NOT NULL,
    digest text NOT NULL,
    "proposalJson" jsonb NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public."WorkflowRun" (
    id text NOT NULL,
    "runtimeBindingId" text NOT NULL,
    "unitId" text NOT NULL,
    "actorIdentityId" text NOT NULL,
    "chatId" text NOT NULL,
    source text NOT NULL,
    "sourceKey" text NOT NULL,
    status text NOT NULL,
    revision integer DEFAULT 0 NOT NULL,
    "stateJson" jsonb NOT NULL,
    "leaseToken" text,
    "leaseExpiresAt" timestamp(3) without time zone,
    "nextAttemptAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

CREATE VIEW public.wabp_lifecycle_planned_recycles_v1 WITH (security_barrier='true') AS
 SELECT DISTINCT ON ("runtimeBindingId") "runtimeBindingId" AS runtime_binding_id,
    ("startedAt" AT TIME ZONE 'UTC'::text) AS process_started_at,
    "recycleFromRevision" AS recycle_from_revision,
    "recycleRevision" AS recycle_revision,
    ("recycleRequestedAt" AT TIME ZONE 'UTC'::text) AS recycle_requested_at,
    ("stoppedAt" AT TIME ZONE 'UTC'::text) AS stopped_at
   FROM public."PluginRuntimeDrainAck" ack
  WHERE (("consumerKind" = 'ACCOUNT_RUNTIME'::public."PluginRuntimeConsumerKind") AND ("runtimeBindingId" ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'::text))
  ORDER BY "runtimeBindingId", "startedAt" DESC, "createdAt" DESC, id DESC;

CREATE VIEW public.wabp_lifecycle_runtime_bindings_v1 WITH (security_barrier='true') AS
 SELECT id AS runtime_binding_id,
    "envFile" AS env_file,
    "appPort" AS host_port,
    "autoRecoverEnabled" AS auto_recover_enabled,
    "desiredRunning" AS desired_running,
    "appPort" AS app_port
   FROM public."RuntimeBinding" binding
  WHERE ((id ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'::text) AND ("envFile" ~ '^\.env\.bot-[a-z0-9][a-z0-9_.-]{0,127}$'::text) AND (("appPort" >= 1) AND ("appPort" <= 65535)));

ALTER TABLE ONLY public."StatisticInput" ALTER COLUMN id SET DEFAULT nextval('public."StatisticInput_id_seq"'::regclass);

INSERT INTO public."BotSetting" VALUES ('platform.profiles.v2', '{"enabled": true}', 'Rolling upgrade compatibility', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

INSERT INTO public."StatisticCoverage" VALUES (1, CURRENT_TIMESTAMP);

INSERT INTO public."StatisticPolicy" VALUES ('crew-directory', CURRENT_TIMESTAMP, '{}');
INSERT INTO public."StatisticPolicy" VALUES ('runtime.crews.v1', CURRENT_TIMESTAMP, '{}');
INSERT INTO public."StatisticPolicy" VALUES ('whatsappWeb.compatibility.targets.v1', CURRENT_TIMESTAMP, '{"groups": [], "senders": [], "sessions": [], "identities": [], "unresolved": [], "ambiguousGroups": []}');

INSERT INTO public."WhatsmeowRouteRevision" VALUES (1, 1);

SELECT pg_catalog.setval('public."StatisticInput_id_seq"', 1, false);

ALTER TABLE ONLY public."AccessRestriction"
    ADD CONSTRAINT "AccessRestriction_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AccountRestriction"
    ADD CONSTRAINT "AccountRestriction_pkey" PRIMARY KEY ("accountId", kind);

ALTER TABLE ONLY public."ActionRateLimit"
    ADD CONSTRAINT "ActionRateLimit_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ArchiveMemberSession"
    ADD CONSTRAINT "ArchiveMemberSession_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ArchiveSignInLink"
    ADD CONSTRAINT "ArchiveSignInLink_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantHumourCandidate"
    ADD CONSTRAINT "AssistantHumourCandidate_pkey" PRIMARY KEY ("profileId", id);

ALTER TABLE ONLY public."AssistantModelAccount"
    ADD CONSTRAINT "AssistantModelAccount_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantModelUsage"
    ADD CONSTRAINT "AssistantModelUsage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantPersonalityRoom"
    ADD CONSTRAINT "AssistantPersonalityRoom_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantPracticeEvidence"
    ADD CONSTRAINT "AssistantPracticeEvidence_pkey" PRIMARY KEY ("roomId", "sourceKey");

ALTER TABLE ONLY public."AssistantScopeEvidence"
    ADD CONSTRAINT "AssistantScopeEvidence_pkey" PRIMARY KEY ("profileId", "sourceKey");

ALTER TABLE ONLY public."AssistantScopePersonality"
    ADD CONSTRAINT "AssistantScopePersonality_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantThreadMessage"
    ADD CONSTRAINT "AssistantThreadMessage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantThread"
    ADD CONSTRAINT "AssistantThread_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."AssistantVoiceAssignment"
    ADD CONSTRAINT "AssistantVoiceAssignment_pkey" PRIMARY KEY ("botIdentityId", "profileId");

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."BotAccountChange"
    ADD CONSTRAINT "BotAccountChange_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."BotAssignmentOverride"
    ADD CONSTRAINT "BotAssignmentOverride_pkey" PRIMARY KEY ("botId", surface, "targetId");

ALTER TABLE ONLY public."BotPluginRecord"
    ADD CONSTRAINT "BotPluginRecord_pkey" PRIMARY KEY ("botId", "unitId", "pluginId", key);

ALTER TABLE ONLY public."BotRoute"
    ADD CONSTRAINT "BotRoute_pkey" PRIMARY KEY ("botId", surface);

ALTER TABLE ONLY public."BotSetting"
    ADD CONSTRAINT "BotSetting_pkey" PRIMARY KEY (key);

ALTER TABLE ONLY public."Bot"
    ADD CONSTRAINT "Bot_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."CommandConversation"
    ADD CONSTRAINT "CommandConversation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."CrewIdentity"
    ADD CONSTRAINT "CrewIdentity_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."CrewMembership"
    ADD CONSTRAINT "CrewMembership_pkey" PRIMARY KEY ("crewId", "botId");

ALTER TABLE ONLY public."CrewProfileRule"
    ADD CONSTRAINT "CrewProfileRule_pkey" PRIMARY KEY ("crewId", surface, "targetId", "profileId");

ALTER TABLE ONLY public."CrewWorkClaim"
    ADD CONSTRAINT "CrewWorkClaim_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."DismantledChat"
    ADD CONSTRAINT "DismantledChat_pkey" PRIMARY KEY ("chatId");

ALTER TABLE ONLY public."FederatedSubjectLink"
    ADD CONSTRAINT "FederatedSubjectLink_pkey" PRIMARY KEY (issuer, subject, "identityId");

ALTER TABLE ONLY public."FlowCompletionDelivery"
    ADD CONSTRAINT "FlowCompletionDelivery_pkey" PRIMARY KEY ("flowSessionId");

ALTER TABLE ONLY public."FlowContinuation"
    ADD CONSTRAINT "FlowContinuation_flowSessionId_key" UNIQUE ("flowSessionId");

ALTER TABLE ONLY public."FlowContinuation"
    ADD CONSTRAINT "FlowContinuation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FlowContinuation"
    ADD CONSTRAINT "FlowContinuation_resumedSessionId_key" UNIQUE ("resumedSessionId");

ALTER TABLE ONLY public."FlowNativeEvent"
    ADD CONSTRAINT "FlowNativeEvent_binding_chatId_stanzaId_key" UNIQUE (binding, "chatId", "stanzaId");

ALTER TABLE ONLY public."FlowNativeEvent"
    ADD CONSTRAINT "FlowNativeEvent_binding_owner_unitId_eventKey_key" UNIQUE (binding, owner, "unitId", "eventKey");

ALTER TABLE ONLY public."FlowNativeEvent"
    ADD CONSTRAINT "FlowNativeEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FlowNativeRsvp"
    ADD CONSTRAINT "FlowNativeRsvp_pkey" PRIMARY KEY ("eventId", "participantId");

ALTER TABLE ONLY public."FlowPromptMessage"
    ADD CONSTRAINT "FlowPromptMessage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FlowPromptVote"
    ADD CONSTRAINT "FlowPromptVote_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FlowPrompt"
    ADD CONSTRAINT "FlowPrompt_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."FlowSession"
    ADD CONSTRAINT "FlowSession_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."GroupCapabilitySnapshot"
    ADD CONSTRAINT "GroupCapabilitySnapshot_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."GroupCommunityMetadata"
    ADD CONSTRAINT "GroupCommunityMetadata_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."GroupDiscoverySuppression"
    ADD CONSTRAINT "GroupDiscoverySuppression_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."GroupRegistry"
    ADD CONSTRAINT "GroupRegistry_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."HostDecisionOwnership"
    ADD CONSTRAINT "HostDecisionOwnership_pkey" PRIMARY KEY ("runtimeBindingId", decision);

ALTER TABLE ONLY public."IdentityAccessRecord"
    ADD CONSTRAINT "IdentityAccessRecord_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."JobRecord"
    ADD CONSTRAINT "JobRecord_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LanguagePackInstallation"
    ADD CONSTRAINT "LanguagePackInstallation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LanguagePackRevision"
    ADD CONSTRAINT "LanguagePackRevision_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."LocalePreference"
    ADD CONSTRAINT "LocalePreference_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."MenuOption"
    ADD CONSTRAINT "MenuOption_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperationalAssignment"
    ADD CONSTRAINT "OperationalAssignment_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperationalWork"
    ADD CONSTRAINT "OperationalWork_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperatorConsoleAccount"
    ADD CONSTRAINT "OperatorConsoleAccount_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperatorConsoleAttachment"
    ADD CONSTRAINT "OperatorConsoleAttachment_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperatorConsoleNotification"
    ADD CONSTRAINT "OperatorConsoleNotification_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OperatorConsoleSession"
    ADD CONSTRAINT "OperatorConsoleSession_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."OutboxMessage"
    ADD CONSTRAINT "OutboxMessage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PiwigoGalleryCallbackReceipt"
    ADD CONSTRAINT "PiwigoGalleryCallbackReceipt_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginCrewItem"
    ADD CONSTRAINT "PluginCrewItem_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginCrewReceipt"
    ADD CONSTRAINT "PluginCrewReceipt_pkey" PRIMARY KEY ("itemId", "bindingId");

ALTER TABLE ONLY public."PluginDataMigration"
    ADD CONSTRAINT "PluginDataMigration_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginDataRecord"
    ADD CONSTRAINT "PluginDataRecord_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginDefinition"
    ADD CONSTRAINT "PluginDefinition_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginIdentityConfig"
    ADD CONSTRAINT "PluginIdentityConfig_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginInstallation"
    ADD CONSTRAINT "PluginInstallation_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginInstance"
    ADD CONSTRAINT "PluginInstance_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginQuotaUsage"
    ADD CONSTRAINT "PluginQuotaUsage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginRegistrySource"
    ADD CONSTRAINT "PluginRegistrySource_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginRemovalAccountAck"
    ADD CONSTRAINT "PluginRemovalAccountAck_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginRuntimeActivation"
    ADD CONSTRAINT "PluginRuntimeActivation_pkey" PRIMARY KEY ("consumerKey");

ALTER TABLE ONLY public."PluginRuntimeDrainAck"
    ADD CONSTRAINT "PluginRuntimeDrainAck_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PluginRuntimeRevision"
    ADD CONSTRAINT "PluginRuntimeRevision_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PrivateChatProfile"
    ADD CONSTRAINT "PrivateChatProfile_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."PrivateContextChoice"
    ADD CONSTRAINT "PrivateContextChoice_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RuntimeBindingConfig"
    ADD CONSTRAINT "RuntimeBindingConfig_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RuntimeBinding"
    ADD CONSTRAINT "RuntimeBinding_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RuntimeLease"
    ADD CONSTRAINT "RuntimeLease_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."RuntimeSetting"
    ADD CONSTRAINT "RuntimeSetting_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ScopeAccountTransfer"
    ADD CONSTRAINT "ScopeAccountTransfer_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."ScopeGroup"
    ADD CONSTRAINT "ScopeGroup_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."Scope"
    ADD CONSTRAINT "Scope_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."SensitiveMessageSuppression"
    ADD CONSTRAINT "SensitiveMessageSuppression_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StatisticCoverage"
    ADD CONSTRAINT "StatisticCoverage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StatisticHour"
    ADD CONSTRAINT "StatisticHour_pkey" PRIMARY KEY (scope, traffic, hour, metric, room, detail);

ALTER TABLE ONLY public."StatisticImport"
    ADD CONSTRAINT "StatisticImport_pkey" PRIMARY KEY (binding, kind);

ALTER TABLE ONLY public."StatisticInput"
    ADD CONSTRAINT "StatisticInput_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."StatisticPolicy"
    ADD CONSTRAINT "StatisticPolicy_pkey" PRIMARY KEY (kind, since);

ALTER TABLE ONLY public."StatisticSeen"
    ADD CONSTRAINT "StatisticSeen_pkey" PRIMARY KEY (scope, traffic, metric, source);

ALTER TABLE ONLY public."TopologyCoverageGrant"
    ADD CONSTRAINT "TopologyCoverageGrant_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TopologyCoverageOwnership"
    ADD CONSTRAINT "TopologyCoverageOwnership_pkey" PRIMARY KEY ("runtimeBindingId");

ALTER TABLE ONLY public."TopologyCoverageRequest"
    ADD CONSTRAINT "TopologyCoverageRequest_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TopologyCoverageShadowDecision"
    ADD CONSTRAINT "TopologyCoverageShadowDecision_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TopomareMfaWhatsappRateWindow"
    ADD CONSTRAINT "TopomareMfaWhatsappRateWindow_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TopomareMfaWhatsappReceipt"
    ADD CONSTRAINT "TopomareMfaWhatsappReceipt_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."TopomareProviderSignInNoticeReceipt"
    ADD CONSTRAINT "TopomareProviderSignInNoticeReceipt_pkey" PRIMARY KEY ("idempotencyKey");

ALTER TABLE ONLY public."TopomareRegistrationLinkReceipt"
    ADD CONSTRAINT "TopomareRegistrationLinkReceipt_pkey" PRIMARY KEY ("idempotencyKey");

ALTER TABLE ONLY public."UnitAuthority"
    ADD CONSTRAINT "UnitAuthority_pkey" PRIMARY KEY ("unitId");

ALTER TABLE ONLY public."UnitChat"
    ADD CONSTRAINT "UnitChat_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."UnitProfile"
    ADD CONSTRAINT "UnitProfile_pkey" PRIMARY KEY ("profileId");

ALTER TABLE ONLY public."UnitSpecialist"
    ADD CONSTRAINT "UnitSpecialist_pkey" PRIMARY KEY ("unitId", "botId");

ALTER TABLE ONLY public."Unit"
    ADD CONSTRAINT "Unit_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaArchiveAvatar"
    ADD CONSTRAINT "WaArchiveAvatar_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaChatArchiveScopeLink"
    ADD CONSTRAINT "WaChatArchiveScopeLink_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaChat"
    ADD CONSTRAINT "WaChat_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaContactSnapshot"
    ADD CONSTRAINT "WaContactSnapshot_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaIdentityAlias"
    ADD CONSTRAINT "WaIdentityAlias_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaIdentity"
    ADD CONSTRAINT "WaIdentity_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessageMedia"
    ADD CONSTRAINT "WaMessageMedia_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessageMention"
    ADD CONSTRAINT "WaMessageMention_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessageReaction"
    ADD CONSTRAINT "WaMessageReaction_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessageReply"
    ADD CONSTRAINT "WaMessageReply_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessageSearchDocument"
    ADD CONSTRAINT "WaMessageSearchDocument_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaMessage"
    ADD CONSTRAINT "WaMessage_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WaObjectStateEvent"
    ADD CONSTRAINT "WaObjectStateEvent_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsAppAccountContact"
    ADD CONSTRAINT "WhatsAppAccountContact_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsAppAccountProcessingReceipt"
    ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsAppAccount"
    ADD CONSTRAINT "WhatsAppAccount_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsAppCloudBinding"
    ADD CONSTRAINT "WhatsAppCloudBinding_pkey" PRIMARY KEY ("runtimeBindingId");

ALTER TABLE ONLY public."WhatsAppCloudWindow"
    ADD CONSTRAINT "WhatsAppCloudWindow_pkey" PRIMARY KEY ("runtimeBindingId", "phoneNumberId", "wabaId", "recipientHash");

ALTER TABLE ONLY public."WhatsAppProviderLink"
    ADD CONSTRAINT "WhatsAppProviderLink_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsAppSession"
    ADD CONSTRAINT "WhatsAppSession_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_accountId_key" UNIQUE ("accountId");

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_appliedKey_key" UNIQUE ("appliedKey");

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_pendingKey_key" UNIQUE ("pendingKey");

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_pkey" PRIMARY KEY (slot);

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_routeKey_key" UNIQUE ("routeKey");

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_sessionId_key" UNIQUE ("sessionId");

ALTER TABLE ONLY public."WhatsmeowRouteRevision"
    ADD CONSTRAINT "WhatsmeowRouteRevision_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WorkflowApproval"
    ADD CONSTRAINT "WorkflowApproval_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WorkflowNodeExecution"
    ADD CONSTRAINT "WorkflowNodeExecution_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WorkflowProposal"
    ADD CONSTRAINT "WorkflowProposal_pkey" PRIMARY KEY (id);

ALTER TABLE ONLY public."WorkflowRun"
    ADD CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY (id);

CREATE INDEX "AccessRestriction_identity_capability_active_idx" ON public."AccessRestriction" USING btree ("runtimeBindingId", "identityId", capability, active);

CREATE INDEX "AccessRestriction_plugin_capability_scope_active_idx" ON public."AccessRestriction" USING btree ("runtimeBindingId", "pluginId", capability, "unitId", active);

CREATE UNIQUE INDEX "AccessRestriction_runtimeBindingId_pluginId_capability_ref_key" ON public."AccessRestriction" USING btree ("runtimeBindingId", "pluginId", capability, ref);

CREATE INDEX "ActionRateLimit_lastAttemptAt_idx" ON public."ActionRateLimit" USING btree ("lastAttemptAt");

CREATE INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_cre_idx" ON public."ActionRateLimit" USING btree ("runtimeBindingId", "actorIdentityId", action, "createdAt");

CREATE UNIQUE INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_sco_key" ON public."ActionRateLimit" USING btree ("runtimeBindingId", "actorIdentityId", action, "scopeKey");

CREATE INDEX "ArchiveMemberSession_expiresAt_idx" ON public."ArchiveMemberSession" USING btree ("expiresAt");

CREATE INDEX "ArchiveMemberSession_identityId_idx" ON public."ArchiveMemberSession" USING btree ("identityId");

CREATE UNIQUE INDEX "ArchiveMemberSession_tokenHash_key" ON public."ArchiveMemberSession" USING btree ("tokenHash");

CREATE INDEX "ArchiveSignInLink_expiresAt_idx" ON public."ArchiveSignInLink" USING btree ("expiresAt");

CREATE UNIQUE INDEX "ArchiveSignInLink_tokenHash_key" ON public."ArchiveSignInLink" USING btree ("tokenHash");

CREATE UNIQUE INDEX "AssistantHumourCandidate_profileId_chatId_targetId_key" ON public."AssistantHumourCandidate" USING btree ("profileId", "chatId", "targetId");

CREATE INDEX "AssistantHumourCandidate_profileId_nextCheckAt_idx" ON public."AssistantHumourCandidate" USING btree ("profileId", "nextCheckAt");

CREATE INDEX "AssistantHumourCandidate_profileId_status_idx" ON public."AssistantHumourCandidate" USING btree ("profileId", status);

CREATE INDEX "AssistantHumourCandidate_sourceIds_idx" ON public."AssistantHumourCandidate" USING gin ("sourceIds");

CREATE INDEX "AssistantHumourCandidate_source_context_idx" ON public."AssistantHumourCandidate" USING btree ("profileId", "sourceBotIdentityId", "sourceUnitId", "nextCheckAt");

CREATE INDEX "AssistantModelAccount_position_idx" ON public."AssistantModelAccount" USING btree ("position");

CREATE INDEX "AssistantModelUsage_periodKey_idx" ON public."AssistantModelUsage" USING btree ("periodKey");

CREATE UNIQUE INDEX "AssistantModelUsage_subjectKind_subjectId_periodKey_key" ON public."AssistantModelUsage" USING btree ("subjectKind", "subjectId", "periodKey");

CREATE INDEX "AssistantPersonalityRoom_botIdentityId_mode_idx" ON public."AssistantPersonalityRoom" USING btree ("botIdentityId", mode);

CREATE UNIQUE INDEX "AssistantPersonalityRoom_botIdentityId_unitId_groupWid_key" ON public."AssistantPersonalityRoom" USING btree ("botIdentityId", "unitId", "groupWid");

CREATE INDEX "AssistantPersonalityRoom_scopeGroupId_idx" ON public."AssistantPersonalityRoom" USING btree ("scopeGroupId");

CREATE INDEX "AssistantPracticeEvidence_roomId_practice_occurredAt_idx" ON public."AssistantPracticeEvidence" USING btree ("roomId", practice, "occurredAt");

CREATE INDEX "AssistantScopeEvidence_profileId_practice_occurredAt_idx" ON public."AssistantScopeEvidence" USING btree ("profileId", practice, "occurredAt");

CREATE INDEX "AssistantScopeEvidence_profileId_semanticCandidateId_idx" ON public."AssistantScopeEvidence" USING btree ("profileId", "semanticCandidateId");

CREATE INDEX "AssistantScopeEvidence_source_context_idx" ON public."AssistantScopeEvidence" USING btree ("profileId", "sourceBotIdentityId", "sourceUnitId");

CREATE UNIQUE INDEX "AssistantScopePersonality_botIdentityId_profileId_key" ON public."AssistantScopePersonality" USING btree ("botIdentityId", "profileId");

CREATE UNIQUE INDEX "AssistantScopePersonality_ownerBotId_unitId_key" ON public."AssistantScopePersonality" USING btree ("ownerBotId", "unitId");

CREATE INDEX "AssistantScopePersonality_profileId_idx" ON public."AssistantScopePersonality" USING btree ("profileId");

CREATE INDEX "AssistantThreadMessage_parentId_idx" ON public."AssistantThreadMessage" USING btree ("parentId");

CREATE INDEX "AssistantThreadMessage_runtimeBindingId_chatId_providerMess_idx" ON public."AssistantThreadMessage" USING btree ("runtimeBindingId", "chatId", "providerMessageId");

CREATE INDEX "AssistantThreadMessage_runtimeBindingId_expiresAt_idx" ON public."AssistantThreadMessage" USING btree ("runtimeBindingId", "expiresAt");

CREATE UNIQUE INDEX "AssistantThreadMessage_runtimeBindingId_providerMessageId_key" ON public."AssistantThreadMessage" USING btree ("runtimeBindingId", "providerMessageId");

CREATE INDEX "AssistantThreadMessage_threadId_createdAt_idx" ON public."AssistantThreadMessage" USING btree ("threadId", "createdAt");

CREATE INDEX "AssistantThreadMessage_unitId_expiresAt_idx" ON public."AssistantThreadMessage" USING btree ("unitId", "expiresAt");

CREATE INDEX "AssistantThread_runtimeBindingId_expiresAt_idx" ON public."AssistantThread" USING btree ("runtimeBindingId", "expiresAt");

CREATE INDEX "AssistantThread_runtimeBindingId_unitId_lastActivityAt_idx" ON public."AssistantThread" USING btree ("runtimeBindingId", "unitId", "lastActivityAt");

CREATE INDEX "AssistantThread_unitId_expiresAt_idx" ON public."AssistantThread" USING btree ("unitId", "expiresAt");

CREATE INDEX "AssistantVoiceAssignment_voiceId_idx" ON public."AssistantVoiceAssignment" USING btree ("voiceId");

CREATE INDEX "AuditLog_action_createdAt_idx" ON public."AuditLog" USING btree (action, "createdAt");

CREATE INDEX "AuditLog_actorIdentityId_createdAt_idx" ON public."AuditLog" USING btree ("actorIdentityId", "createdAt");

CREATE INDEX "AuditLog_unitId_createdAt_idx" ON public."AuditLog" USING btree ("unitId", "createdAt");

CREATE INDEX "BotAccountChange_botId_changedAt_idx" ON public."BotAccountChange" USING btree ("botId", "changedAt");

CREATE INDEX "BotRoute_profileId_idx" ON public."BotRoute" USING btree ("profileId");

CREATE UNIQUE INDEX "Bot_whatsAppAccountId_key" ON public."Bot" USING btree ("whatsAppAccountId");

CREATE INDEX "CommandConversation_createdAt_idx" ON public."CommandConversation" USING btree ("createdAt");

CREATE INDEX "CommandConversation_runtimeBindingId_actorIdentityId_idx" ON public."CommandConversation" USING btree ("runtimeBindingId", "actorIdentityId");

CREATE INDEX "CrewMembership_botId_idx" ON public."CrewMembership" USING btree ("botId");

CREATE INDEX "CrewProfileRule_profileId_idx" ON public."CrewProfileRule" USING btree ("profileId");

CREATE UNIQUE INDEX "CrewWorkClaim_crewId_workKey_key" ON public."CrewWorkClaim" USING btree ("crewId", "workKey");

CREATE INDEX "CrewWorkClaim_expiresAt_idx" ON public."CrewWorkClaim" USING btree ("expiresAt");

CREATE INDEX "CrewWorkClaim_runtimeBindingId_state_idx" ON public."CrewWorkClaim" USING btree ("runtimeBindingId", state);

CREATE INDEX "DismantledChat_formerUnitId_idx" ON public."DismantledChat" USING btree ("formerUnitId");

CREATE INDEX "FederatedSubjectLink_accountId_revokedAt_idx" ON public."FederatedSubjectLink" USING btree ("accountId", "revokedAt");

CREATE UNIQUE INDEX "FederatedSubjectLink_issuer_identityId_key" ON public."FederatedSubjectLink" USING btree (issuer, "identityId");

CREATE INDEX "FederatedSubjectLink_issuer_subject_revokedAt_idx" ON public."FederatedSubjectLink" USING btree (issuer, subject, "revokedAt");

CREATE INDEX "FederatedSubjectLink_topomareUserId_revokedAt_idx" ON public."FederatedSubjectLink" USING btree ("topomareUserId", "revokedAt");

CREATE INDEX "FlowCompletionDelivery_runtime_pending" ON public."FlowCompletionDelivery" USING btree ("runtimeBindingId", "completedAt", "flowSessionId");

CREATE INDEX "FlowContinuation_inviteBindingId_status_idx" ON public."FlowContinuation" USING btree ("inviteBindingId", status);

CREATE INDEX "FlowContinuation_targetBindingId_status_idx" ON public."FlowContinuation" USING btree ("targetBindingId", status);

CREATE INDEX "FlowPromptMessage_chatId_idx" ON public."FlowPromptMessage" USING btree ("chatId");

CREATE UNIQUE INDEX "FlowPromptMessage_deliveryPartKey_key" ON public."FlowPromptMessage" USING btree ("deliveryPartKey");

CREATE INDEX "FlowPromptMessage_flowPromptId_idx" ON public."FlowPromptMessage" USING btree ("flowPromptId");

CREATE INDEX "FlowPromptMessage_messageKind_idx" ON public."FlowPromptMessage" USING btree ("messageKind");

CREATE UNIQUE INDEX "FlowPromptMessage_pollWaMsgId_key" ON public."FlowPromptMessage" USING btree ("pollWaMsgId");

CREATE INDEX "FlowPromptVote_flowPromptId_voterIdentityId_idx" ON public."FlowPromptVote" USING btree ("flowPromptId", "voterIdentityId");

CREATE INDEX "FlowPromptVote_flowPromptMessageId_idx" ON public."FlowPromptVote" USING btree ("flowPromptMessageId");

CREATE UNIQUE INDEX "FlowPromptVote_flowPromptMessageId_voterIdentityId_key" ON public."FlowPromptVote" USING btree ("flowPromptMessageId", "voterIdentityId");

CREATE INDEX "FlowPromptVote_voterIdentityId_idx" ON public."FlowPromptVote" USING btree ("voterIdentityId");

CREATE UNIQUE INDEX "FlowPrompt_deliveryKey_key" ON public."FlowPrompt" USING btree ("deliveryKey");

CREATE INDEX "FlowPrompt_flowSessionId_status_expiresAt_expirationNoticeS_idx" ON public."FlowPrompt" USING btree ("flowSessionId", status, "expiresAt", "expirationNoticeSentAt");

CREATE INDEX "FlowPrompt_flowSessionId_stepId_status_idx" ON public."FlowPrompt" USING btree ("flowSessionId", "stepId", status);

CREATE INDEX "FlowPrompt_lockedByIdentityId_idx" ON public."FlowPrompt" USING btree ("lockedByIdentityId");

CREATE UNIQUE INDEX "FlowPrompt_native_parent_key" ON public."FlowPrompt" USING btree ("nativeBindingId", "nativeRecipientIdentityId", "nativeStanzaId");

CREATE INDEX "FlowPrompt_native_pending_idx" ON public."FlowPrompt" USING btree ("nativeBindingId", "nativeReplyPending", status);

CREATE INDEX "FlowPrompt_purpose_subjectId_status_idx" ON public."FlowPrompt" USING btree (purpose, "subjectId", status);

CREATE INDEX "FlowPrompt_status_expiresAt_idx" ON public."FlowPrompt" USING btree (status, "expiresAt");

CREATE INDEX "FlowSession_expiresAt_idx" ON public."FlowSession" USING btree ("expiresAt");

CREATE UNIQUE INDEX "FlowSession_one_active_private_identity_key" ON public."FlowSession" USING btree ("runtimeBindingId", "identityId") WHERE ((status = 'ACTIVE'::public."FlowSessionStatus") AND ("conversationContext" = 'PRIVATE'::public."ChatContext"));

CREATE INDEX "FlowSession_owed_private" ON public."FlowSession" USING btree ("runtimeBindingId", "updatedAt") WHERE ((status = 'ACTIVE'::public."FlowSessionStatus") AND ("conversationContext" = 'PRIVATE'::public."ChatContext") AND ("continuationMinutes" IS NOT NULL));

CREATE INDEX "FlowSession_runtimeBindingId_chatId_identityId_status_idx" ON public."FlowSession" USING btree ("runtimeBindingId", "chatId", "identityId", status);

CREATE UNIQUE INDEX "FlowSession_runtimeBindingId_externalIdempotencyKey_key" ON public."FlowSession" USING btree ("runtimeBindingId", "externalIdempotencyKey");

CREATE INDEX "GroupCapabilitySnapshot_groupId_checkedAt_idx" ON public."GroupCapabilitySnapshot" USING btree ("groupId", "checkedAt");

CREATE UNIQUE INDEX "GroupCommunityMetadata_groupId_key" ON public."GroupCommunityMetadata" USING btree ("groupId");

CREATE INDEX "GroupCommunityMetadata_isCommunityAnnounce_idx" ON public."GroupCommunityMetadata" USING btree ("isCommunityAnnounce");

CREATE INDEX "GroupCommunityMetadata_isCommunity_idx" ON public."GroupCommunityMetadata" USING btree ("isCommunity");

CREATE INDEX "GroupCommunityMetadata_linkedParentChatId_idx" ON public."GroupCommunityMetadata" USING btree ("linkedParentChatId");

CREATE INDEX "GroupDiscoverySuppression_chatId_idx" ON public."GroupDiscoverySuppression" USING btree ("chatId");

CREATE INDEX "GroupDiscoverySuppression_createdAt_idx" ON public."GroupDiscoverySuppression" USING btree ("createdAt");

CREATE UNIQUE INDEX "GroupDiscoverySuppression_runtimeBindingId_chatId_key" ON public."GroupDiscoverySuppression" USING btree ("runtimeBindingId", "chatId");

CREATE INDEX "GroupDiscoverySuppression_runtimeBindingId_idx" ON public."GroupDiscoverySuppression" USING btree ("runtimeBindingId");

CREATE INDEX "GroupRegistry_enrollmentStatus_idx" ON public."GroupRegistry" USING btree ("enrollmentStatus");

CREATE INDEX "GroupRegistry_managementMode_idx" ON public."GroupRegistry" USING btree ("managementMode");

CREATE UNIQUE INDEX "GroupRegistry_runtimeBindingId_chatId_key" ON public."GroupRegistry" USING btree ("runtimeBindingId", "chatId");

CREATE INDEX "GroupRegistry_runtimeBindingId_enrollmentStatus_idx" ON public."GroupRegistry" USING btree ("runtimeBindingId", "enrollmentStatus");

CREATE INDEX "GroupRegistry_runtimeBindingId_idx" ON public."GroupRegistry" USING btree ("runtimeBindingId");

CREATE INDEX "GroupRegistry_runtimeBindingId_managementMode_idx" ON public."GroupRegistry" USING btree ("runtimeBindingId", "managementMode");

CREATE INDEX "IdentityAccessRecord_groupId_plane_active_idx" ON public."IdentityAccessRecord" USING btree ("groupId", plane, active);

CREATE INDEX "IdentityAccessRecord_identityId_plane_active_idx" ON public."IdentityAccessRecord" USING btree ("identityId", plane, active);

CREATE INDEX "IdentityAccessRecord_runtimeBindingId_groupId_plane_active_idx" ON public."IdentityAccessRecord" USING btree ("runtimeBindingId", "groupId", plane, active);

CREATE INDEX "IdentityAccessRecord_runtimeBindingId_identityId_plane_acti_idx" ON public."IdentityAccessRecord" USING btree ("runtimeBindingId", "identityId", plane, active);

CREATE INDEX "IdentityAccessRecord_runtimeBindingId_idx" ON public."IdentityAccessRecord" USING btree ("runtimeBindingId");

CREATE INDEX "IdentityAccessRecord_runtimeBindingId_sourceKind_active_idx" ON public."IdentityAccessRecord" USING btree ("runtimeBindingId", "sourceKind", active);

CREATE INDEX "IdentityAccessRecord_runtimeBindingId_unitId_plane_active_idx" ON public."IdentityAccessRecord" USING btree ("runtimeBindingId", "unitId", plane, active);

CREATE INDEX "IdentityAccessRecord_sourceKind_active_idx" ON public."IdentityAccessRecord" USING btree ("sourceKind", active);

CREATE INDEX "IdentityAccessRecord_unitId_plane_active_idx" ON public."IdentityAccessRecord" USING btree ("unitId", plane, active);

CREATE INDEX "JobRecord_createdAt_idx" ON public."JobRecord" USING btree ("createdAt");

CREATE INDEX "JobRecord_type_status_idx" ON public."JobRecord" USING btree (type, status);

CREATE INDEX "LanguagePackInstallation_enabled_idx" ON public."LanguagePackInstallation" USING btree (enabled);

CREATE INDEX "LanguagePackInstallation_locale_enabled_idx" ON public."LanguagePackInstallation" USING btree (locale, enabled);

CREATE INDEX "LanguagePackInstallation_scopeKind_subjectId_locale_enabled_idx" ON public."LanguagePackInstallation" USING btree ("scopeKind", "subjectId", locale, enabled);

CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_enabled_idx" ON public."LanguagePackInstallation" USING btree ("whatsAppAccountId", enabled);

CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_locale_enabled_idx" ON public."LanguagePackInstallation" USING btree ("whatsAppAccountId", locale, enabled);

CREATE INDEX "LanguagePackInstallation_whatsAppAccountId_scopeKind_scopeI_idx" ON public."LanguagePackInstallation" USING btree ("whatsAppAccountId", "scopeKind", "subjectId", locale, enabled);

CREATE UNIQUE INDEX "LanguagePackInstallation_whatsAppAccountId_scopeKind_scopeI_key" ON public."LanguagePackInstallation" USING btree ("whatsAppAccountId", "scopeKind", "subjectId", "packId", version, locale);

CREATE INDEX "LanguagePackRevision_installationId_createdAt_idx" ON public."LanguagePackRevision" USING btree ("installationId", "createdAt");

CREATE UNIQUE INDEX "LanguagePackRevision_installationId_previousId_sourceDigest_key" ON public."LanguagePackRevision" USING btree ("installationId", "previousId", "sourceDigest");

CREATE INDEX "LocalePreference_locale_idx" ON public."LocalePreference" USING btree (locale);

CREATE INDEX "LocalePreference_whatsAppAccountId_locale_idx" ON public."LocalePreference" USING btree ("whatsAppAccountId", locale);

CREATE UNIQUE INDEX "LocalePreference_whatsAppAccountId_subjectKind_subjectId_key" ON public."LocalePreference" USING btree ("whatsAppAccountId", "subjectKind", "subjectId");

CREATE UNIQUE INDEX "MenuOption_flowSessionId_optionNumber_key" ON public."MenuOption" USING btree ("flowSessionId", "optionNumber");

CREATE INDEX "OperationalAssignment_routeKind_routeId_active_idx" ON public."OperationalAssignment" USING btree ("routeKind", "routeId", active);

CREATE UNIQUE INDEX "OperationalAssignment_targetKind_targetId_profileId_key" ON public."OperationalAssignment" USING btree ("targetKind", "targetId", "profileId");

CREATE INDEX "OperationalWork_assignmentId_state_expiresAt_idx" ON public."OperationalWork" USING btree ("assignmentId", state, "expiresAt");

CREATE UNIQUE INDEX "OperationalWork_assignmentId_workKey_key" ON public."OperationalWork" USING btree ("assignmentId", "workKey");

CREATE INDEX "OperationalWork_state_expiresAt_idx" ON public."OperationalWork" USING btree (state, "expiresAt");

CREATE INDEX "OperationalWork_state_leaseUntil_idx" ON public."OperationalWork" USING btree (state, "leaseUntil");

CREATE UNIQUE INDEX "OperatorConsoleAccount_externalIssuer_externalSubject_key" ON public."OperatorConsoleAccount" USING btree ("externalIssuer", "externalSubject");

CREATE UNIQUE INDEX "OperatorConsoleAccount_username_key" ON public."OperatorConsoleAccount" USING btree (username);

CREATE INDEX "OperatorConsoleAttachment_expiresAt_idx" ON public."OperatorConsoleAttachment" USING btree ("expiresAt");

CREATE INDEX "OperatorConsoleNotification_category_occurredAt_id_idx" ON public."OperatorConsoleNotification" USING btree (category, "occurredAt", id);

CREATE INDEX "OperatorConsoleNotification_dismissedAt_resolvedAt_readAt_lastS" ON public."OperatorConsoleNotification" USING btree ("dismissedAt", "resolvedAt", "readAt", "lastSeenAt");

CREATE INDEX "OperatorConsoleNotification_domain_lastSeenAt_idx" ON public."OperatorConsoleNotification" USING btree (domain, "lastSeenAt");

CREATE INDEX "OperatorConsoleNotification_severity_lastSeenAt_idx" ON public."OperatorConsoleNotification" USING btree (severity, "lastSeenAt");

CREATE UNIQUE INDEX "OperatorConsoleNotification_sourceKind_sourceId_key" ON public."OperatorConsoleNotification" USING btree ("sourceKind", "sourceId");

CREATE INDEX "OperatorConsoleSession_accountId_idx" ON public."OperatorConsoleSession" USING btree ("accountId");

CREATE INDEX "OperatorConsoleSession_expiresAt_idx" ON public."OperatorConsoleSession" USING btree ("expiresAt");

CREATE UNIQUE INDEX "OperatorConsoleSession_tokenHash_key" ON public."OperatorConsoleSession" USING btree ("tokenHash");

CREATE INDEX "OutboxMessage_chatId_createdAt_idx" ON public."OutboxMessage" USING btree ("chatId", "createdAt");

CREATE UNIQUE INDEX "OutboxMessage_dedupeKey_key" ON public."OutboxMessage" USING btree ("dedupeKey");

CREATE INDEX "OutboxMessage_runtimeBindingId_deliveryClass_status_nextAttempt" ON public."OutboxMessage" USING btree ("runtimeBindingId", "deliveryClass", status, "nextAttemptAt", "createdAt");

CREATE INDEX "OutboxMessage_runtimeBindingId_status_createdAt_idx" ON public."OutboxMessage" USING btree ("runtimeBindingId", status, "createdAt");

CREATE INDEX "OutboxMessage_statistics_sent_cursor" ON public."OutboxMessage" USING btree ("runtimeBindingId", "sentAt", id) WHERE (status = 'SENT'::public."OutboxStatus");

CREATE INDEX "OutboxMessage_status_createdAt_idx" ON public."OutboxMessage" USING btree (status, "createdAt");

CREATE INDEX "PiwigoGalleryCallbackReceipt_processedAt_idx" ON public."PiwigoGalleryCallbackReceipt" USING btree ("processedAt");

CREATE INDEX "PiwigoGalleryCallbackReceipt_state_claimExpiresAt_idx" ON public."PiwigoGalleryCallbackReceipt" USING btree (state, "claimExpiresAt");

CREATE UNIQUE INDEX "PiwigoGalleryCallbackReceipt_whatsAppAccountId_eventId_key" ON public."PiwigoGalleryCallbackReceipt" USING btree ("whatsAppAccountId", "eventId");

CREATE INDEX "PluginCrewItem_crew_contact_delivery_idx" ON public."PluginCrewItem" USING btree ("crewId", id) WHERE ((NOT deleted) AND ((value ->> 'kind'::text) = 'saved-contact'::text) AND ((value ->> 'audience'::text) = 'crew'::text));

CREATE INDEX "PluginCrewItem_pluginId_crewId_id_idx" ON public."PluginCrewItem" USING btree ("pluginId", "crewId", id);

CREATE UNIQUE INDEX "PluginCrewItem_pluginId_crewId_key_key" ON public."PluginCrewItem" USING btree ("pluginId", "crewId", key);

CREATE INDEX "PluginDataMigration_whatsAppAccountId_pluginId_status_idx" ON public."PluginDataMigration" USING btree ("whatsAppAccountId", "pluginId", status);

CREATE UNIQUE INDEX "PluginDataMigration_whatsAppAccountId_pluginId_toDataVersio_key" ON public."PluginDataMigration" USING btree ("whatsAppAccountId", "pluginId", "toDataVersion");

CREATE INDEX "PluginDataRecord_pluginId_idx" ON public."PluginDataRecord" USING btree ("pluginId");

CREATE UNIQUE INDEX "PluginDataRecord_pluginId_unitId_key_key" ON public."PluginDataRecord" USING btree ("pluginId", "unitId", key);

CREATE INDEX "PluginDataRecord_unitId_idx" ON public."PluginDataRecord" USING btree ("unitId");

CREATE UNIQUE INDEX "PluginDefinition_pluginId_version_key" ON public."PluginDefinition" USING btree ("pluginId", version);

CREATE INDEX "PluginIdentityConfig_botProfileId_idx" ON public."PluginIdentityConfig" USING btree ("botProfileId");

CREATE INDEX "PluginIdentityConfig_identityId_idx" ON public."PluginIdentityConfig" USING btree ("identityId");

CREATE INDEX "PluginIdentityConfig_whatsAppAccountId_botProfileId_idx" ON public."PluginIdentityConfig" USING btree ("whatsAppAccountId", "botProfileId");

CREATE INDEX "PluginIdentityConfig_whatsAppAccountId_identityId_idx" ON public."PluginIdentityConfig" USING btree ("whatsAppAccountId", "identityId");

CREATE UNIQUE INDEX "PluginIdentityConfig_whatsAppAccountId_pluginId_identityId__key" ON public."PluginIdentityConfig" USING btree ("whatsAppAccountId", "pluginId", "identityId", "botProfileId");

CREATE INDEX "PluginInstallation_pluginId_status_idx" ON public."PluginInstallation" USING btree ("pluginId", status);

CREATE INDEX "PluginInstallation_sourceKind_idx" ON public."PluginInstallation" USING btree ("sourceKind");

CREATE INDEX "PluginInstallation_trustLevel_idx" ON public."PluginInstallation" USING btree ("trustLevel");

CREATE INDEX "PluginInstance_botProfileId_enabled_idx" ON public."PluginInstance" USING btree ("botProfileId", enabled);

CREATE UNIQUE INDEX "PluginInstance_pluginId_botProfileId_key" ON public."PluginInstance" USING btree ("pluginId", "botProfileId");

CREATE INDEX "PluginQuotaUsage_identityId_periodKind_periodKey_idx" ON public."PluginQuotaUsage" USING btree ("identityId", "periodKind", "periodKey");

CREATE INDEX "PluginQuotaUsage_pluginId_provider_periodKind_periodKey_idx" ON public."PluginQuotaUsage" USING btree ("pluginId", provider, "periodKind", "periodKey");

CREATE INDEX "PluginQuotaUsage_runtimeBindingId_identityId_periodKind_per_idx" ON public."PluginQuotaUsage" USING btree ("runtimeBindingId", "identityId", "periodKind", "periodKey");

CREATE UNIQUE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_identityId_scope_key" ON public."PluginQuotaUsage" USING btree ("runtimeBindingId", "pluginId", "identityId", "scopeKey", provider, "periodKind", "periodKey");

CREATE INDEX "PluginQuotaUsage_runtimeBindingId_pluginId_provider_periodK_idx" ON public."PluginQuotaUsage" USING btree ("runtimeBindingId", "pluginId", provider, "periodKind", "periodKey");

CREATE INDEX "PluginQuotaUsage_runtimeBindingId_unitId_periodKind_period_idx" ON public."PluginQuotaUsage" USING btree ("runtimeBindingId", "unitId", "periodKind", "periodKey");

CREATE INDEX "PluginQuotaUsage_unitId_periodKind_periodKey_idx" ON public."PluginQuotaUsage" USING btree ("unitId", "periodKind", "periodKey");

CREATE INDEX "PluginRegistrySource_enabled_idx" ON public."PluginRegistrySource" USING btree (enabled);

CREATE INDEX "PluginRegistrySource_updatedAt_idx" ON public."PluginRegistrySource" USING btree ("updatedAt");

CREATE UNIQUE INDEX "PluginRegistrySource_url_key" ON public."PluginRegistrySource" USING btree (url);

CREATE UNIQUE INDEX "PluginRemovalAccountAck_pluginInstallationId_whatsAppAccountId_" ON public."PluginRemovalAccountAck" USING btree ("pluginInstallationId", "whatsAppAccountId");

CREATE INDEX "PluginRemovalAccountAck_removalGeneration_idx" ON public."PluginRemovalAccountAck" USING btree ("removalGeneration");

CREATE INDEX "PluginRemovalAccountAck_whatsAppAccountId_acknowledgedAt_idx" ON public."PluginRemovalAccountAck" USING btree ("whatsAppAccountId", "acknowledgedAt");

CREATE INDEX "PluginRuntimeActivation_consumerKind_state_idx" ON public."PluginRuntimeActivation" USING btree ("consumerKind", state);

CREATE INDEX "PluginRuntimeActivation_heartbeatAt_idx" ON public."PluginRuntimeActivation" USING btree ("heartbeatAt");

CREATE INDEX "PluginRuntimeActivation_loadedRevision_idx" ON public."PluginRuntimeActivation" USING btree ("loadedRevision");

CREATE INDEX "PluginRuntimeActivation_runtimeBindingId_idx" ON public."PluginRuntimeActivation" USING btree ("runtimeBindingId");

CREATE INDEX "PluginRuntimeActivation_whatsAppAccountId_idx" ON public."PluginRuntimeActivation" USING btree ("whatsAppAccountId");

CREATE UNIQUE INDEX "PluginRuntimeDrainAck_consumerKey_processInstanceId_key" ON public."PluginRuntimeDrainAck" USING btree ("consumerKey", "processInstanceId");

CREATE INDEX "PluginRuntimeDrainAck_runtimeBindingId_stoppedAt_idx" ON public."PluginRuntimeDrainAck" USING btree ("runtimeBindingId", "stoppedAt");

CREATE INDEX "PluginRuntimeDrainAck_whatsAppAccountId_stoppedAt_idx" ON public."PluginRuntimeDrainAck" USING btree ("whatsAppAccountId", "stoppedAt");

CREATE INDEX "PluginRuntimeRevision_activateAfter_idx" ON public."PluginRuntimeRevision" USING btree ("activateAfter");

CREATE INDEX "PluginRuntimeRevision_updatedAt_idx" ON public."PluginRuntimeRevision" USING btree ("updatedAt");

CREATE INDEX "PrivateChatProfile_botProfileId_idx" ON public."PrivateChatProfile" USING btree ("botProfileId");

CREATE INDEX "PrivateChatProfile_identityId_idx" ON public."PrivateChatProfile" USING btree ("identityId");

CREATE UNIQUE INDEX "PrivateChatProfile_runtimeBindingId_identityId_botProfileId_key" ON public."PrivateChatProfile" USING btree ("runtimeBindingId", "identityId", "botProfileId");

CREATE UNIQUE INDEX "PrivateChatProfile_stands_aside_key" ON public."PrivateChatProfile" USING btree ("runtimeBindingId", "identityId") WHERE ("botProfileId" IS NULL);

CREATE INDEX "PrivateContextChoice_expiresAt_idx" ON public."PrivateContextChoice" USING btree ("expiresAt");

CREATE UNIQUE INDEX "PrivateContextChoice_runtimeBindingId_identityId_pluginId_key" ON public."PrivateContextChoice" USING btree ("runtimeBindingId", "identityId", "pluginId");

CREATE UNIQUE INDEX "RuntimeBindingConfig_runtimeBindingId_key" ON public."RuntimeBindingConfig" USING btree ("runtimeBindingId");

CREATE INDEX "RuntimeBindingConfig_updatedAt_idx" ON public."RuntimeBindingConfig" USING btree ("updatedAt");

CREATE UNIQUE INDEX "RuntimeBinding_envFile_key" ON public."RuntimeBinding" USING btree ("envFile");

CREATE INDEX "RuntimeBinding_updatedAt_idx" ON public."RuntimeBinding" USING btree ("updatedAt");

CREATE INDEX "RuntimeBinding_whatsAppAccountId_idx" ON public."RuntimeBinding" USING btree ("whatsAppAccountId");

CREATE UNIQUE INDEX "RuntimeBinding_whatsAppAccountId_key" ON public."RuntimeBinding" USING btree ("whatsAppAccountId");

CREATE INDEX "RuntimeBinding_whatsAppSessionId_idx" ON public."RuntimeBinding" USING btree ("whatsAppSessionId");

CREATE INDEX "RuntimeLease_expiresAt_idx" ON public."RuntimeLease" USING btree ("expiresAt");

CREATE INDEX "RuntimeLease_runtimeBindingId_idx" ON public."RuntimeLease" USING btree ("runtimeBindingId");

CREATE UNIQUE INDEX "RuntimeLease_whatsAppAccountId_workflowKey_key" ON public."RuntimeLease" USING btree ("whatsAppAccountId", "workflowKey");

CREATE INDEX "RuntimeSetting_key_idx" ON public."RuntimeSetting" USING btree (key);

CREATE INDEX "RuntimeSetting_restartRequirement_idx" ON public."RuntimeSetting" USING btree ("restartRequirement");

CREATE UNIQUE INDEX "RuntimeSetting_whatsAppAccountId_key_key" ON public."RuntimeSetting" USING btree ("whatsAppAccountId", key);

CREATE INDEX "ScopeAccountTransfer_unitId_createdAt_idx" ON public."ScopeAccountTransfer" USING btree ("unitId", "createdAt");

CREATE UNIQUE INDEX "ScopeGroup_botProfileId_groupId_key" ON public."ScopeGroup" USING btree ("botProfileId", "groupId");

CREATE INDEX "ScopeGroup_derivedByPluginId_idx" ON public."ScopeGroup" USING btree ("derivedByPluginId");

CREATE INDEX "ScopeGroup_groupId_idx" ON public."ScopeGroup" USING btree ("groupId");

CREATE INDEX "ScopeGroup_inheritedFromCommunityGroupId_idx" ON public."ScopeGroup" USING btree ("inheritedFromCommunityGroupId");

CREATE INDEX "Scope_kind_idx" ON public."Scope" USING btree (kind);

CREATE INDEX "Scope_parentProfileId_idx" ON public."Scope" USING btree ("parentProfileId");

CREATE INDEX "Scope_whatsAppAccountId_idx" ON public."Scope" USING btree ("whatsAppAccountId");

CREATE INDEX "Scope_whatsAppAccountId_kind_idx" ON public."Scope" USING btree ("whatsAppAccountId", kind);

CREATE INDEX "Scope_whatsAppAccountId_parentProfileId_idx" ON public."Scope" USING btree ("whatsAppAccountId", "parentProfileId");

CREATE UNIQUE INDEX "SensitiveDelivery_namespace_purpose_challenge_key" ON public."TopomareMfaWhatsappReceipt" USING btree ("fingerprintKeyNamespace", purpose, "challengeHmac");

CREATE UNIQUE INDEX "SensitiveMessageSuppression_runtimeBindingId_providerMessageId_" ON public."SensitiveMessageSuppression" USING btree ("runtimeBindingId", "providerMessageId");

CREATE INDEX "StatisticHour_hour_idx" ON public."StatisticHour" USING btree (hour);

CREATE INDEX "StatisticSeen_at_idx" ON public."StatisticSeen" USING btree (at);

CREATE INDEX "TopologyCoverageGrant_pluginId_idx" ON public."TopologyCoverageGrant" USING btree ("pluginId");

CREATE UNIQUE INDEX "TopologyCoverageGrant_rootGroupId_pluginId_key" ON public."TopologyCoverageGrant" USING btree ("rootGroupId", "pluginId");

CREATE INDEX "TopologyCoverageGrant_runtimeBindingId_enabled_idx" ON public."TopologyCoverageGrant" USING btree ("runtimeBindingId", enabled);

CREATE INDEX "TopologyCoverageRequest_runtimeBindingId_processedAt_createdAt_" ON public."TopologyCoverageRequest" USING btree ("runtimeBindingId", "processedAt", "createdAt");

CREATE INDEX "TopologyCoverageShadowDecision_childGroupId_observedAt_idx" ON public."TopologyCoverageShadowDecision" USING btree ("childGroupId", "observedAt");

CREATE INDEX "TopologyCoverageShadowDecision_runtimeBindingId_matched_observe" ON public."TopologyCoverageShadowDecision" USING btree ("runtimeBindingId", matched, "observedAt");

CREATE UNIQUE INDEX "TopomareMfaRate_account_dimension_window_key" ON public."TopomareMfaWhatsappRateWindow" USING btree ("whatsAppAccountId", dimension, "dimensionHmac", "windowStartedAt");

CREATE UNIQUE INDEX "TopomareMfaReceipt_account_purpose_challenge_key" ON public."TopomareMfaWhatsappReceipt" USING btree ("whatsAppAccountId", purpose, "challengeHmac");

CREATE INDEX "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fingerprintKeyI" ON public."TopomareMfaWhatsappRateWindow" USING btree ("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX "TopomareMfaWhatsappRateWindow_windowExpiresAt_idx" ON public."TopomareMfaWhatsappRateWindow" USING btree ("windowExpiresAt");

CREATE INDEX "TopomareMfaWhatsappReceipt_sentAt_idx" ON public."TopomareMfaWhatsappReceipt" USING btree ("sentAt");

CREATE INDEX "TopomareMfaWhatsappReceipt_state_claimExpiresAt_idx" ON public."TopomareMfaWhatsappReceipt" USING btree (state, "claimExpiresAt");

CREATE INDEX "TopomareMfaWhatsappReceipt_whatsAppAccountId_fingerprintKeyId_i" ON public."TopomareMfaWhatsappReceipt" USING btree ("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX "TopomareProviderSignInNoticeReceipt_createdAt_idx" ON public."TopomareProviderSignInNoticeReceipt" USING btree ("createdAt");

CREATE INDEX "TopomareProviderSignInNoticeReceipt_recipientSha256_created_idx" ON public."TopomareProviderSignInNoticeReceipt" USING btree ("recipientSha256", "createdAt");

CREATE INDEX "UnitAuthority_crewId_idx" ON public."UnitAuthority" USING btree ("crewId");

CREATE INDEX "UnitAuthority_soloBotId_idx" ON public."UnitAuthority" USING btree ("soloBotId");

CREATE UNIQUE INDEX "UnitChat_chatId_key" ON public."UnitChat" USING btree ("chatId");

CREATE INDEX "UnitChat_unitId_idx" ON public."UnitChat" USING btree ("unitId");

CREATE INDEX "UnitProfile_importedFrom_idx" ON public."UnitProfile" USING btree ("importedFrom");

CREATE UNIQUE INDEX "UnitProfile_unitId_profileId_key" ON public."UnitProfile" USING btree ("unitId", "profileId");

CREATE INDEX "Unit_ownerBotId_kind_idx" ON public."Unit" USING btree ("ownerBotId", kind);

CREATE INDEX "Unit_rootChatId_idx" ON public."Unit" USING btree ("rootChatId");

CREATE INDEX "Unit_whatsAppAccountId_kind_idx" ON public."Unit" USING btree ("whatsAppAccountId", kind);

CREATE INDEX "WaArchiveAvatar_runtimeBindingId_refreshRequestedAt_idx" ON public."WaArchiveAvatar" USING btree ("runtimeBindingId", "refreshRequestedAt");

CREATE INDEX "WaArchiveAvatar_runtimeBindingId_refreshedAt_idx" ON public."WaArchiveAvatar" USING btree ("runtimeBindingId", "refreshedAt");

CREATE UNIQUE INDEX "WaArchiveAvatar_runtimeBindingId_wid_key" ON public."WaArchiveAvatar" USING btree ("runtimeBindingId", wid);

CREATE UNIQUE INDEX "WaChatArchiveScopeLink_evidenceKey_key" ON public."WaChatArchiveScopeLink" USING btree ("evidenceKey");

CREATE UNIQUE INDEX "WaChatArchiveScopeLink_open_interval_key" ON public."WaChatArchiveScopeLink" USING btree ("runtimeBindingId", "chatId", "unitId") WHERE ("validUntil" IS NULL);

CREATE INDEX "WaChatArchiveScopeLink_runtimeBindingId_chatId_validUntil_idx" ON public."WaChatArchiveScopeLink" USING btree ("runtimeBindingId", "chatId", "validUntil");

CREATE INDEX "WaChatArchiveScopeLink_runtimeBindingId_unitId_chatId_idx" ON public."WaChatArchiveScopeLink" USING btree ("runtimeBindingId", "unitId", "chatId");

CREATE INDEX "WaChatArchiveScopeLink_whatsAppAccountId_idx" ON public."WaChatArchiveScopeLink" USING btree ("whatsAppAccountId");

CREATE INDEX "WaChat_context_idx" ON public."WaChat" USING btree (context);

CREATE UNIQUE INDEX "WaChat_groupId_key" ON public."WaChat" USING btree ("groupId");

CREATE INDEX "WaChat_lastMessageAt_idx" ON public."WaChat" USING btree ("lastMessageAt");

CREATE UNIQUE INDEX "WaChat_runtimeBindingId_chatId_key" ON public."WaChat" USING btree ("runtimeBindingId", "chatId");

CREATE INDEX "WaChat_runtimeBindingId_context_idx" ON public."WaChat" USING btree ("runtimeBindingId", context);

CREATE INDEX "WaChat_runtimeBindingId_lastMessageAt_idx" ON public."WaChat" USING btree ("runtimeBindingId", "lastMessageAt");

CREATE INDEX "WaContactSnapshot_active_lastRefreshAt_idx" ON public."WaContactSnapshot" USING btree (active, "lastRefreshAt");

CREATE INDEX "WaContactSnapshot_lastSeenAt_idx" ON public."WaContactSnapshot" USING btree ("lastSeenAt");

CREATE UNIQUE INDEX "WaContactSnapshot_wid_key" ON public."WaContactSnapshot" USING btree (wid);

CREATE INDEX "WaIdentityAlias_identityId_idx" ON public."WaIdentityAlias" USING btree ("identityId");

CREATE INDEX "WaIdentityAlias_kind_idx" ON public."WaIdentityAlias" USING btree (kind);

CREATE UNIQUE INDEX "WaIdentityAlias_wid_key" ON public."WaIdentityAlias" USING btree (wid);

CREATE INDEX "WaIdentity_lastSeenAt_idx" ON public."WaIdentity" USING btree ("lastSeenAt");

CREATE UNIQUE INDEX "WaIdentity_wid_key" ON public."WaIdentity" USING btree (wid);

CREATE INDEX "WaMessageMedia_runtimeBindingId_expiresAt_idx" ON public."WaMessageMedia" USING btree ("runtimeBindingId", "expiresAt");

CREATE INDEX "WaMessageMedia_runtimeBindingId_redactedAt_idx" ON public."WaMessageMedia" USING btree ("runtimeBindingId", "redactedAt");

CREATE INDEX "WaMessageMedia_runtimeBindingId_storedAt_idx" ON public."WaMessageMedia" USING btree ("runtimeBindingId", "storedAt");

CREATE INDEX "WaMessageMedia_sha256_idx" ON public."WaMessageMedia" USING btree (sha256);

CREATE INDEX "WaMessageMedia_waMessageId_idx" ON public."WaMessageMedia" USING btree ("waMessageId");

CREATE INDEX "WaMessageMention_mentionedWid_idx" ON public."WaMessageMention" USING btree ("mentionedWid");

CREATE UNIQUE INDEX "WaMessageMention_searchDocumentId_ordinal_key" ON public."WaMessageMention" USING btree ("searchDocumentId", ordinal);

CREATE INDEX "WaMessageReaction_runtimeBindingId_reactorWid_reactedAt_idx" ON public."WaMessageReaction" USING btree ("runtimeBindingId", "reactorWid", "reactedAt");

CREATE INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactedAt_idx" ON public."WaMessageReaction" USING btree ("runtimeBindingId", "targetWaMsgId", "reactedAt");

CREATE UNIQUE INDEX "WaMessageReaction_runtimeBindingId_targetWaMsgId_reactorWid_key" ON public."WaMessageReaction" USING btree ("runtimeBindingId", "targetWaMsgId", "reactorWid");

CREATE UNIQUE INDEX "WaMessageReaction_sourceWaMessageId_key" ON public."WaMessageReaction" USING btree ("sourceWaMessageId");

CREATE INDEX "WaMessageReply_targetWaMsgId_idx" ON public."WaMessageReply" USING btree ("targetWaMsgId");

CREATE UNIQUE INDEX "WaMessageReply_waMessageId_key" ON public."WaMessageReply" USING btree ("waMessageId");

CREATE INDEX "WaMessageSearchDocument_authorWid_timestamp_idx" ON public."WaMessageSearchDocument" USING btree ("authorWid", "timestamp");

CREATE INDEX "WaMessageSearchDocument_chatId_timestamp_idx" ON public."WaMessageSearchDocument" USING btree ("chatId", "timestamp");

CREATE INDEX "WaMessageSearchDocument_expiresAt_idx" ON public."WaMessageSearchDocument" USING btree ("expiresAt");

CREATE INDEX "WaMessageSearchDocument_messageType_timestamp_idx" ON public."WaMessageSearchDocument" USING btree ("messageType", "timestamp");

CREATE INDEX "WaMessageSearchDocument_redactedAt_idx" ON public."WaMessageSearchDocument" USING btree ("redactedAt");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_authorWid_timestam_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "authorWid", "timestamp");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_paginationT_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "chatId", "paginationTimestamp", id);

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_timestamp_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "chatId", "timestamp");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_expiresAt_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "expiresAt");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_firstArchivedAt_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "firstArchivedAt");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_messageType_timest_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "messageType", "timestamp");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_redactedAt_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "redactedAt");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_storedAt_idx" ON public."WaMessageSearchDocument" USING btree ("runtimeBindingId", "storedAt");

CREATE INDEX "WaMessageSearchDocument_storedAt_idx" ON public."WaMessageSearchDocument" USING btree ("storedAt");

CREATE UNIQUE INDEX "WaMessageSearchDocument_waMessageId_key" ON public."WaMessageSearchDocument" USING btree ("waMessageId");

CREATE INDEX "WaMessage_authorWid_timestamp_idx" ON public."WaMessage" USING btree ("authorWid", "timestamp");

CREATE INDEX "WaMessage_chatId_timestamp_idx" ON public."WaMessage" USING btree ("chatId", "timestamp");

CREATE INDEX "WaMessage_processedAt_idx" ON public."WaMessage" USING btree ("processedAt");

CREATE INDEX "WaMessage_runtimeBindingId_archiveDisposition_timestamp_idx" ON public."WaMessage" USING btree ("runtimeBindingId", "archiveDisposition", "timestamp");

CREATE INDEX "WaMessage_runtimeBindingId_authorWid_timestamp_idx" ON public."WaMessage" USING btree ("runtimeBindingId", "authorWid", "timestamp");

CREATE INDEX "WaMessage_runtimeBindingId_chatId_timestamp_idx" ON public."WaMessage" USING btree ("runtimeBindingId", "chatId", "timestamp");

CREATE INDEX "WaMessage_runtimeBindingId_processedAt_idx" ON public."WaMessage" USING btree ("runtimeBindingId", "processedAt");

CREATE UNIQUE INDEX "WaMessage_runtimeBindingId_waMsgId_key" ON public."WaMessage" USING btree ("runtimeBindingId", "waMsgId");

CREATE INDEX "WaObjectStateEvent_receiptOrderingReviewRequired_eventKind_idx" ON public."WaObjectStateEvent" USING btree ("receiptOrderingReviewRequired", "eventKind");

CREATE INDEX "WaObjectStateEvent_runtimeBindingId_actorWid_eventKind_occu_idx" ON public."WaObjectStateEvent" USING btree ("runtimeBindingId", "actorWid", "eventKind", "occurredAt");

CREATE UNIQUE INDEX "WaObjectStateEvent_runtimeBindingId_sourceWaMsgId_key" ON public."WaObjectStateEvent" USING btree ("runtimeBindingId", "sourceWaMsgId");

CREATE INDEX "WaObjectStateEvent_runtimeBindingId_targetWaMsgId_eventKind_idx" ON public."WaObjectStateEvent" USING btree ("runtimeBindingId", "targetWaMsgId", "eventKind", "occurredAt");

CREATE INDEX "WaObjectStateEvent_targetWaMessageId_idx" ON public."WaObjectStateEvent" USING btree ("targetWaMessageId");

CREATE INDEX "WhatsAppAccountContact_whatsAppAccountId_active_lastRefresh_idx" ON public."WhatsAppAccountContact" USING btree ("whatsAppAccountId", active, "lastRefreshAt");

CREATE UNIQUE INDEX "WhatsAppAccountContact_whatsAppAccountId_wid_key" ON public."WhatsAppAccountContact" USING btree ("whatsAppAccountId", wid);

CREATE INDEX "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_idx" ON public."WhatsAppAccountProcessingReceipt" USING btree ("firstRuntimeBindingId");

CREATE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_chatId_f_idx" ON public."WhatsAppAccountProcessingReceipt" USING btree ("whatsAppAccountId", "chatId", "firstSeenAt");

CREATE UNIQUE INDEX "WhatsAppAccountProcessingReceipt_whatsAppAccountId_waMsgId_key" ON public."WhatsAppAccountProcessingReceipt" USING btree ("whatsAppAccountId", "waMsgId");

CREATE UNIQUE INDEX "WhatsAppAccount_identityId_key" ON public."WhatsAppAccount" USING btree ("identityId");

CREATE INDEX "WhatsAppAccount_phoneNumber_idx" ON public."WhatsAppAccount" USING btree ("phoneNumber");

CREATE UNIQUE INDEX "WhatsAppAccount_phoneNumber_key" ON public."WhatsAppAccount" USING btree ("phoneNumber");

CREATE INDEX "WhatsAppAccount_updatedAt_idx" ON public."WhatsAppAccount" USING btree ("updatedAt");

CREATE UNIQUE INDEX "WhatsAppAccount_wid_key" ON public."WhatsAppAccount" USING btree (wid);

CREATE UNIQUE INDEX "WhatsAppCloudBinding_phoneNumberId_key" ON public."WhatsAppCloudBinding" USING btree ("phoneNumberId");

CREATE INDEX "WhatsAppProviderLink_providerId_status_idx" ON public."WhatsAppProviderLink" USING btree ("providerId", status);

CREATE INDEX "WhatsAppProviderLink_updatedAt_idx" ON public."WhatsAppProviderLink" USING btree ("updatedAt");

CREATE UNIQUE INDEX "WhatsAppProviderLink_whatsAppAccountId_providerId_key" ON public."WhatsAppProviderLink" USING btree ("whatsAppAccountId", "providerId");

CREATE INDEX "WhatsAppProviderLink_whatsAppSessionId_idx" ON public."WhatsAppProviderLink" USING btree ("whatsAppSessionId");

CREATE INDEX "WhatsAppSession_state_idx" ON public."WhatsAppSession" USING btree (state);

CREATE INDEX "WhatsAppSession_updatedAt_idx" ON public."WhatsAppSession" USING btree ("updatedAt");

CREATE INDEX "WhatsAppSession_whatsAppAccountId_idx" ON public."WhatsAppSession" USING btree ("whatsAppAccountId");

CREATE INDEX "WhatsAppSession_wid_idx" ON public."WhatsAppSession" USING btree (wid);

CREATE UNIQUE INDEX "WorkflowApproval_runId_proposalDigest_key" ON public."WorkflowApproval" USING btree ("runId", "proposalDigest");

CREATE UNIQUE INDEX "WorkflowNodeExecution_runId_nodeId_key" ON public."WorkflowNodeExecution" USING btree ("runId", "nodeId");

CREATE UNIQUE INDEX "WorkflowProposal_runId_revision_key" ON public."WorkflowProposal" USING btree ("runId", revision);

CREATE INDEX "WorkflowRun_runtimeBindingId_actorIdentityId_chatId_status_idx" ON public."WorkflowRun" USING btree ("runtimeBindingId", "actorIdentityId", "chatId", status);

CREATE UNIQUE INDEX "WorkflowRun_runtimeBindingId_source_sourceKey_key" ON public."WorkflowRun" USING btree ("runtimeBindingId", source, "sourceKey");

CREATE INDEX "WorkflowRun_runtimeBindingId_status_nextAttemptAt_idx" ON public."WorkflowRun" USING btree ("runtimeBindingId", status, "nextAttemptAt");

CREATE UNIQUE INDEX platform_transport_key ON public."RuntimeSetting" USING btree (key) WHERE (("whatsAppAccountId" IS NULL) AND (key = ANY (ARRAY['transport.nativeControls'::text, 'transport.trafficLimits'::text, 'transport.privateMessageSafety'::text, 'transport.groupControlGovernor'::text])));

CREATE TRIGGER "FlowContinuation_cleanup_orphan" AFTER UPDATE OF "flowSessionId", "resumedSessionId" ON public."FlowContinuation" FOR EACH ROW EXECUTE FUNCTION public.wabp_cleanup_orphan_flow_continuation();

CREATE TRIGGER "LanguagePackInstallation_identity_scope_fkey" BEFORE INSERT OR UPDATE OF "scopeKind", "subjectId" ON public."LanguagePackInstallation" FOR EACH ROW EXECUTE FUNCTION public."enforceLanguagePackIdentityScope"();

CREATE TRIGGER "LocalePreference_identity_subject_fkey" BEFORE INSERT OR UPDATE OF "subjectKind", "subjectId" ON public."LocalePreference" FOR EACH ROW EXECUTE FUNCTION public."enforceLocalePreferenceIdentitySubject"();

CREATE TRIGGER "ScopeGroup_chat_unit_ensure" AFTER INSERT ON public."ScopeGroup" FOR EACH ROW EXECUTE FUNCTION public.wabp_chat_unit_ensure();

CREATE TRIGGER "WaArchiveGroupVisibilityChanged" AFTER INSERT OR UPDATE OF "linkedParentChatId", "isHidden", "visibilityObservedAt" ON public."GroupCommunityMetadata" FOR EACH ROW EXECUTE FUNCTION public.wabp_archive_group_visibility_sync();

CREATE TRIGGER "WaIdentityAlias_wid_ownership" BEFORE INSERT OR UPDATE OF wid, "identityId" ON public."WaIdentityAlias" FOR EACH ROW EXECUTE FUNCTION public.enforce_wa_identity_alias_wid_ownership();

CREATE TRIGGER "WaIdentity_i18n_subjects_cascade" BEFORE DELETE ON public."WaIdentity" FOR EACH ROW EXECUTE FUNCTION public."cascadeI18nIdentitySubjects"();

CREATE TRIGGER "WaIdentity_primary_wid_ownership" BEFORE INSERT OR UPDATE OF wid ON public."WaIdentity" FOR EACH ROW EXECUTE FUNCTION public.enforce_wa_identity_primary_wid_ownership();

CREATE TRIGGER account_default_unit AFTER INSERT ON public."Scope" FOR EACH ROW WHEN ((new.kind = 'GLOBAL'::public."ScopeKind")) EXECUTE FUNCTION public.wabp_account_default_unit();

CREATE TRIGGER archive_registry_added AFTER INSERT ON public."GroupRegistry" FOR EACH ROW EXECUTE FUNCTION public.wabp_archive_group_lifecycle();

CREATE TRIGGER archive_registry_changed AFTER UPDATE OF "enrollmentStatus", "standsAside" ON public."GroupRegistry" FOR EACH ROW WHEN (((old."enrollmentStatus" IS DISTINCT FROM new."enrollmentStatus") OR (old."standsAside" IS DISTINCT FROM new."standsAside"))) EXECUTE FUNCTION public.wabp_archive_group_lifecycle();

CREATE TRIGGER archive_registry_removed AFTER DELETE ON public."GroupRegistry" FOR EACH ROW EXECUTE FUNCTION public.wabp_archive_group_lifecycle();

CREATE TRIGGER archive_unit_chat_added AFTER INSERT ON public."UnitChat" FOR EACH ROW EXECUTE FUNCTION public.wabp_archive_unit_chat_changed();

CREATE TRIGGER archive_unit_chat_moved AFTER UPDATE OF "chatId", "unitId" ON public."UnitChat" FOR EACH ROW WHEN (((old."chatId" <> new."chatId") OR (old."unitId" <> new."unitId"))) EXECUTE FUNCTION public.wabp_archive_unit_chat_changed();

CREATE TRIGGER archive_unit_chat_removed AFTER DELETE ON public."UnitChat" FOR EACH ROW EXECUTE FUNCTION public.wabp_archive_unit_chat_changed();

CREATE TRIGGER companion_route_change AFTER UPDATE OF "accountId", "sessionId", "manualExit", "targetNumber", "routeKey" ON public."WhatsmeowCompanion" FOR EACH ROW WHEN ((old.* IS DISTINCT FROM new.*)) EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_route_membership AFTER INSERT OR DELETE ON public."WhatsmeowCompanion" FOR EACH ROW EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_route_phone AFTER UPDATE OF "phoneNumber", wid ON public."WhatsAppAccount" FOR EACH ROW WHEN (((old."phoneNumber" IS DISTINCT FROM new."phoneNumber") OR (old.wid IS DISTINCT FROM new.wid))) EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_runtime_change AFTER UPDATE OF "whatsAppSessionId", "whatsAppAccountId" ON public."RuntimeBinding" FOR EACH ROW WHEN (((old."whatsAppSessionId" IS DISTINCT FROM new."whatsAppSessionId") OR (old."whatsAppAccountId" IS DISTINCT FROM new."whatsAppAccountId"))) EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_runtime_membership AFTER INSERT OR DELETE ON public."RuntimeBinding" FOR EACH ROW EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_workspace_change AFTER UPDATE OF "localAuthPath", "whatsAppAccountId" ON public."WhatsAppSession" FOR EACH ROW WHEN (((old."localAuthPath" IS DISTINCT FROM new."localAuthPath") OR (old."whatsAppAccountId" IS DISTINCT FROM new."whatsAppAccountId"))) EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER companion_workspace_membership AFTER INSERT OR DELETE ON public."WhatsAppSession" FOR EACH ROW EXECUTE FUNCTION public.wabp_companion_routes_changed();

CREATE TRIGGER fence_profile_mode_delete BEFORE DELETE ON public."BotSetting" FOR EACH ROW WHEN ((old.key = 'platform.profiles.v2'::text)) EXECUTE FUNCTION public.wabp_fence_profile_mode();

CREATE TRIGGER fence_profile_mode_update BEFORE UPDATE ON public."BotSetting" FOR EACH ROW WHEN (((old.key = 'platform.profiles.v2'::text) AND ((new.key <> old.key) OR ((new."valueJson" -> 'enabled'::text) IS DISTINCT FROM 'true'::jsonb)))) EXECUTE FUNCTION public.wabp_fence_profile_mode();

CREATE TRIGGER retired_bot_guard BEFORE INSERT OR UPDATE OF "whatsAppAccountId" ON public."Bot" FOR EACH ROW EXECUTE FUNCTION public.prevent_retired_binding();

CREATE TRIGGER retired_runtime_guard BEFORE INSERT OR UPDATE OF "desiredRunning", "whatsAppAccountId" ON public."RuntimeBinding" FOR EACH ROW WHEN (new."desiredRunning") EXECUTE FUNCTION public.prevent_retired_binding();

CREATE TRIGGER retired_sender_guard BEFORE DELETE OR UPDATE ON public."WhatsAppAccount" FOR EACH ROW EXECUTE FUNCTION public.protect_retired_sender();

CREATE TRIGGER stats_binding AFTER INSERT OR UPDATE OF "whatsAppSessionId" ON public."RuntimeBinding" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_binding_change();

CREATE TRIGGER stats_disconnect AFTER UPDATE OF state ON public."WhatsAppSession" FOR EACH ROW WHEN (((new.state = 'DISCONNECTED'::public."WhatsAppSessionState") AND (old.state IS DISTINCT FROM new.state))) EXECUTE FUNCTION public.wabp_stats_disconnect();

CREATE TRIGGER stats_fixture_mark AFTER INSERT OR DELETE OR UPDATE OF key, "valueJson" ON public."BotSetting" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_mark_change();

CREATE TRIGGER stats_forget_native_parent BEFORE DELETE ON public."GroupRegistry" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_native_parent_change();

CREATE TRIGGER stats_message AFTER INSERT OR UPDATE OF "archiveDisposition" ON public."WaMessage" FOR EACH ROW WHEN ((new."archiveDisposition" = 'user_content'::text)) EXECUTE FUNCTION public.wabp_stats_message_change();

CREATE TRIGGER stats_native_parent AFTER INSERT OR DELETE OR UPDATE OF "linkedParentChatId" ON public."GroupCommunityMetadata" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_native_parent_change();

CREATE TRIGGER stats_outbox AFTER UPDATE OF status, "nextAttemptAt" ON public."OutboxMessage" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_outbox_change();

CREATE TRIGGER stats_outbox_origin BEFORE INSERT ON public."OutboxMessage" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_outbox_origin();

CREATE TRIGGER stats_policy_delete AFTER DELETE ON public."BotSetting" FOR EACH ROW WHEN ((old.key = ANY (ARRAY['runtime.crews.v1'::text, 'whatsappWeb.compatibility.targets.v1'::text]))) EXECUTE FUNCTION public.wabp_stats_policy_change();

CREATE TRIGGER stats_policy_write AFTER INSERT OR UPDATE ON public."BotSetting" FOR EACH ROW WHEN ((new.key = ANY (ARRAY['runtime.crews.v1'::text, 'whatsappWeb.compatibility.targets.v1'::text]))) EXECUTE FUNCTION public.wabp_stats_policy_change();

CREATE TRIGGER stats_target_ids BEFORE INSERT OR UPDATE OF "valueJson" ON public."BotSetting" FOR EACH ROW WHEN ((new.key = 'whatsappWeb.compatibility.targets.v1'::text)) EXECUTE FUNCTION public.wabp_stats_stabilize_target();

CREATE TRIGGER stats_unit_chat AFTER INSERT OR DELETE OR UPDATE OF "chatId", "unitId" ON public."UnitChat" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_unit_chat_change();

CREATE TRIGGER stats_unit_root AFTER INSERT OR DELETE OR UPDATE OF kind, "rootChatId" ON public."Unit" FOR EACH ROW EXECUTE FUNCTION public.wabp_stats_unit_root_change();

CREATE TRIGGER terminal_native_link BEFORE INSERT OR UPDATE OF "linkedParentChatId" ON public."GroupCommunityMetadata" FOR EACH ROW EXECUTE FUNCTION public.wabp_terminal_native_link();

CREATE TRIGGER wabp_legacy_voice_assignment AFTER INSERT ON public."AssistantScopePersonality" FOR EACH ROW EXECUTE FUNCTION public.wabp_legacy_voice_assignment();

CREATE TRIGGER wabp_legacy_voice_candidate_source BEFORE INSERT ON public."AssistantHumourCandidate" FOR EACH ROW EXECUTE FUNCTION public.wabp_legacy_voice_source();

CREATE TRIGGER wabp_legacy_voice_evidence_source BEFORE INSERT ON public."AssistantScopeEvidence" FOR EACH ROW EXECUTE FUNCTION public.wabp_legacy_voice_source();

ALTER TABLE ONLY public."AccessRestriction"
    ADD CONSTRAINT "AccessRestriction_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AccessRestriction"
    ADD CONSTRAINT "AccessRestriction_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AccessRestriction"
    ADD CONSTRAINT "AccessRestriction_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AccountRestriction"
    ADD CONSTRAINT "AccountRestriction_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ActionRateLimit"
    ADD CONSTRAINT "ActionRateLimit_actorIdentityId_fkey" FOREIGN KEY ("actorIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantHumourCandidate"
    ADD CONSTRAINT "AssistantHumourCandidate_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."AssistantScopePersonality"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantPersonalityRoom"
    ADD CONSTRAINT "AssistantPersonalityRoom_botIdentityId_fkey" FOREIGN KEY ("botIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantPersonalityRoom"
    ADD CONSTRAINT "AssistantPersonalityRoom_scopeGroupId_fkey" FOREIGN KEY ("scopeGroupId") REFERENCES public."ScopeGroup"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantPracticeEvidence"
    ADD CONSTRAINT "AssistantPracticeEvidence_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES public."AssistantPersonalityRoom"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantScopeEvidence"
    ADD CONSTRAINT "AssistantScopeEvidence_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."AssistantScopePersonality"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantScopeEvidence"
    ADD CONSTRAINT "AssistantScopeEvidence_profileId_semanticCandidateId_fkey" FOREIGN KEY ("profileId", "semanticCandidateId") REFERENCES public."AssistantHumourCandidate"("profileId", id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantScopePersonality"
    ADD CONSTRAINT "AssistantScopePersonality_botIdentityId_fkey" FOREIGN KEY ("botIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AssistantScopePersonality"
    ADD CONSTRAINT "AssistantScopePersonality_ownerBotId_fkey" FOREIGN KEY ("ownerBotId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."AssistantScopePersonality"
    ADD CONSTRAINT "AssistantScopePersonality_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AssistantScopePersonality"
    ADD CONSTRAINT "AssistantScopePersonality_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."AssistantThreadMessage"
    ADD CONSTRAINT "AssistantThreadMessage_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES public."AssistantThreadMessage"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AssistantThreadMessage"
    ADD CONSTRAINT "AssistantThreadMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantThreadMessage"
    ADD CONSTRAINT "AssistantThreadMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES public."AssistantThread"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantThreadMessage"
    ADD CONSTRAINT "AssistantThreadMessage_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantThread"
    ADD CONSTRAINT "AssistantThread_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantThread"
    ADD CONSTRAINT "AssistantThread_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantVoiceAssignment"
    ADD CONSTRAINT "AssistantVoiceAssignment_botIdentityId_fkey" FOREIGN KEY ("botIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantVoiceAssignment"
    ADD CONSTRAINT "AssistantVoiceAssignment_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."AssistantVoiceAssignment"
    ADD CONSTRAINT "AssistantVoiceAssignment_voiceId_fkey" FOREIGN KEY ("voiceId") REFERENCES public."AssistantScopePersonality"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_actorIdentityId_fkey" FOREIGN KEY ("actorIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."AuditLog"
    ADD CONSTRAINT "AuditLog_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."BotAccountChange"
    ADD CONSTRAINT "BotAccountChange_botId_fkey" FOREIGN KEY ("botId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."BotAssignmentOverride"
    ADD CONSTRAINT "BotAssignmentOverride_botId_fkey" FOREIGN KEY ("botId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."BotRoute"
    ADD CONSTRAINT "BotRoute_botId_fkey" FOREIGN KEY ("botId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."BotRoute"
    ADD CONSTRAINT "BotRoute_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."Bot"
    ADD CONSTRAINT "Bot_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."CrewMembership"
    ADD CONSTRAINT "CrewMembership_botId_fkey" FOREIGN KEY ("botId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."CrewMembership"
    ADD CONSTRAINT "CrewMembership_crewId_fkey" FOREIGN KEY ("crewId") REFERENCES public."CrewIdentity"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."CrewProfileRule"
    ADD CONSTRAINT "CrewProfileRule_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."CrewWorkClaim"
    ADD CONSTRAINT "CrewWorkClaim_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FederatedSubjectLink"
    ADD CONSTRAINT "FederatedSubjectLink_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."FlowCompletionDelivery"
    ADD CONSTRAINT "FlowCompletionDelivery_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES public."FlowSession"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowContinuation"
    ADD CONSTRAINT "FlowContinuation_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES public."FlowSession"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."FlowContinuation"
    ADD CONSTRAINT "FlowContinuation_resumedSessionId_fkey" FOREIGN KEY ("resumedSessionId") REFERENCES public."FlowSession"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."FlowNativeRsvp"
    ADD CONSTRAINT "FlowNativeRsvp_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES public."FlowNativeEvent"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowPromptMessage"
    ADD CONSTRAINT "FlowPromptMessage_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES public."FlowPrompt"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowPromptVote"
    ADD CONSTRAINT "FlowPromptVote_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES public."FlowPrompt"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowPromptVote"
    ADD CONSTRAINT "FlowPromptVote_flowPromptMessageId_fkey" FOREIGN KEY ("flowPromptMessageId") REFERENCES public."FlowPromptMessage"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."FlowPromptVote"
    ADD CONSTRAINT "FlowPromptVote_voterIdentityId_fkey" FOREIGN KEY ("voterIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowPrompt"
    ADD CONSTRAINT "FlowPrompt_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES public."FlowSession"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowPrompt"
    ADD CONSTRAINT "FlowPrompt_lockedByIdentityId_fkey" FOREIGN KEY ("lockedByIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."FlowSession"
    ADD CONSTRAINT "FlowSession_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowSession"
    ADD CONSTRAINT "FlowSession_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."FlowSession"
    ADD CONSTRAINT "FlowSession_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."GroupCapabilitySnapshot"
    ADD CONSTRAINT "GroupCapabilitySnapshot_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."GroupCommunityMetadata"
    ADD CONSTRAINT "GroupCommunityMetadata_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."GroupDiscoverySuppression"
    ADD CONSTRAINT "GroupDiscoverySuppression_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."GroupRegistry"
    ADD CONSTRAINT "GroupRegistry_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."IdentityAccessRecord"
    ADD CONSTRAINT "IdentityAccessRecord_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."IdentityAccessRecord"
    ADD CONSTRAINT "IdentityAccessRecord_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."IdentityAccessRecord"
    ADD CONSTRAINT "IdentityAccessRecord_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."IdentityAccessRecord"
    ADD CONSTRAINT "IdentityAccessRecord_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."LanguagePackInstallation"
    ADD CONSTRAINT "LanguagePackInstallation_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."LanguagePackRevision"
    ADD CONSTRAINT "LanguagePackRevision_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES public."LanguagePackInstallation"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."LocalePreference"
    ADD CONSTRAINT "LocalePreference_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."MenuOption"
    ADD CONSTRAINT "MenuOption_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES public."FlowSession"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."OperationalWork"
    ADD CONSTRAINT "OperationalWork_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES public."OperationalAssignment"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."OperatorConsoleSession"
    ADD CONSTRAINT "OperatorConsoleSession_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES public."OperatorConsoleAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PiwigoGalleryCallbackReceipt"
    ADD CONSTRAINT "PiwigoGalleryCallbackReceipt_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginCrewReceipt"
    ADD CONSTRAINT "PluginCrewReceipt_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES public."PluginCrewItem"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginIdentityConfig"
    ADD CONSTRAINT "PluginIdentityConfig_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginIdentityConfig"
    ADD CONSTRAINT "PluginIdentityConfig_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginIdentityConfig"
    ADD CONSTRAINT "PluginIdentityConfig_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginInstance"
    ADD CONSTRAINT "PluginInstance_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginQuotaUsage"
    ADD CONSTRAINT "PluginQuotaUsage_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginQuotaUsage"
    ADD CONSTRAINT "PluginQuotaUsage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginQuotaUsage"
    ADD CONSTRAINT "PluginQuotaUsage_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginRemovalAccountAck"
    ADD CONSTRAINT "PluginRemovalAccountAck_pluginInstallationId_fkey" FOREIGN KEY ("pluginInstallationId") REFERENCES public."PluginInstallation"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PluginRemovalAccountAck"
    ADD CONSTRAINT "PluginRemovalAccountAck_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateChatProfile"
    ADD CONSTRAINT "PrivateChatProfile_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateChatProfile"
    ADD CONSTRAINT "PrivateChatProfile_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateChatProfile"
    ADD CONSTRAINT "PrivateChatProfile_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateContextChoice"
    ADD CONSTRAINT "PrivateContextChoice_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateContextChoice"
    ADD CONSTRAINT "PrivateContextChoice_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateContextChoice"
    ADD CONSTRAINT "PrivateContextChoice_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."PrivateContextChoice"
    ADD CONSTRAINT "PrivateContextChoice_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeBindingConfig"
    ADD CONSTRAINT "RuntimeBindingConfig_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeBinding"
    ADD CONSTRAINT "RuntimeBinding_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeBinding"
    ADD CONSTRAINT "RuntimeBinding_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES public."WhatsAppSession"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeLease"
    ADD CONSTRAINT "RuntimeLease_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeLease"
    ADD CONSTRAINT "RuntimeLease_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."RuntimeSetting"
    ADD CONSTRAINT "RuntimeSetting_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ScopeGroup"
    ADD CONSTRAINT "ScopeGroup_botProfileId_fkey" FOREIGN KEY ("botProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ScopeGroup"
    ADD CONSTRAINT "ScopeGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."ScopeGroup"
    ADD CONSTRAINT "ScopeGroup_inheritedFromCommunityGroupId_fkey" FOREIGN KEY ("inheritedFromCommunityGroupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."Scope"
    ADD CONSTRAINT "Scope_createdByIdentityId_fkey" FOREIGN KEY ("createdByIdentityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."Scope"
    ADD CONSTRAINT "Scope_parentProfileId_fkey" FOREIGN KEY ("parentProfileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."Scope"
    ADD CONSTRAINT "Scope_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."TopologyCoverageGrant"
    ADD CONSTRAINT "TopologyCoverageGrant_rootGroupId_fkey" FOREIGN KEY ("rootGroupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."TopomareMfaWhatsappRateWindow"
    ADD CONSTRAINT "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."TopomareMfaWhatsappReceipt"
    ADD CONSTRAINT "TopomareMfaWhatsappReceipt_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitAuthority"
    ADD CONSTRAINT "UnitAuthority_crewId_fkey" FOREIGN KEY ("crewId") REFERENCES public."CrewIdentity"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitAuthority"
    ADD CONSTRAINT "UnitAuthority_soloBotId_fkey" FOREIGN KEY ("soloBotId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitAuthority"
    ADD CONSTRAINT "UnitAuthority_unitId_defaultProfileId_fkey" FOREIGN KEY ("unitId", "defaultProfileId") REFERENCES public."UnitProfile"("unitId", "profileId") ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitAuthority"
    ADD CONSTRAINT "UnitAuthority_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitChat"
    ADD CONSTRAINT "UnitChat_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."UnitProfile"
    ADD CONSTRAINT "UnitProfile_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES public."Scope"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitProfile"
    ADD CONSTRAINT "UnitProfile_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."Unit"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitSpecialist"
    ADD CONSTRAINT "UnitSpecialist_botId_fkey" FOREIGN KEY ("botId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."UnitSpecialist"
    ADD CONSTRAINT "UnitSpecialist_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES public."UnitAuthority"("unitId") ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."UnitSpecialist"
    ADD CONSTRAINT "UnitSpecialist_unitId_profileId_fkey" FOREIGN KEY ("unitId", "profileId") REFERENCES public."UnitProfile"("unitId", "profileId") ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."Unit"
    ADD CONSTRAINT "Unit_ownerBotId_fkey" FOREIGN KEY ("ownerBotId") REFERENCES public."Bot"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."Unit"
    ADD CONSTRAINT "Unit_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."WaArchiveAvatar"
    ADD CONSTRAINT "WaArchiveAvatar_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaChat"
    ADD CONSTRAINT "WaChat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES public."GroupRegistry"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."WaChat"
    ADD CONSTRAINT "WaChat_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaIdentityAlias"
    ADD CONSTRAINT "WaIdentityAlias_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageMedia"
    ADD CONSTRAINT "WaMessageMedia_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageMedia"
    ADD CONSTRAINT "WaMessageMedia_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES public."WaMessage"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageMention"
    ADD CONSTRAINT "WaMessageMention_searchDocumentId_fkey" FOREIGN KEY ("searchDocumentId") REFERENCES public."WaMessageSearchDocument"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageReaction"
    ADD CONSTRAINT "WaMessageReaction_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageReaction"
    ADD CONSTRAINT "WaMessageReaction_sourceWaMessageId_fkey" FOREIGN KEY ("sourceWaMessageId") REFERENCES public."WaMessage"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageReply"
    ADD CONSTRAINT "WaMessageReply_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES public."WaMessage"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageSearchDocument"
    ADD CONSTRAINT "WaMessageSearchDocument_runtimeBindingId_chatId_fkey" FOREIGN KEY ("runtimeBindingId", "chatId") REFERENCES public."WaChat"("runtimeBindingId", "chatId") ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessageSearchDocument"
    ADD CONSTRAINT "WaMessageSearchDocument_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES public."WaMessage"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaMessage"
    ADD CONSTRAINT "WaMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaObjectStateEvent"
    ADD CONSTRAINT "WaObjectStateEvent_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WaObjectStateEvent"
    ADD CONSTRAINT "WaObjectStateEvent_targetWaMessageId_fkey" FOREIGN KEY ("targetWaMessageId") REFERENCES public."WaMessage"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsAppAccountProcessingReceipt"
    ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_firstRuntimeBindingId_fkey" FOREIGN KEY ("firstRuntimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."WhatsAppAccountProcessingReceipt"
    ADD CONSTRAINT "WhatsAppAccountProcessingReceipt_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsAppAccount"
    ADD CONSTRAINT "WhatsAppAccount_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES public."WaIdentity"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE ONLY public."WhatsAppCloudBinding"
    ADD CONSTRAINT "WhatsAppCloudBinding_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsAppCloudWindow"
    ADD CONSTRAINT "WhatsAppCloudWindow_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES public."RuntimeBinding"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsAppProviderLink"
    ADD CONSTRAINT "WhatsAppProviderLink_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsAppProviderLink"
    ADD CONSTRAINT "WhatsAppProviderLink_whatsAppSessionId_fkey" FOREIGN KEY ("whatsAppSessionId") REFERENCES public."WhatsAppSession"(id) ON UPDATE CASCADE ON DELETE SET NULL;

ALTER TABLE ONLY public."WhatsAppSession"
    ADD CONSTRAINT "WhatsAppSession_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES public."WhatsAppAccount"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES public."WhatsAppAccount"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."WhatsmeowCompanion"
    ADD CONSTRAINT "WhatsmeowCompanion_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES public."WhatsAppSession"(id) ON DELETE CASCADE;

ALTER TABLE ONLY public."WorkflowApproval"
    ADD CONSTRAINT "WorkflowApproval_runId_fkey" FOREIGN KEY ("runId") REFERENCES public."WorkflowRun"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WorkflowNodeExecution"
    ADD CONSTRAINT "WorkflowNodeExecution_runId_fkey" FOREIGN KEY ("runId") REFERENCES public."WorkflowRun"(id) ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public."WorkflowProposal"
    ADD CONSTRAINT "WorkflowProposal_runId_fkey" FOREIGN KEY ("runId") REFERENCES public."WorkflowRun"(id) ON UPDATE CASCADE ON DELETE CASCADE;

GRANT USAGE ON SCHEMA public TO wabp_lifecycle_broker;

GRANT SELECT ON TABLE public.wabp_lifecycle_planned_recycles_v1 TO wabp_lifecycle_broker;

GRANT SELECT ON TABLE public.wabp_lifecycle_runtime_bindings_v1 TO wabp_lifecycle_broker;


RESET check_function_bodies;

-- 20261218130000_chat_delivery_state (empty database)
BEGIN;

CREATE TABLE "WaMessageDelivery" (
    "runtimeBindingId" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "playedAt" TIMESTAMP(3),
    "recipientCount" INTEGER,
    "deliveredCount" INTEGER NOT NULL DEFAULT 0,
    "readCount" INTEGER NOT NULL DEFAULT 0,
    "playedCount" INTEGER NOT NULL DEFAULT 0,
    "recipients" JSONB NOT NULL,
    CONSTRAINT "WaMessageDelivery_pkey" PRIMARY KEY ("runtimeBindingId", "waMsgId"),
    CONSTRAINT "WaMessageDelivery_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "WaChatState" (
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "readThroughAt" TIMESTAMP(3),
    "markedUnread" BOOLEAN,
    "markedUnreadAt" TIMESTAMP(3),
    "seededUnread" INTEGER,
    "seededUnreadAt" TIMESTAMP(3),
    "pinnedAt" TIMESTAMP(3),
    "pinObservedAt" TIMESTAMP(3),
    "mutedUntil" TIMESTAMP(3),
    "muteObservedAt" TIMESTAMP(3),
    "archived" BOOLEAN,
    "archiveObservedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WaChatState_pkey" PRIMARY KEY ("runtimeBindingId", "chatId"),
    CONSTRAINT "WaChatState_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "WaChatOrganization" (
    "runtimeBindingId" TEXT NOT NULL,
    "collection" TEXT NOT NULL,
    "state" JSONB NOT NULL,
    CONSTRAINT "WaChatOrganization_pkey" PRIMARY KEY ("runtimeBindingId", "collection"),
    CONSTRAINT "WaChatOrganization_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;

-- 20261219010000_operator_composer_drafts (empty database)
-- CreateTable
CREATE TABLE "OperatorComposerDraft" (
    "operatorId" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "contentJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OperatorComposerDraft_pkey" PRIMARY KEY ("operatorId","whatsAppAccountId","chatId")
);

-- CreateIndex
CREATE INDEX "OperatorComposerDraft_updatedAt_idx" ON "OperatorComposerDraft"("updatedAt");

-- 20261219120000_archive_album_association (empty database)
ALTER TABLE "WaMessage" ADD COLUMN "albumParentStanzaId" TEXT,
ADD COLUMN "albumItemIndex" INTEGER;

-- 20261219120100_archive_album_items_index (empty database)
CREATE INDEX "WaMessage_album_items_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", "albumParentStanzaId")
WHERE "albumParentStanzaId" IS NOT NULL;

-- 20261219120200_archive_album_parent_index (empty database)
-- Parent envelopes lack a search document. Look up only album rows by their provider stanza.
CREATE INDEX "WaMessage_album_parent_stanza_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", (
  CASE WHEN split_part("waMsgId", '_', 2) = "chatId" AND "waMsgId" ~ '^(true|false)_[^_]+_[^_]+(_.+)?$'
    THEN split_part("waMsgId", '_', 3) ELSE "waMsgId" END
))
WHERE "messageType" = 'album' AND "archiveDisposition" = 'technical_hidden';

-- 20261219121000_message_menu_state (empty database)
ALTER TABLE "WaMessage" ADD COLUMN "archivePinExpiresAt" TIMESTAMP(3);

CREATE TABLE "WaMessageStar" (
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "stanzaId" TEXT NOT NULL,
    "fromMe" BOOLEAN NOT NULL,
    "starred" BOOLEAN NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WaMessageStar_pkey" PRIMARY KEY ("runtimeBindingId", "chatId", "stanzaId", "fromMe"),
    CONSTRAINT "WaMessageStar_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- 20261219121100_message_reply_stanza_index (empty database)
CREATE INDEX "WaMessageReply_targetStanza_idx" ON "WaMessageReply" ((
    CASE WHEN "targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+'
        THEN split_part("targetWaMsgId", '_', 3) ELSE "targetWaMsgId" END
));

-- 20261219122000_avatar_removals_and_operator_retry (empty database)
ALTER TABLE "WaArchiveAvatar" ADD COLUMN "confirmedAbsent" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OutboxMessage" ADD COLUMN "operatorRetrySafe" BOOLEAN NOT NULL DEFAULT false;

-- 20261219122100_outbox_transcript_delivery_index (empty database)
CREATE INDEX "OutboxMessage_transcript_delivery_idx" ON "OutboxMessage"("runtimeBindingId", "chatId", "status", "createdAt");

-- 20261219123000_chats_archive_content (empty database)
ALTER TABLE "WaMessage" ADD COLUMN "archiveContentJson" JSONB;

-- 20261219123100_chats_message_stanza_index (empty database)
CREATE INDEX "WaMessage_binding_chat_stanza_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", (
  CASE WHEN "waMsgId" ~ '^(true|false)_[^_]+_[^_]+'
    THEN split_part("waMsgId", '_', 3) ELSE "waMsgId" END
), "fromMe");

-- 20261219123200_chats_pin_notice_index (empty database)
CREATE INDEX "WaMessage_chat_pin_notice_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", "timestamp" DESC, "id" DESC)
WHERE "messageType" = 'pin_in_chat' AND "archivePinExpiresAt" IS NOT NULL;

-- 20261219123300_chats_starred_index (empty database)
CREATE INDEX "WaMessageStar_binding_observed_idx"
ON "WaMessageStar" ("runtimeBindingId", "observedAt" DESC, "chatId" DESC, "stanzaId" DESC, "fromMe" DESC)
WHERE "starred";

-- 20261219123400_chats_poll_voter_index (empty database)
CREATE INDEX "WaObjectStateEvent_poll_target_actor_idx"
ON "WaObjectStateEvent" ("targetWaMessageId", "actorWid", "occurredAt" DESC)
WHERE "eventKind" = 'POLL_VOTE';

-- 20261219123500_chats_reaction_target_stanza_index (empty database)
CREATE INDEX "WaMessageReaction_binding_target_stanza_idx"
ON "WaMessageReaction" ("runtimeBindingId", (
  CASE WHEN "targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+'
    THEN split_part("targetWaMsgId", '_', 3) ELSE "targetWaMsgId" END
), "reactedAt" DESC, "id" DESC);

-- 20261219152000_chat_search_extension (empty database)
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 20261219152100_chat_search_trigram (empty database)
CREATE INDEX "WaMessageSearchDocument_searchText_trgm_idx"
ON "WaMessageSearchDocument" USING GIN ("searchText" gin_trgm_ops);
