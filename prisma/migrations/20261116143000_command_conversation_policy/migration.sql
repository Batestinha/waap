CREATE TABLE "CommandConversation" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "actorIdentityId" TEXT NOT NULL,
    "originChatId" TEXT NOT NULL,
    "originContext" "ChatContext" NOT NULL,
    "originMessageId" TEXT,
    "targetGroupWid" TEXT,
    "requesterChatId" TEXT NOT NULL,
    "requesterMentionWid" TEXT,
    "policyJson" JSONB NOT NULL,
    "groupPromptKeysJson" JSONB NOT NULL DEFAULT '[]',
    "privateStarted" BOOLEAN NOT NULL DEFAULT false,
    "noticeDeliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CommandConversation_pkey" PRIMARY KEY ("id")
);
CREATE INDEX CONCURRENTLY "CommandConversation_runtimeBindingId_actorIdentityId_idx" ON "CommandConversation"("runtimeBindingId", "actorIdentityId");
CREATE INDEX CONCURRENTLY "CommandConversation_createdAt_idx" ON "CommandConversation"("createdAt");
ALTER TABLE "FlowSession" ADD COLUMN "commandConversationId" TEXT;
ALTER TABLE "FlowPrompt" ADD COLUMN "commandConversationId" TEXT;
