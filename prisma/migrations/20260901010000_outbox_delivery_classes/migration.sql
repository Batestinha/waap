-- CreateEnum
CREATE TYPE "OutboxDeliveryClass" AS ENUM ('INTERACTIVE', 'BACKGROUND');

-- AlterTable
ALTER TABLE "OutboxMessage"
ADD COLUMN "deliveryClass" "OutboxDeliveryClass" NOT NULL DEFAULT 'BACKGROUND',
ADD COLUMN "nextAttemptAt" TIMESTAMP(3);

-- Existing rows intentionally retain the BACKGROUND default. Legacy RETRYING
-- rows retain a NULL retry timestamp and are therefore immediately eligible.

-- CreateIndex
CREATE INDEX "OutboxMessage_runtimeBindingId_deliveryClass_status_nextAttemptAt_createdAt_idx"
ON "OutboxMessage"("runtimeBindingId", "deliveryClass", "status", "nextAttemptAt", "createdAt");
