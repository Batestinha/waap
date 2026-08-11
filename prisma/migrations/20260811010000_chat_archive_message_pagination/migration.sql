-- Preserve the first time a visible archive document was stored. Unlike
-- storedAt, this timestamp is intentionally never refreshed by enrichment.
ALTER TABLE "WaMessageSearchDocument"
ADD COLUMN "firstArchivedAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;

UPDATE "WaMessageSearchDocument"
SET "firstArchivedAt" = "storedAt";

ALTER TABLE "WaMessageSearchDocument"
ALTER COLUMN "firstArchivedAt" SET NOT NULL;

-- Support deterministic keyset scans within a chat and snapshot exclusion of
-- documents first archived after a pagination session began.
CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_timestamp_i_idx"
ON "WaMessageSearchDocument"("runtimeBindingId", "chatId", "timestamp", "id");

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_firstArchivedAt_idx"
ON "WaMessageSearchDocument"("runtimeBindingId", "firstArchivedAt");
