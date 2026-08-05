-- Flow sessions and prompts are short-lived coordination state. Their former
-- identity fields contained WhatsApp addresses and alias sets, so they cannot
-- be upgraded safely to authoritative WaIdentity ids. Invalidate them closed.
BEGIN;

DELETE FROM "FlowPrompt";
DELETE FROM "FlowSession";

ALTER TABLE "FlowPrompt"
RENAME COLUMN "eligibleVoterWidsJson" TO "eligibleVoterIdentityIdsJson";

ALTER TABLE "FlowPrompt"
ADD COLUMN "lockedByIdentityId" TEXT;

ALTER TABLE "FlowPrompt"
ADD CONSTRAINT "FlowPrompt_lockedByIdentityId_fkey"
FOREIGN KEY ("lockedByIdentityId") REFERENCES "WaIdentity"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "FlowPrompt_lockedByIdentityId_idx"
ON "FlowPrompt"("lockedByIdentityId");

DROP INDEX "FlowPromptVote_flowPromptMessageId_voterWid_key";
DROP INDEX "FlowPromptVote_flowPromptId_voterWid_idx";
DROP INDEX "FlowPromptVote_voterWid_idx";

ALTER TABLE "FlowPromptVote"
ADD COLUMN "voterIdentityId" TEXT NOT NULL;

ALTER TABLE "FlowPromptVote"
ADD CONSTRAINT "FlowPromptVote_voterIdentityId_fkey"
FOREIGN KEY ("voterIdentityId") REFERENCES "WaIdentity"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "FlowPromptVote_flowPromptMessageId_voterIdentityId_key"
ON "FlowPromptVote"("flowPromptMessageId", "voterIdentityId");

CREATE INDEX "FlowPromptVote_flowPromptId_voterIdentityId_idx"
ON "FlowPromptVote"("flowPromptId", "voterIdentityId");

CREATE INDEX "FlowPromptVote_voterIdentityId_idx"
ON "FlowPromptVote"("voterIdentityId");

COMMIT;
