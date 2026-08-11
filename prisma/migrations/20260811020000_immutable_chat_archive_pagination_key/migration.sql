-- Keep a message's chronological page position stable when replay enrichment
-- corrects its displayed timestamp or replaces its body.
ALTER TABLE "WaMessageSearchDocument"
ADD COLUMN "paginationTimestamp" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP;

UPDATE "WaMessageSearchDocument"
SET "paginationTimestamp" = "timestamp";

ALTER TABLE "WaMessageSearchDocument"
ALTER COLUMN "paginationTimestamp" SET NOT NULL;

DROP INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_timestamp_i_idx";

CREATE INDEX "WaMessageSearchDocument_runtimeBindingId_chatId_paginationT_idx"
ON "WaMessageSearchDocument"("runtimeBindingId", "chatId", "paginationTimestamp", "id");
