ALTER TABLE "FlowSession" ADD COLUMN "ownerPluginId" TEXT;
CREATE TABLE "FlowCompletionDelivery" (
  "flowSessionId" TEXT PRIMARY KEY REFERENCES "FlowSession"("id") ON DELETE CASCADE,
  "runtimeBindingId" TEXT NOT NULL, "payloadJson" JSONB NOT NULL, "completedAt" TIMESTAMP(3)
);
CREATE INDEX "FlowCompletionDelivery_runtime_pending" ON "FlowCompletionDelivery"("runtimeBindingId","completedAt","flowSessionId");
