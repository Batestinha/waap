ALTER TABLE "OperationalWork"
  ADD COLUMN "observedBindingId" TEXT,
  ADD COLUMN "observedRevision" INTEGER,
  ADD COLUMN "observedScopeId" TEXT,
  ADD COLUMN "recoveryJson" JSONB,
  ADD COLUMN "expiresAt" TIMESTAMP(3),
  ADD COLUMN "localReplayOnly" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OperationalWork" DROP CONSTRAINT "OperationalWork_state_check",
  ADD CONSTRAINT "OperationalWork_state_check"
  CHECK (state IN ('WAITING','LEASED','EXECUTING','DONE','UNCERTAIN','EXPIRED'));
CREATE INDEX "OperationalWork_assignmentId_state_expiresAt_idx"
  ON "OperationalWork" ("assignmentId", state, "expiresAt");
CREATE INDEX "OperationalWork_state_expiresAt_idx" ON "OperationalWork" (state, "expiresAt");
