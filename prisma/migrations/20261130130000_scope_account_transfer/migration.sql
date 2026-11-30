-- Expand-only: receipts of scopes moved to another bot account.
CREATE TABLE "ScopeAccountTransfer" (
    "id" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "fromAccountId" TEXT NOT NULL,
    "toAccountId" TEXT NOT NULL,
    "fromBindingId" TEXT NOT NULL,
    "toBindingId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "planJson" JSONB NOT NULL,
    "receiptJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "rolledBackAt" TIMESTAMP(3),

    CONSTRAINT "ScopeAccountTransfer_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ScopeAccountTransfer_scopeId_createdAt_idx" ON "ScopeAccountTransfer"("scopeId", "createdAt");
