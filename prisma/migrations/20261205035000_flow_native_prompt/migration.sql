ALTER TABLE "FlowPrompt"
  ADD COLUMN "nativeBindingId" TEXT,
  ADD COLUMN "nativeRecipientIdentityId" TEXT,
  ADD COLUMN "nativeStanzaId" TEXT,
  ADD COLUMN "nativeReplyJson" JSONB,
  ADD COLUMN "nativeReplyPending" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "FlowPrompt_native_parent_key" ON "FlowPrompt" ("nativeBindingId", "nativeRecipientIdentityId", "nativeStanzaId");
CREATE INDEX "FlowPrompt_native_pending_idx" ON "FlowPrompt" ("nativeBindingId", "nativeReplyPending", "status");
