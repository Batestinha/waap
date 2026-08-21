CREATE TABLE "TopomareMfaWhatsappReceipt" (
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
      )
);

CREATE UNIQUE INDEX "TopomareMfaReceipt_account_purpose_challenge_key"
ON "TopomareMfaWhatsappReceipt"("whatsAppAccountId", "purpose", "challengeHmac");

CREATE INDEX "TopomareMfaWhatsappReceipt_whatsAppAccountId_fingerprintKeyId_idx"
ON "TopomareMfaWhatsappReceipt"("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX "TopomareMfaWhatsappReceipt_state_claimExpiresAt_idx"
ON "TopomareMfaWhatsappReceipt"("state", "claimExpiresAt");

CREATE INDEX "TopomareMfaWhatsappReceipt_sentAt_idx"
ON "TopomareMfaWhatsappReceipt"("sentAt");

CREATE TABLE "TopomareMfaWhatsappRateWindow" (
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
      CHECK ("windowExpiresAt" > "windowStartedAt")
);

CREATE UNIQUE INDEX "TopomareMfaRate_account_dimension_window_key"
ON "TopomareMfaWhatsappRateWindow"("whatsAppAccountId", "dimension", "dimensionHmac", "windowStartedAt");

CREATE INDEX "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fingerprintKeyId_idx"
ON "TopomareMfaWhatsappRateWindow"("whatsAppAccountId", "fingerprintKeyId");

CREATE INDEX "TopomareMfaWhatsappRateWindow_windowExpiresAt_idx"
ON "TopomareMfaWhatsappRateWindow"("windowExpiresAt");

ALTER TABLE "TopomareMfaWhatsappReceipt"
ADD CONSTRAINT "TopomareMfaWhatsappReceipt_whatsAppAccountId_fkey"
FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TopomareMfaWhatsappRateWindow"
ADD CONSTRAINT "TopomareMfaWhatsappRateWindow_whatsAppAccountId_fkey"
FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
