-- This migration is deliberately idempotent so the Phase-1 Topomare MFA
-- receiver can apply only this schema without advancing the older,
-- Gallery-only callback migration. A later ordinary Prisma deploy can safely
-- revisit this file and record it after that earlier migration is approved.
CREATE TABLE IF NOT EXISTS "TopomareMfaWhatsappReceipt" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "fingerprintKeyNamespace" TEXT NOT NULL,
    "fingerprintKeyId" TEXT NOT NULL,
    "challengeHmac" TEXT NOT NULL,
    "recipientHmac" TEXT NOT NULL,
    "payloadHmac" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "claimToken" TEXT,
    "claimExpiresAt" TIMESTAMP(3),
    "providerReceiptHmac" TEXT,
    "providerAcceptedAt" TIMESTAMP(3),
    "failureCode" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TopomareMfaWhatsappReceipt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check"
      CHECK ("purpose" = 'TOPOMARE_LOGIN_OTP'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_fingerprint_namespace_check"
      CHECK ("fingerprintKeyNamespace" = 'wabp-topomare-mfa-hmac-v1'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_fingerprint_key_id_check"
      CHECK ("fingerprintKeyId" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_challenge_hmac_check"
      CHECK ("challengeHmac" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_recipient_hmac_check"
      CHECK ("recipientHmac" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_payload_hmac_check"
      CHECK ("payloadHmac" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappReceipt_state_check"
      CHECK ("state" IN ('PROCESSING', 'SENT', 'FAILED', 'AMBIGUOUS')),
    CONSTRAINT "TopomareMfaWhatsappReceipt_lifecycle_check"
      CHECK (
        (
          "state" = 'PROCESSING'
          AND "claimToken" IS NOT NULL
          AND "claimExpiresAt" IS NOT NULL
          AND "providerReceiptHmac" IS NULL
          AND "providerAcceptedAt" IS NULL
          AND "failureCode" IS NULL
          AND "sentAt" IS NULL
        )
        OR
        (
          "state" = 'SENT'
          AND "claimToken" IS NULL
          AND "claimExpiresAt" IS NULL
          AND "providerReceiptHmac" IS NOT NULL
          AND "providerReceiptHmac" ~ '^[a-f0-9]{64}$'
          AND "providerAcceptedAt" IS NOT NULL
          AND "failureCode" IS NULL
          AND "sentAt" IS NOT NULL
        )
        OR
        (
          "state" IN ('FAILED', 'AMBIGUOUS')
          AND "claimToken" IS NULL
          AND "claimExpiresAt" IS NULL
          AND "providerReceiptHmac" IS NULL
          AND "providerAcceptedAt" IS NULL
          AND "failureCode" IS NOT NULL
          AND "failureCode" <> ''
          AND "sentAt" IS NULL
        )
      ),
    CONSTRAINT "TopomareMfaWhatsappReceipt_whatsAppAccountId_fkey"
      FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TopomareMfaReceipt_account_purpose_challenge_key"
ON "TopomareMfaWhatsappReceipt"("whatsAppAccountId", "purpose", "challengeHmac");

CREATE INDEX IF NOT EXISTS "TopomareMfaWhatsappReceipt_whatsAppAccountId_fingerprintKeyId_idx"
ON "TopomareMfaWhatsappReceipt"("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX IF NOT EXISTS "TopomareMfaWhatsappReceipt_state_claimExpiresAt_idx"
ON "TopomareMfaWhatsappReceipt"("state", "claimExpiresAt");

CREATE INDEX IF NOT EXISTS "TopomareMfaWhatsappReceipt_sentAt_idx"
ON "TopomareMfaWhatsappReceipt"("sentAt");

CREATE TABLE IF NOT EXISTS "TopomareMfaWhatsappRateWindow" (
    "id" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "dimension" TEXT NOT NULL,
    "fingerprintKeyNamespace" TEXT NOT NULL,
    "fingerprintKeyId" TEXT NOT NULL,
    "dimensionHmac" TEXT NOT NULL,
    "windowStartedAt" TIMESTAMP(3) NOT NULL,
    "windowExpiresAt" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TopomareMfaWhatsappRateWindow_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_dimension_check"
      CHECK ("dimension" IN ('ACCOUNT', 'RECIPIENT')),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_fingerprint_namespace_check"
      CHECK ("fingerprintKeyNamespace" = 'wabp-topomare-mfa-hmac-v1'),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_fingerprint_key_id_check"
      CHECK ("fingerprintKeyId" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_dimension_hmac_check"
      CHECK ("dimensionHmac" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_count_check"
      CHECK ("count" > 0),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_bounds_check"
      CHECK ("windowExpiresAt" > "windowStartedAt"),
    CONSTRAINT "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fkey"
      FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TopomareMfaRate_account_dimension_window_key"
ON "TopomareMfaWhatsappRateWindow"("whatsAppAccountId", "dimension", "dimensionHmac", "windowStartedAt");

CREATE INDEX IF NOT EXISTS "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fingerprintKeyId_idx"
ON "TopomareMfaWhatsappRateWindow"("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX IF NOT EXISTS "TopomareMfaWhatsappRateWindow_windowExpiresAt_idx"
ON "TopomareMfaWhatsappRateWindow"("windowExpiresAt");
