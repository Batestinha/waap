ALTER TABLE "GroupRegistry" ADD COLUMN "participantsSyncedAt" TIMESTAMP(3);
ALTER TABLE "GroupRegistry" ADD COLUMN "participantSyncStatus" TEXT;
ALTER TABLE "GroupRegistry" ADD COLUMN "participantSyncError" TEXT;

CREATE INDEX "GroupRegistry_botProfileId_participantsSyncedAt_idx"
  ON "GroupRegistry"("botProfileId", "participantsSyncedAt");

