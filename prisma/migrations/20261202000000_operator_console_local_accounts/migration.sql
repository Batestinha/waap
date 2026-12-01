-- Portability (12-02): built-in operator-console sign-in for installations without an
-- external identity provider. Expand-only: new, empty tables; deployments that sign in
-- through Topomare never read or write them.

-- CreateTable
CREATE TABLE "OperatorConsoleAccount" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'owner',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "passwordChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabledAt" TIMESTAMP(3),

    CONSTRAINT "OperatorConsoleAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OperatorConsoleSession" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "csrfTokenHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "userAgent" TEXT,

    CONSTRAINT "OperatorConsoleSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OperatorConsoleAccount_username_key" ON "OperatorConsoleAccount"("username");

-- CreateIndex
CREATE UNIQUE INDEX "OperatorConsoleSession_tokenHash_key" ON "OperatorConsoleSession"("tokenHash");

-- CreateIndex
CREATE INDEX "OperatorConsoleSession_accountId_idx" ON "OperatorConsoleSession"("accountId");

-- CreateIndex
CREATE INDEX "OperatorConsoleSession_expiresAt_idx" ON "OperatorConsoleSession"("expiresAt");

-- AddForeignKey
ALTER TABLE "OperatorConsoleSession" ADD CONSTRAINT "OperatorConsoleSession_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "OperatorConsoleAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
