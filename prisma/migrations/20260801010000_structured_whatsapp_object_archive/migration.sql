-- Preserve a display-oriented body while indexing the richer semantic object text.
ALTER TABLE "WaMessageSearchDocument"
  ADD COLUMN "searchText" TEXT;

UPDATE "WaMessageSearchDocument"
SET "searchText" = "bodyText";

ALTER TABLE "WaMessageSearchDocument"
  ALTER COLUMN "searchText" SET NOT NULL;

-- Poll votes, event responses, and live locations are append-only changes to an
-- earlier WhatsApp object. The source message id makes ingestion idempotent and
-- the target relation makes archive deletion and retention cascade-safe.
CREATE TABLE "WaObjectStateEvent" (
  "id" TEXT NOT NULL,
  "runtimeBindingId" TEXT NOT NULL,
  "sourceWaMsgId" TEXT NOT NULL,
  "targetWaMessageId" TEXT NOT NULL,
  "targetWaMsgId" TEXT NOT NULL,
  "eventKind" TEXT NOT NULL,
  "actorWid" TEXT,
  "payloadJson" JSONB NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "removed" BOOLEAN NOT NULL DEFAULT false,

  CONSTRAINT "WaObjectStateEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WaObjectStateEvent_runtimeBindingId_sourceWaMsgId_key"
  ON "WaObjectStateEvent"("runtimeBindingId", "sourceWaMsgId");

CREATE INDEX "WaObjectStateEvent_runtimeBindingId_targetWaMsgId_eventKind_occurredAt_idx"
  ON "WaObjectStateEvent"("runtimeBindingId", "targetWaMsgId", "eventKind", "occurredAt");

CREATE INDEX "WaObjectStateEvent_runtimeBindingId_actorWid_eventKind_occurredAt_idx"
  ON "WaObjectStateEvent"("runtimeBindingId", "actorWid", "eventKind", "occurredAt");

CREATE INDEX "WaObjectStateEvent_targetWaMessageId_idx"
  ON "WaObjectStateEvent"("targetWaMessageId");

ALTER TABLE "WaObjectStateEvent"
  ADD CONSTRAINT "WaObjectStateEvent_runtimeBindingId_fkey"
  FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaObjectStateEvent"
  ADD CONSTRAINT "WaObjectStateEvent_targetWaMessageId_fkey"
  FOREIGN KEY ("targetWaMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
