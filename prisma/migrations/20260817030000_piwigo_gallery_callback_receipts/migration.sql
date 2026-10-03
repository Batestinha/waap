CREATE TABLE "PiwigoGalleryCallbackReceipt" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "payloadSha256" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "claimToken" TEXT,
    "claimExpiresAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PiwigoGalleryCallbackReceipt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_event_id_check"
      CHECK ("eventId" ~ '^piwigo-image:[a-f0-9]{64}$'),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_payload_sha256_check"
      CHECK ("payloadSha256" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_state_check"
      CHECK ("state" IN ('PROCESSING', 'PROCESSED')),
    CONSTRAINT "PiwigoGalleryCallbackReceipt_lifecycle_check"
      CHECK (
        ("state" = 'PROCESSING' AND "claimToken" IS NOT NULL AND "claimExpiresAt" IS NOT NULL AND "processedAt" IS NULL)
        OR
        ("state" = 'PROCESSED' AND "claimToken" IS NULL AND "claimExpiresAt" IS NULL AND "processedAt" IS NOT NULL)
      )
);

CREATE UNIQUE INDEX "PiwigoGalleryCallbackReceipt_whatsAppAccountId_eventId_key"
ON "PiwigoGalleryCallbackReceipt"("whatsAppAccountId", "eventId");

CREATE INDEX "PiwigoGalleryCallbackReceipt_state_claimExpiresAt_idx"
ON "PiwigoGalleryCallbackReceipt"("state", "claimExpiresAt");

CREATE INDEX "PiwigoGalleryCallbackReceipt_processedAt_idx"
ON "PiwigoGalleryCallbackReceipt"("processedAt");

ALTER TABLE "PiwigoGalleryCallbackReceipt"
ADD CONSTRAINT "PiwigoGalleryCallbackReceipt_whatsAppAccountId_fkey"
FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
