ALTER TABLE "GroupCommunityMetadata"
  ADD COLUMN "isHidden" BOOLEAN,
  ADD COLUMN "visibilityObservedAt" TIMESTAMP(3);

ALTER TABLE "WaChatArchiveScopeLink"
  ADD COLUMN "linkedParentChatId" TEXT,
  ADD COLUMN "isHidden" BOOLEAN,
  ADD COLUMN "visibilityObservedAt" TIMESTAMP(3);

UPDATE "WaChatArchiveScopeLink" archive_link
SET "linkedParentChatId" = metadata."linkedParentChatId",
    "isHidden" = metadata."isHidden",
    "visibilityObservedAt" = metadata."visibilityObservedAt"
FROM "GroupRegistry" registry
JOIN "GroupCommunityMetadata" metadata ON metadata."groupId" = registry."id"
WHERE archive_link."runtimeBindingId" = registry."runtimeBindingId"
  AND archive_link."chatId" = registry."chatId";

UPDATE "WaChatArchiveScopeLink" archive_link
SET "linkedParentChatId" = parent."chatId"
FROM "GroupRegistry" registry
JOIN "ScopeGroup" scope_group ON scope_group."groupId" = registry."id"
JOIN "GroupRegistry" parent ON parent."id" = scope_group."inheritedFromCommunityGroupId"
WHERE archive_link."runtimeBindingId" = registry."runtimeBindingId"
  AND archive_link."chatId" = registry."chatId"
  AND archive_link."scopeId" = scope_group."scopeId"
  AND archive_link."linkedParentChatId" IS NULL;

CREATE OR REPLACE FUNCTION wabp_archive_scope_link_open(p_group_id TEXT, p_scope_id TEXT, p_evidence TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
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
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId" AND "scopeId" = p_scope_id AND "validUntil" IS NULL) THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId") THEN starts_at := clock_timestamp(); END IF;

  SELECT metadata."linkedParentChatId", metadata."isHidden", metadata."visibilityObservedAt"
    INTO linked_parent, hidden, visibility_observed_at
  FROM "GroupCommunityMetadata" metadata
  WHERE metadata."groupId" = p_group_id;
  IF linked_parent IS NULL THEN
    SELECT parent."chatId" INTO linked_parent
    FROM "ScopeGroup" scope_group
    JOIN "GroupRegistry" parent ON parent."id" = scope_group."inheritedFromCommunityGroupId"
    WHERE scope_group."groupId" = p_group_id AND scope_group."scopeId" = p_scope_id
    LIMIT 1;
  END IF;

  INSERT INTO "WaChatArchiveScopeLink" (
    "id", "whatsAppAccountId", "runtimeBindingId", "chatId", "scopeId", "displayName",
    "linkedParentChatId", "isHidden", "visibilityObservedAt", "validFrom", "provenance", "evidenceKey"
  ) VALUES (
    md5(random()::TEXT || clock_timestamp()::TEXT), account_id, g."runtimeBindingId", g."chatId", p_scope_id, g."displayName",
    linked_parent, hidden, visibility_observed_at, starts_at, 'scope-lifecycle', p_evidence || ':' || clock_timestamp()::TEXT
  );
END $$;

CREATE FUNCTION wabp_archive_group_visibility_sync() RETURNS TRIGGER LANGUAGE plpgsql AS $$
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

CREATE TRIGGER "WaArchiveGroupVisibilityChanged"
AFTER INSERT OR UPDATE OF "linkedParentChatId", "isHidden", "visibilityObservedAt"
ON "GroupCommunityMetadata"
FOR EACH ROW EXECUTE FUNCTION wabp_archive_group_visibility_sync();
