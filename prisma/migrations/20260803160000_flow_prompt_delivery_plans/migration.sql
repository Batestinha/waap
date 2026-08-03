ALTER TABLE "FlowPrompt" ALTER COLUMN "status" DROP DEFAULT;
ALTER TYPE "FlowPromptStatus" RENAME TO "FlowPromptStatus_old";
CREATE TYPE "FlowPromptStatus" AS ENUM ('PENDING_DELIVERY', 'OPEN', 'LOCKED', 'CANCELLED', 'EXPIRED');
ALTER TABLE "FlowPrompt"
ALTER COLUMN "status" TYPE "FlowPromptStatus"
USING ("status"::text::"FlowPromptStatus");
DROP TYPE "FlowPromptStatus_old";

ALTER TABLE "FlowPrompt"
ADD COLUMN "deliveryKey" TEXT,
ADD COLUMN "deliveryPlanJson" JSONB,
ADD COLUMN "deliveryRoute" TEXT,
ADD COLUMN "deliveryLastOutcome" TEXT,
ADD COLUMN "deliveryLastError" TEXT,
ADD COLUMN "deliveryFailedAt" TIMESTAMP(3),
ADD COLUMN "deliveryCompletedAt" TIMESTAMP(3);

ALTER TABLE "FlowPrompt" ALTER COLUMN "status" SET DEFAULT 'PENDING_DELIVERY';

ALTER TABLE "FlowPromptMessage"
ADD COLUMN "deliveryPartKey" TEXT;

UPDATE "FlowPromptMessage"
SET "deliveryPartKey" = 'legacy:' || "id";

UPDATE "FlowSession"
SET "status" = 'CANCELLED'
WHERE "status" = 'ACTIVE'
  AND "id" IN (
    SELECT DISTINCT "flowSessionId"
    FROM "FlowPrompt"
    WHERE "status" = 'OPEN' AND "flowSessionId" IS NOT NULL
  );

UPDATE "FlowPrompt"
SET "status" = 'CANCELLED'
WHERE "status" = 'OPEN';

CREATE UNIQUE INDEX "FlowPrompt_deliveryKey_key" ON "FlowPrompt"("deliveryKey");
CREATE UNIQUE INDEX "FlowPromptMessage_deliveryPartKey_key"
ON "FlowPromptMessage"("deliveryPartKey");
