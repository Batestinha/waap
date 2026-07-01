-- CreateTable
CREATE TABLE "GroupDiscoverySuppression" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "displayName" TEXT,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GroupDiscoverySuppression_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GroupDiscoverySuppression_runtimeBindingId_chatId_key" ON "GroupDiscoverySuppression"("runtimeBindingId", "chatId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_runtimeBindingId_idx" ON "GroupDiscoverySuppression"("runtimeBindingId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_chatId_idx" ON "GroupDiscoverySuppression"("chatId");

-- CreateIndex
CREATE INDEX "GroupDiscoverySuppression_createdAt_idx" ON "GroupDiscoverySuppression"("createdAt");

-- AddForeignKey
ALTER TABLE "GroupDiscoverySuppression" ADD CONSTRAINT "GroupDiscoverySuppression_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
