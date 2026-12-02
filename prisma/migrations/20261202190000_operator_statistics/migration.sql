-- The inbox decouples writes on message and delivery transactions from hourly aggregation.
CREATE TABLE "StatisticPolicy" (
  kind text NOT NULL, since timestamp(3) NOT NULL, document jsonb NOT NULL,
  PRIMARY KEY (kind, since)
);
CREATE TABLE "StatisticInput" (
  id bigserial PRIMARY KEY, at timestamp(3) NOT NULL, binding text NOT NULL,
  crew text NOT NULL, traffic text NOT NULL, metric text NOT NULL,
  source text NOT NULL, room text NOT NULL, detail text NOT NULL, millis bigint NOT NULL
);
CREATE TABLE "StatisticSeen" (
  scope text NOT NULL, traffic text NOT NULL, metric text NOT NULL, source text NOT NULL,
  at timestamp(3) NOT NULL, PRIMARY KEY (scope, traffic, metric, source)
);
CREATE INDEX "StatisticSeen_at_idx" ON "StatisticSeen"(at);
CREATE TABLE "StatisticHour" (
  scope text NOT NULL, traffic text NOT NULL, hour timestamp(3) NOT NULL, metric text NOT NULL,
  room text NOT NULL, detail text NOT NULL, count bigint NOT NULL, millis bigint NOT NULL,
  PRIMARY KEY (scope, traffic, hour, metric, room, detail)
);
CREATE INDEX "StatisticHour_hour_idx" ON "StatisticHour"(hour);
CREATE TABLE "StatisticImport" (
  binding text NOT NULL, kind text NOT NULL, cutoff timestamp(3) NOT NULL,
  cursor_at timestamp(3) NOT NULL, cursor_id text NOT NULL DEFAULT '', done boolean NOT NULL DEFAULT false,
  PRIMARY KEY (binding,kind)
);
CREATE TABLE "StatisticCoverage" (id integer PRIMARY KEY, started timestamp(3) NOT NULL);
INSERT INTO "StatisticCoverage" VALUES (1, clock_timestamp() AT TIME ZONE 'UTC');

-- A monitor uses a name to navigate the Web viewer. Accounting uses a confirmed,
-- stable group address. An ambiguous legacy name stays unresolved.
CREATE FUNCTION wabp_stats_resolve_targets(targets jsonb, previous jsonb) RETURNS jsonb
LANGUAGE sql STABLE AS $$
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
CREATE FUNCTION wabp_stats_stabilize_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."valueJson" := wabp_stats_resolve_targets(NEW."valueJson",
    CASE WHEN TG_OP='UPDATE' THEN OLD."valueJson" ELSE '[]'::jsonb END);
  RETURN NEW;
END $$;
CREATE TRIGGER stats_target_ids BEFORE INSERT OR UPDATE OF "valueJson" ON "BotSetting"
FOR EACH ROW WHEN (NEW.key='whatsappWeb.compatibility.targets.v1') EXECUTE FUNCTION wabp_stats_stabilize_target();

-- Seed stable IDs for installed targets without changing their last-known effective date.
UPDATE "BotSetting" SET "valueJson"=wabp_stats_resolve_targets("valueJson","valueJson")
WHERE key='whatsappWeb.compatibility.targets.v1'
AND "valueJson" IS DISTINCT FROM wabp_stats_resolve_targets("valueJson","valueJson");

