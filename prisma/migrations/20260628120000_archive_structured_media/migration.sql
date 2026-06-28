-- Store structured archive payloads and retained media metadata.

ALTER TABLE "WaMessage" ADD COLUMN "displayText" TEXT NOT NULL DEFAULT '';
ALTER TABLE "WaMessage" ADD COLUMN "payloadJson" JSONB;

CREATE TABLE "WaMessageMedia" (
    "id" TEXT NOT NULL,
    "botProfileId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "filename" TEXT,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "sha256" TEXT,
    "storageKey" TEXT,
    "retentionClass" TEXT NOT NULL DEFAULT 'METADATA_ONLY',
    "expiresAt" TIMESTAMP(3),
    "storedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redactedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessageMedia_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WaMessageMedia_botProfileId_expiresAt_idx" ON "WaMessageMedia"("botProfileId", "expiresAt");
CREATE INDEX "WaMessageMedia_botProfileId_storedAt_idx" ON "WaMessageMedia"("botProfileId", "storedAt");
CREATE INDEX "WaMessageMedia_botProfileId_redactedAt_idx" ON "WaMessageMedia"("botProfileId", "redactedAt");
CREATE INDEX "WaMessageMedia_waMessageId_idx" ON "WaMessageMedia"("waMessageId");
CREATE INDEX "WaMessageMedia_sha256_idx" ON "WaMessageMedia"("sha256");

ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_waMessageId_fkey"
  FOREIGN KEY ("waMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaMessageMedia" ADD CONSTRAINT "WaMessageMedia_botProfileId_fkey"
  FOREIGN KEY ("botProfileId") REFERENCES "BotProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
