CREATE TABLE "TopomareProviderSignInNoticeReceipt" (
    "idempotencyKey" VARCHAR(36) NOT NULL,
    "requestSha256" CHAR(64) NOT NULL,
    "recipientSha256" CHAR(64) NOT NULL,
    "state" TEXT NOT NULL,
    "claimToken" TEXT,
    "claimExpiresAt" TIMESTAMP(3),
    "providerMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "TopomareProviderSignInNoticeReceipt_pkey" PRIMARY KEY ("idempotencyKey"),
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_request_sha256_check"
      CHECK ("requestSha256" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_recipient_sha256_check"
      CHECK ("recipientSha256" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "TopomareProviderSignInNoticeReceipt_state_check"
      CHECK (
        ("state" = 'PROCESSING' AND "claimToken" IS NOT NULL AND "claimExpiresAt" IS NOT NULL)
        OR ("state" = 'SENT' AND "claimToken" IS NULL AND "providerMessageId" IS NOT NULL AND "sentAt" IS NOT NULL)
      )
);

CREATE INDEX "TopomareProviderSignInNoticeReceipt_recipientSha256_created_idx"
  ON "TopomareProviderSignInNoticeReceipt"("recipientSha256", "createdAt");

CREATE INDEX "TopomareProviderSignInNoticeReceipt_createdAt_idx"
  ON "TopomareProviderSignInNoticeReceipt"("createdAt");
