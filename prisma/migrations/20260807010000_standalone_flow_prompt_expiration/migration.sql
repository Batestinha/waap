ALTER TABLE "FlowPrompt"
  ADD COLUMN "expirationNoticeText" TEXT,
  ADD COLUMN "expirationNoticeSentAt" TIMESTAMP(3),
  ADD COLUMN "expirationNoticeLastError" TEXT;

CREATE INDEX "FlowPrompt_flowSessionId_status_expiresAt_expirationNoticeSentAt_idx"
  ON "FlowPrompt"("flowSessionId", "status", "expiresAt", "expirationNoticeSentAt");
