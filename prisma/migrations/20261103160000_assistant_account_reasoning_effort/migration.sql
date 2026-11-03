-- NULL means the account follows its scope's reasoning effort.
ALTER TABLE "AssistantModelAccount" ADD COLUMN "reasoningEffort" TEXT;
ALTER TABLE "AssistantModelAccount" ADD CONSTRAINT "AssistantModelAccount_reasoningEffort_check"
  CHECK ("reasoningEffort" IS NULL OR "reasoningEffort" IN ('minimal', 'low', 'medium', 'high', 'xhigh', 'max'));
