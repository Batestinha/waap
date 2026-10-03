CREATE TABLE "WaChatArchiveScopeLink" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "whatsAppAccountId" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "chatId" TEXT NOT NULL,
  "scopeId" TEXT NOT NULL,
  "displayName" TEXT,
  "validFrom" TIMESTAMP(3),
  "validUntil" TIMESTAMP(3),
  "provenance" TEXT NOT NULL,
  "evidenceKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WaChatArchiveScopeLink_interval_check" CHECK ("validFrom" IS NULL OR "validUntil" IS NULL OR "validFrom" <= "validUntil")
);
CREATE UNIQUE INDEX "WaChatArchiveScopeLink_evidenceKey_key" ON "WaChatArchiveScopeLink"("evidenceKey");
CREATE INDEX "WaChatArchiveScopeLink_runtimeBindingId_scopeId_chatId_idx" ON "WaChatArchiveScopeLink"("runtimeBindingId", "scopeId", "chatId");
CREATE INDEX "WaChatArchiveScopeLink_runtimeBindingId_chatId_validUntil_idx" ON "WaChatArchiveScopeLink"("runtimeBindingId", "chatId", "validUntil");
CREATE INDEX "WaChatArchiveScopeLink_whatsAppAccountId_idx" ON "WaChatArchiveScopeLink"("whatsAppAccountId");
CREATE UNIQUE INDEX "WaChatArchiveScopeLink_open_interval_key" ON "WaChatArchiveScopeLink"("runtimeBindingId", "chatId", "scopeId") WHERE "validUntil" IS NULL;

CREATE TABLE "SensitiveMessageSuppression" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "runtimeBindingId" TEXT NOT NULL,
  "providerMessageId" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "SensitiveMessageSuppression_runtimeBindingId_providerMessageId_key" ON "SensitiveMessageSuppression"("runtimeBindingId", "providerMessageId");

-- Browser registration uses the same durable delivery and replay protection as
-- login/recovery codes, with a separate purpose and deterministic send key.
ALTER TABLE "TopomareMfaWhatsappReceipt" DROP CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check";
ALTER TABLE "TopomareMfaWhatsappReceipt" ADD CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check"
  CHECK ("purpose" IN ('TOPOMARE_LOGIN_OTP', 'TOPOMARE_PASSWORD_RECOVERY_OTP', 'TOPOMARE_REGISTRATION_OTP'));

-- Recover every existing association before installing the lifecycle triggers. An existing
-- LEFT/unmanaged association is historical and must not admit future messages.
INSERT INTO "WaChatArchiveScopeLink" ("id", "whatsAppAccountId", "runtimeBindingId", "chatId", "scopeId", "displayName", "validFrom", "validUntil", "provenance", "evidenceKey")
SELECT md5('archive-scope:' || sg."id"), rb."whatsAppAccountId", g."runtimeBindingId", g."chatId", sg."scopeId", g."displayName", NULL,
       CASE WHEN g."enrollmentStatus" = 'ENROLLED' THEN NULL ELSE g."updatedAt" END,
       'existing-scope-link', 'existing:' || sg."id"
FROM "ScopeGroup" sg JOIN "GroupRegistry" g ON g."id" = sg."groupId" JOIN "RuntimeBinding" rb ON rb."id" = g."runtimeBindingId";

CREATE FUNCTION wabp_archive_scope_link_open(p_group_id TEXT, p_scope_id TEXT, p_evidence TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE g "GroupRegistry"%ROWTYPE; account_id TEXT; starts_at TIMESTAMP(3);
BEGIN
  SELECT * INTO g FROM "GroupRegistry" WHERE "id" = p_group_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT "whatsAppAccountId" INTO account_id FROM "RuntimeBinding" WHERE "id" = g."runtimeBindingId";
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId" AND "scopeId" = p_scope_id AND "validUntil" IS NULL) THEN RETURN; END IF;
  -- The first proven association includes older retained history. Later associations
  -- start now so a leave/rejoin or scope transfer cannot expose an unowned interval.
  IF EXISTS (SELECT 1 FROM "WaChatArchiveScopeLink" WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId") THEN starts_at := clock_timestamp(); END IF;
  INSERT INTO "WaChatArchiveScopeLink" ("id", "whatsAppAccountId", "runtimeBindingId", "chatId", "scopeId", "displayName", "validFrom", "provenance", "evidenceKey")
  VALUES (md5(random()::TEXT || clock_timestamp()::TEXT), account_id, g."runtimeBindingId", g."chatId", p_scope_id, g."displayName", starts_at, 'scope-lifecycle', p_evidence || ':' || clock_timestamp()::TEXT);
END $$;

CREATE FUNCTION wabp_archive_scope_group_lifecycle() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE g "GroupRegistry"%ROWTYPE;
BEGIN
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    SELECT * INTO g FROM "GroupRegistry" WHERE "id" = OLD."groupId";
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp(), "displayName" = g."displayName"
      WHERE "runtimeBindingId" = g."runtimeBindingId" AND "chatId" = g."chatId" AND "scopeId" = OLD."scopeId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM wabp_archive_scope_link_open(NEW."groupId", NEW."scopeId", 'scope-group:' || NEW."id");
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER "WaArchiveScopeGroupInserted" AFTER INSERT ON "ScopeGroup" FOR EACH ROW EXECUTE FUNCTION wabp_archive_scope_group_lifecycle();
CREATE TRIGGER "WaArchiveScopeGroupDeleted" BEFORE DELETE ON "ScopeGroup" FOR EACH ROW EXECUTE FUNCTION wabp_archive_scope_group_lifecycle();
CREATE TRIGGER "WaArchiveScopeGroupMoved" AFTER UPDATE OF "scopeId", "groupId" ON "ScopeGroup" FOR EACH ROW WHEN (OLD."scopeId" IS DISTINCT FROM NEW."scopeId" OR OLD."groupId" IS DISTINCT FROM NEW."groupId") EXECUTE FUNCTION wabp_archive_scope_group_lifecycle();

CREATE FUNCTION wabp_archive_group_lifecycle() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE sg RECORD;
BEGIN
  IF TG_OP = 'DELETE' OR (OLD."enrollmentStatus" = 'ENROLLED' AND NEW."enrollmentStatus" <> 'ENROLLED') THEN
    UPDATE "WaChatArchiveScopeLink" SET "validUntil" = clock_timestamp(), "displayName" = OLD."displayName"
      WHERE "runtimeBindingId" = OLD."runtimeBindingId" AND "chatId" = OLD."chatId" AND "validUntil" IS NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."enrollmentStatus" <> 'ENROLLED' AND NEW."enrollmentStatus" = 'ENROLLED' THEN
    FOR sg IN SELECT "scopeId", "id" FROM "ScopeGroup" WHERE "groupId" = NEW."id" LOOP
      PERFORM wabp_archive_scope_link_open(NEW."id", sg."scopeId", 'reenroll:' || sg."id");
    END LOOP;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "WaArchiveGroupDeleted" BEFORE DELETE ON "GroupRegistry" FOR EACH ROW EXECUTE FUNCTION wabp_archive_group_lifecycle();
CREATE TRIGGER "WaArchiveGroupEnrollmentChanged" AFTER UPDATE OF "enrollmentStatus" ON "GroupRegistry" FOR EACH ROW EXECUTE FUNCTION wabp_archive_group_lifecycle();
