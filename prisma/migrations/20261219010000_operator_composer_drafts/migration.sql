-- CreateTable
CREATE TABLE "OperatorComposerDraft" (
    "operatorId" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "contentJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OperatorComposerDraft_pkey" PRIMARY KEY ("operatorId","whatsAppAccountId","chatId")
);

-- CreateIndex
CREATE INDEX "OperatorComposerDraft_updatedAt_idx" ON "OperatorComposerDraft"("updatedAt");