-- Match device-qualified private addresses in either transport's namespace.
CREATE FUNCTION wabp_stats_address(wid text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(regexp_replace(wid, ':[0-9]+@','@'), '@s\.whatsapp\.net$', '@c.us')
$$;

CREATE FUNCTION wabp_stats_save_policy(k text, setting_value jsonb, effective timestamp) RETURNS void LANGUAGE plpgsql AS $$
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
SELECT wabp_stats_save_policy(keys.k,COALESCE(s."valueJson",keys.empty),COALESCE(s."updatedAt",c.started))
FROM (VALUES ('runtime.crews.v1','{}'::jsonb),('whatsappWeb.compatibility.targets.v1','[]'::jsonb)) keys(k,empty)
CROSS JOIN "StatisticCoverage" c LEFT JOIN "BotSetting" s ON s.key=keys.k;
CREATE FUNCTION wabp_stats_policy_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW."valueJson" IS NOT DISTINCT FROM OLD."valueJson" THEN RETURN NULL; END IF;
  IF TG_OP='DELETE' THEN
    PERFORM wabp_stats_save_policy(OLD.key,CASE WHEN OLD.key='runtime.crews.v1' THEN '{}'::jsonb ELSE '[]'::jsonb END,clock_timestamp() AT TIME ZONE 'UTC');
  ELSE
    PERFORM wabp_stats_save_policy(NEW.key,NEW."valueJson",clock_timestamp() AT TIME ZONE 'UTC');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_policy_write AFTER INSERT OR UPDATE ON "BotSetting" FOR EACH ROW
WHEN (NEW.key IN ('runtime.crews.v1','whatsappWeb.compatibility.targets.v1')) EXECUTE FUNCTION wabp_stats_policy_change();
CREATE TRIGGER stats_policy_delete AFTER DELETE ON "BotSetting" FOR EACH ROW
WHEN (OLD.key IN ('runtime.crews.v1','whatsappWeb.compatibility.targets.v1')) EXECUTE FUNCTION wabp_stats_policy_change();

-- A relink must not change the classification of an earlier observation. The most
-- recent pre-migration update is the earliest defensible start for existing links.
INSERT INTO "StatisticPolicy" SELECT 'binding/'||id,"updatedAt",to_jsonb("whatsAppSessionId") FROM "RuntimeBinding";
CREATE FUNCTION wabp_stats_binding_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW."whatsAppSessionId"=OLD."whatsAppSessionId" THEN RETURN NULL; END IF;
  INSERT INTO "StatisticPolicy" VALUES ('binding/'||NEW.id,clock_timestamp() AT TIME ZONE 'UTC',to_jsonb(NEW."whatsAppSessionId"))
    ON CONFLICT(kind,since) DO UPDATE SET document=EXCLUDED.document;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_binding AFTER INSERT OR UPDATE OF "whatsAppSessionId" ON "RuntimeBinding"
FOR EACH ROW EXECUTE FUNCTION wabp_stats_binding_change();

CREATE FUNCTION wabp_stats_traffic(b text, chat text, sender text, event_at timestamp) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('wabp.statistics_origin',true)='fixture' THEN 'fixture'
    WHEN p.document IS NULL THEN 'unclassified'
    WHEN p.document->'sessions' ? (rb.document #>> '{}') OR p.document->'groups' ? chat
      OR p.document->'senders' ? wabp_stats_address(sender) OR p.document->'senders' ? wabp_stats_address(chat) THEN 'fixture'
    -- Transport LIDs can differ from the account's phone WID. Use the indexed
    -- identity mapping only when it was already known at the time of the event.
    WHEN EXISTS (SELECT 1 FROM "WaIdentityAlias" alias JOIN "WaIdentity" identity ON identity.id=alias."identityId"
      WHERE alias.wid IN (wabp_stats_address(sender),wabp_stats_address(chat),sender,chat)
        AND alias."firstSeenAt"<=event_at AND (p.document->'identities' ? identity.id
          OR p.document->'senders' ? wabp_stats_address(identity.wid))) THEN 'fixture'
    WHEN rb.document IS NULL OR p.document->'ambiguousGroups' ? chat THEN 'unclassified'
    WHEN chat LIKE '%@g.us' AND jsonb_array_length(p.document->'unresolved')>0 AND NOT EXISTS
      (SELECT 1 FROM "GroupRegistry" g WHERE g."runtimeBindingId"=b AND g."chatId"=chat
       AND g."displayName" IS NOT NULL AND NOT p.document->'unresolved' ? g."displayName") THEN 'unclassified'
    ELSE 'production' END
  FROM (VALUES(1)) dummy(n) LEFT JOIN LATERAL (SELECT document FROM "StatisticPolicy" WHERE kind='binding/'||b
    AND since<=event_at ORDER BY since DESC LIMIT 1) rb ON true
  LEFT JOIN LATERAL (SELECT document FROM "StatisticPolicy" WHERE kind='whatsappWeb.compatibility.targets.v1'
    AND since<=event_at ORDER BY since DESC LIMIT 1) p ON true
$$;
CREATE FUNCTION wabp_stats_emit(b text, chat text, sender text, event_at timestamp, m text, identity text,
  label text DEFAULT '', duration bigint DEFAULT 0, origin text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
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
CREATE FUNCTION wabp_stats_message(b text,chat text,sender text,event_at timestamp,wa_id text) RETURNS void
LANGUAGE sql AS $$
  SELECT wabp_stats_emit(b,chat,sender,event_at,'messages',
    CASE WHEN wa_id ~ '^(true|false)_[^_]+_[^_]+' THEN split_part(wa_id,'_',3) ELSE wa_id END)
$$;
CREATE FUNCTION wabp_stats_message_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD."archiveDisposition" IS DISTINCT FROM 'user_content' THEN
    PERFORM wabp_stats_message(NEW."runtimeBindingId",NEW."chatId",NEW."authorWid",NEW.timestamp,NEW."waMsgId");
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_message AFTER INSERT OR UPDATE OF "archiveDisposition" ON "WaMessage"
FOR EACH ROW WHEN (NEW."archiveDisposition"='user_content') EXECUTE FUNCTION wabp_stats_message_change();

-- Preserve the cause of queued work when it crosses bindings or is delivered later.
CREATE FUNCTION wabp_stats_outbox_origin() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER stats_outbox_origin BEFORE INSERT ON "OutboxMessage" FOR EACH ROW EXECUTE FUNCTION wabp_stats_outbox_origin();

CREATE FUNCTION wabp_stats_outbox_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER stats_outbox AFTER UPDATE OF status,"nextAttemptAt" ON "OutboxMessage" FOR EACH ROW EXECUTE FUNCTION wabp_stats_outbox_change();
CREATE FUNCTION wabp_stats_disconnect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM wabp_stats_emit(b.id,'',NULL,COALESCE(NEW."disconnectedAt",NEW."updatedAt"),'disconnects',
    NEW.id || '/' || NEW."updatedAt"::text) FROM "RuntimeBinding" b WHERE b."whatsAppSessionId"=NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER stats_disconnect AFTER UPDATE OF state ON "WhatsAppSession" FOR EACH ROW WHEN
  (NEW.state='DISCONNECTED' AND OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION wabp_stats_disconnect();

INSERT INTO "StatisticImport"(binding,kind,cutoff,cursor_at)
SELECT b.id,k.kind,c.started,c.started-interval '30 days' FROM "RuntimeBinding" b CROSS JOIN
 (VALUES('messages'),('sent')) k(kind) CROSS JOIN "StatisticCoverage" c;

CREATE FUNCTION wabp_stats_import_page(batch integer) RETURNS integer LANGUAGE plpgsql AS $$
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

CREATE FUNCTION wabp_stats_rollup(batch integer) RETURNS integer LANGUAGE sql AS $$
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
