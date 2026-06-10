-- CreateEnum
CREATE TYPE "DecisionPollStatus" AS ENUM ('OPEN', 'LOCKED', 'CANCELLED', 'EXPIRED');

-- Drop old owner-specific decision poll storage; DecisionPoll is now the shared prompt primitive.
DROP TABLE IF EXISTS "OwnerOtpDecisionPoll";

-- AlterTable
ALTER TABLE "OwnerOtpSession" DROP COLUMN IF EXISTS "decisionPollWaMsgId";

-- CreateTable
CREATE TABLE "DecisionPoll" (
    "id" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "subjectType" TEXT,
    "subjectId" TEXT,
    "question" TEXT NOT NULL,
    "optionsJson" JSONB NOT NULL,
    "eligibleVoterWidsJson" JSONB,
    "selectionRule" "PollSelectionRule" NOT NULL DEFAULT 'SINGLE',
    "minSelections" INTEGER NOT NULL DEFAULT 1,
    "maxSelections" INTEGER,
    "status" "DecisionPollStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3),
    "lockedOptionIdsJson" JSONB,
    "lockedOptionLabelsJson" JSONB,
    "lockedByWid" TEXT,
    "lockedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DecisionPoll_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DecisionPollMessage" (
    "id" TEXT NOT NULL,
    "decisionPollId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "pollWaMsgId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DecisionPollMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DecisionPollVote" (
    "id" TEXT NOT NULL,
    "decisionPollId" TEXT NOT NULL,
    "decisionPollMessageId" TEXT,
    "voterWid" TEXT NOT NULL,
    "selectedOptionIdsJson" JSONB NOT NULL,
    "selectedOptionNamesJson" JSONB NOT NULL,
    "selectedOptionNumbersJson" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'event',
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DecisionPollVote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DecisionPoll_purpose_subjectId_status_idx" ON "DecisionPoll"("purpose", "subjectId", "status");

-- CreateIndex
CREATE INDEX "DecisionPoll_status_expiresAt_idx" ON "DecisionPoll"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "DecisionPollMessage_pollWaMsgId_key" ON "DecisionPollMessage"("pollWaMsgId");

-- CreateIndex
CREATE INDEX "DecisionPollMessage_decisionPollId_idx" ON "DecisionPollMessage"("decisionPollId");

-- CreateIndex
CREATE INDEX "DecisionPollMessage_chatId_idx" ON "DecisionPollMessage"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "DecisionPollVote_decisionPollMessageId_voterWid_key" ON "DecisionPollVote"("decisionPollMessageId", "voterWid");

-- CreateIndex
CREATE INDEX "DecisionPollVote_decisionPollId_voterWid_idx" ON "DecisionPollVote"("decisionPollId", "voterWid");

-- CreateIndex
CREATE INDEX "DecisionPollVote_decisionPollMessageId_idx" ON "DecisionPollVote"("decisionPollMessageId");

-- CreateIndex
CREATE INDEX "DecisionPollVote_voterWid_idx" ON "DecisionPollVote"("voterWid");

-- AddForeignKey
ALTER TABLE "DecisionPollMessage" ADD CONSTRAINT "DecisionPollMessage_decisionPollId_fkey" FOREIGN KEY ("decisionPollId") REFERENCES "DecisionPoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionPollVote" ADD CONSTRAINT "DecisionPollVote_decisionPollId_fkey" FOREIGN KEY ("decisionPollId") REFERENCES "DecisionPoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DecisionPollVote" ADD CONSTRAINT "DecisionPollVote_decisionPollMessageId_fkey" FOREIGN KEY ("decisionPollMessageId") REFERENCES "DecisionPollMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
