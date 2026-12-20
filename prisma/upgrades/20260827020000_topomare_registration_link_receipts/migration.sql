CREATE TABLE "TopomareRegistrationLinkReceipt" (
    "idempotencyKey" VARCHAR(512) NOT NULL,
    "requestSha256" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopomareRegistrationLinkReceipt_pkey" PRIMARY KEY ("idempotencyKey"),
    CONSTRAINT "TopomareRegistrationLinkReceipt_request_sha256_check"
      CHECK ("requestSha256" ~ '^[a-f0-9]{64}$')
);
