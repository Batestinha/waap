BEGIN;
-- Policy is sampled at write time. Retained input and hourly totals keep their original traffic class.
CREATE FUNCTION wabp_stats_record_fact(k text, value jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO "StatisticPolicy"(kind, since, document)
  VALUES (k, clock_timestamp() AT TIME ZONE 'UTC', COALESCE(value, 'null'::jsonb))
  ON CONFLICT(kind, since) DO UPDATE SET document = EXCLUDED.document
$$;

CREATE FUNCTION wabp_stats_fact_at(k text, at_time timestamp) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT NULLIF(document, 'null'::jsonb) FROM "StatisticPolicy"
  WHERE kind = k AND since <= at_time ORDER BY since DESC LIMIT 1
$$;

-- Baseline only what can be observed at cutover. A later move or unmark appends a tombstone.
INSERT INTO "StatisticPolicy" SELECT key, CURRENT_TIMESTAMP AT TIME ZONE 'UTC', "valueJson"->'fixture'
  FROM "BotSetting" WHERE key LIKE 'chat.fixture/%' AND jsonb_typeof("valueJson"->'fixture') = 'boolean';
INSERT INTO "StatisticPolicy" SELECT 'chat.unit/' || "chatId", CURRENT_TIMESTAMP AT TIME ZONE 'UTC', to_jsonb("unitId") FROM "UnitChat";
INSERT INTO "StatisticPolicy" SELECT 'unit.root/' || id, CURRENT_TIMESTAMP AT TIME ZONE 'UTC', to_jsonb("rootChatId")
  FROM "Unit" WHERE kind = 'COMMUNITY' AND "rootChatId" IS NOT NULL;
INSERT INTO "StatisticPolicy" SELECT 'chat.parent/' || g."runtimeBindingId" || '/' || g."chatId", CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
  to_jsonb(m."linkedParentChatId") FROM "GroupCommunityMetadata" m JOIN "GroupRegistry" g ON g.id = m."groupId" WHERE m."linkedParentChatId" IS NOT NULL;

CREATE FUNCTION wabp_stats_mark_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER stats_fixture_mark AFTER INSERT OR UPDATE OF key,"valueJson" OR DELETE ON "BotSetting"
  FOR EACH ROW EXECUTE FUNCTION wabp_stats_mark_change();

CREATE FUNCTION wabp_stats_unit_chat_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND (TG_OP = 'DELETE' OR OLD."chatId" <> NEW."chatId") THEN
    PERFORM wabp_stats_record_fact('chat.unit/' || OLD."chatId", NULL);
  END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR (OLD."chatId", OLD."unitId") IS DISTINCT FROM (NEW."chatId", NEW."unitId")) THEN
    PERFORM wabp_stats_record_fact('chat.unit/' || NEW."chatId", to_jsonb(NEW."unitId"));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_unit_chat AFTER INSERT OR UPDATE OF "chatId","unitId" OR DELETE ON "UnitChat"
  FOR EACH ROW EXECUTE FUNCTION wabp_stats_unit_chat_change();

CREATE FUNCTION wabp_stats_unit_root_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."rootChatId" IS NOT NULL THEN PERFORM wabp_stats_record_fact('unit.root/' || OLD.id, NULL); END IF;
  ELSIF TG_OP = 'INSERT' OR (OLD.kind, OLD."rootChatId") IS DISTINCT FROM (NEW.kind, NEW."rootChatId") THEN
    PERFORM wabp_stats_record_fact('unit.root/' || NEW.id, CASE WHEN NEW.kind = 'COMMUNITY' THEN to_jsonb(NEW."rootChatId") END);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_unit_root AFTER INSERT OR UPDATE OF kind,"rootChatId" OR DELETE ON "Unit"
  FOR EACH ROW EXECUTE FUNCTION wabp_stats_unit_root_change();

CREATE FUNCTION wabp_stats_native_parent_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER stats_native_parent AFTER INSERT OR UPDATE OF "linkedParentChatId" OR DELETE ON "GroupCommunityMetadata"
  FOR EACH ROW EXECUTE FUNCTION wabp_stats_native_parent_change();
CREATE TRIGGER stats_forget_native_parent BEFORE DELETE ON "GroupRegistry" FOR EACH ROW EXECUTE FUNCTION wabp_stats_native_parent_change();

CREATE OR REPLACE FUNCTION wabp_stats_traffic(b text, chat text, sender text, event_at timestamp) RETURNS text
LANGUAGE sql STABLE AS $$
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
COMMIT;
