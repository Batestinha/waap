ALTER TABLE "WaArchiveAvatar"
  ADD COLUMN "refreshRequestedAt" TIMESTAMP(3),
  ADD COLUMN "refreshAttemptedAt" TIMESTAMP(3);

CREATE INDEX "WaArchiveAvatar_runtimeBindingId_refreshRequestedAt_idx"
  ON "WaArchiveAvatar" ("runtimeBindingId", "refreshRequestedAt");
