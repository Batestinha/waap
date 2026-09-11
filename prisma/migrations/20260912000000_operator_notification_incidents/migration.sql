ALTER TABLE "OperatorConsoleNotification"
  ADD COLUMN "category" TEXT NOT NULL DEFAULT 'routine-activity',
  ADD COLUMN "occurrenceCount" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "lastOccurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "archivedAt" TIMESTAMP(3);
UPDATE "OperatorConsoleNotification" SET "archivedAt" = CURRENT_TIMESTAMP,
  "readAt" = COALESCE("readAt", CURRENT_TIMESTAMP), "lastOccurredAt" = "occurredAt";
CREATE INDEX "OperatorConsoleNotification_category_occurredAt_id_idx" ON "OperatorConsoleNotification"("category", "occurredAt", "id");
