CREATE TABLE "WaArchiveAvatar" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "mimeType" TEXT,
    "sha256" TEXT,
    "storageKey" TEXT,
    "refreshedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaArchiveAvatar_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WaArchiveAvatar_runtimeBindingId_wid_key"
    ON "WaArchiveAvatar"("runtimeBindingId", "wid");

CREATE INDEX "WaArchiveAvatar_runtimeBindingId_refreshedAt_idx"
    ON "WaArchiveAvatar"("runtimeBindingId", "refreshedAt");

ALTER TABLE "WaArchiveAvatar"
    ADD CONSTRAINT "WaArchiveAvatar_runtimeBindingId_fkey"
    FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- Old Web/history observations represented rich content as literal transport
-- placeholders. Keep the message ledger rows so current replay can enrich them,
-- but remove their lossy search projections instead of exporting fake content.
DELETE FROM "WaMessageSearchDocument" AS document
USING "WaMessage" AS message
WHERE document."waMessageId" = message."id"
  AND lower(trim(document."bodyText")) IN (
      '[media]',
      '[protocol]',
      '[sticker]',
      '[text]',
      '[unknown]'
  )
  AND message."hasMedia" = false;

UPDATE "WaMessageSearchDocument" AS document
SET "bodyText" = '',
    "bodyLength" = 0
FROM "WaMessage" AS message
WHERE document."waMessageId" = message."id"
  AND lower(trim(document."bodyText")) IN (
      '[media]',
      '[protocol]',
      '[sticker]',
      '[text]',
      '[unknown]'
  )
  AND message."hasMedia" = true;
