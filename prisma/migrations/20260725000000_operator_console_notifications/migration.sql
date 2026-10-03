-- CreateTable
CREATE TABLE "OperatorConsoleNotification" (
    "id" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "primaryLabel" TEXT,
    "referenceId" TEXT,
    "actionsJson" JSONB,
    "metadataJson" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    "dismissedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OperatorConsoleNotification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OperatorConsoleNotification_sourceKind_sourceId_key" ON "OperatorConsoleNotification"("sourceKind", "sourceId");

-- CreateIndex
CREATE INDEX "OperatorConsoleNotification_dismissedAt_resolvedAt_readAt_lastSeenAt_idx" ON "OperatorConsoleNotification"("dismissedAt", "resolvedAt", "readAt", "lastSeenAt");

-- CreateIndex
CREATE INDEX "OperatorConsoleNotification_severity_lastSeenAt_idx" ON "OperatorConsoleNotification"("severity", "lastSeenAt");

-- CreateIndex
CREATE INDEX "OperatorConsoleNotification_domain_lastSeenAt_idx" ON "OperatorConsoleNotification"("domain", "lastSeenAt");
