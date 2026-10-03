-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "actorIdentityId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "stateJson" JSONB NOT NULL,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowProposal" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "digest" TEXT NOT NULL,
    "proposalJson" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkflowProposal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowApproval" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "proposalDigest" TEXT NOT NULL,
    "actorIdentityId" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "sourceMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkflowApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowNodeExecution" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "stateJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkflowNodeExecution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WorkflowRun_runtimeBindingId_status_nextAttemptAt_idx" ON "WorkflowRun"("runtimeBindingId", "status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "WorkflowRun_runtimeBindingId_actorIdentityId_chatId_status_idx" ON "WorkflowRun"("runtimeBindingId", "actorIdentityId", "chatId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_runtimeBindingId_source_sourceKey_key" ON "WorkflowRun"("runtimeBindingId", "source", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowProposal_runId_revision_key" ON "WorkflowProposal"("runId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowApproval_runId_proposalDigest_key" ON "WorkflowApproval"("runId", "proposalDigest");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowNodeExecution_runId_nodeId_key" ON "WorkflowNodeExecution"("runId", "nodeId");

-- AddForeignKey
ALTER TABLE "WorkflowProposal" ADD CONSTRAINT "WorkflowProposal_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowApproval" ADD CONSTRAINT "WorkflowApproval_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowNodeExecution" ADD CONSTRAINT "WorkflowNodeExecution_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
