ALTER TABLE "DecisionPollMessage"
ADD COLUMN "messageKind" TEXT NOT NULL DEFAULT 'poll';

CREATE INDEX "DecisionPollMessage_messageKind_idx" ON "DecisionPollMessage"("messageKind");
