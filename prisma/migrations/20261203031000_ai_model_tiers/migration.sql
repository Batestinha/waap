ALTER TABLE "AssistantModelAccount"
  ADD COLUMN "fastModel" TEXT,
  ADD COLUMN "frontierModel" TEXT,
  ADD COLUMN "balancedTierEnabled" BOOLEAN NOT NULL DEFAULT true;
