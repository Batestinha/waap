ALTER TABLE "FlowSession" ADD COLUMN "continuationMinutes" INTEGER
  CHECK ("continuationMinutes" BETWEEN 1 AND 1440);
CREATE INDEX "FlowSession_owed_private" ON "FlowSession" ("runtimeBindingId","updatedAt")
  WHERE status='ACTIVE' AND "conversationContext"='PRIVATE' AND "continuationMinutes" IS NOT NULL;
CREATE TABLE "FlowContinuation" (
  id TEXT PRIMARY KEY, "flowSessionId" TEXT UNIQUE REFERENCES "FlowSession"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "resumedSessionId" TEXT UNIQUE REFERENCES "FlowSession"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  "deliveryKey" TEXT NOT NULL, "sourceBindingId" TEXT NOT NULL, "targetBindingId" TEXT NOT NULL,
  "inviteBindingId" TEXT NOT NULL, "crewId" TEXT NOT NULL, "identityId" TEXT NOT NULL, "chatId" TEXT NOT NULL,
  "targetChatId" TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OFFERED' CHECK (status IN ('OFFERED','ACCEPTED','DECLINED','CANCELLED')),
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedAt" TIMESTAMP(3)
);
CREATE INDEX "FlowContinuation_inviteBindingId_status_idx" ON "FlowContinuation" ("inviteBindingId",status);
CREATE INDEX "FlowContinuation_targetBindingId_status_idx" ON "FlowContinuation" ("targetBindingId",status);

-- A surviving resumed session keeps its authorization link after the source disappears.
-- When both sessions have been deleted, their invitation no longer has a retention parent.
CREATE FUNCTION wabp_cleanup_orphan_flow_continuation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."flowSessionId" IS NULL AND NEW."resumedSessionId" IS NULL THEN
    DELETE FROM "FlowContinuation" WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "FlowContinuation_cleanup_orphan"
  AFTER UPDATE OF "flowSessionId", "resumedSessionId" ON "FlowContinuation"
  FOR EACH ROW EXECUTE FUNCTION wabp_cleanup_orphan_flow_continuation();
