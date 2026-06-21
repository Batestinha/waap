-- Clean development-only replacement: DecisionPoll is folded into FlowEngine-owned prompts.
DROP TABLE IF EXISTS "DecisionPollVote";
DROP TABLE IF EXISTS "DecisionPollMessage";
DROP TABLE IF EXISTS "DecisionPoll";
DROP TYPE IF EXISTS "DecisionPollStatus";

CREATE TYPE "FlowPromptStatus" AS ENUM ('OPEN', 'LOCKED', 'CANCELLED', 'EXPIRED');

CREATE TABLE "FlowPrompt" (
    "id" TEXT NOT NULL,
    "flowSessionId" TEXT,
    "stepId" TEXT,
    "purpose" TEXT NOT NULL,
    "subjectType" TEXT,
    "subjectId" TEXT,
    "question" TEXT NOT NULL,
    "optionsJson" JSONB NOT NULL,
    "eligibleVoterWidsJson" JSONB,
    "selectionRule" "PollSelectionRule" NOT NULL DEFAULT 'SINGLE',
    "minSelections" INTEGER NOT NULL DEFAULT 1,
    "maxSelections" INTEGER,
    "status" "FlowPromptStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3),
    "lockedOptionIdsJson" JSONB,
    "lockedOptionLabelsJson" JSONB,
    "lockedByWid" TEXT,
    "lockedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPrompt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FlowPromptMessage" (
    "id" TEXT NOT NULL,
    "flowPromptId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "pollWaMsgId" TEXT NOT NULL,
    "messageKind" TEXT NOT NULL DEFAULT 'poll',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPromptMessage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FlowPromptVote" (
    "id" TEXT NOT NULL,
    "flowPromptId" TEXT NOT NULL,
    "flowPromptMessageId" TEXT,
    "voterWid" TEXT NOT NULL,
    "selectedOptionIdsJson" JSONB NOT NULL,
    "selectedOptionNamesJson" JSONB NOT NULL,
    "selectedOptionNumbersJson" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'event',
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowPromptVote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FlowPrompt_flowSessionId_stepId_status_idx" ON "FlowPrompt"("flowSessionId", "stepId", "status");
CREATE INDEX "FlowPrompt_purpose_subjectId_status_idx" ON "FlowPrompt"("purpose", "subjectId", "status");
CREATE INDEX "FlowPrompt_status_expiresAt_idx" ON "FlowPrompt"("status", "expiresAt");

CREATE UNIQUE INDEX "FlowPromptMessage_pollWaMsgId_key" ON "FlowPromptMessage"("pollWaMsgId");
CREATE INDEX "FlowPromptMessage_flowPromptId_idx" ON "FlowPromptMessage"("flowPromptId");
CREATE INDEX "FlowPromptMessage_chatId_idx" ON "FlowPromptMessage"("chatId");
CREATE INDEX "FlowPromptMessage_messageKind_idx" ON "FlowPromptMessage"("messageKind");

CREATE UNIQUE INDEX "FlowPromptVote_flowPromptMessageId_voterWid_key" ON "FlowPromptVote"("flowPromptMessageId", "voterWid");
CREATE INDEX "FlowPromptVote_flowPromptId_voterWid_idx" ON "FlowPromptVote"("flowPromptId", "voterWid");
CREATE INDEX "FlowPromptVote_flowPromptMessageId_idx" ON "FlowPromptVote"("flowPromptMessageId");
CREATE INDEX "FlowPromptVote_voterWid_idx" ON "FlowPromptVote"("voterWid");

ALTER TABLE "FlowPrompt" ADD CONSTRAINT "FlowPrompt_flowSessionId_fkey" FOREIGN KEY ("flowSessionId") REFERENCES "FlowSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FlowPromptMessage" ADD CONSTRAINT "FlowPromptMessage_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES "FlowPrompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FlowPromptVote" ADD CONSTRAINT "FlowPromptVote_flowPromptId_fkey" FOREIGN KEY ("flowPromptId") REFERENCES "FlowPrompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FlowPromptVote" ADD CONSTRAINT "FlowPromptVote_flowPromptMessageId_fkey" FOREIGN KEY ("flowPromptMessageId") REFERENCES "FlowPromptMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
