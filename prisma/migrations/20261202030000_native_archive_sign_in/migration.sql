-- Neutral identity (12-02): WABP's own member archive site. Members sign in with one-time links from the bot.
-- Expand-only: two new tables, unused unless WABP_ARCHIVE_PUBLIC_URL is configured.

-- CreateTable
CREATE TABLE "ArchiveSignInLink" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),

    CONSTRAINT "ArchiveSignInLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArchiveMemberSession" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "csrfTokenHash" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "ArchiveMemberSession_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ArchiveSignInLink_tokenHash_key" ON "ArchiveSignInLink"("tokenHash");

-- CreateIndex
CREATE INDEX "ArchiveSignInLink_expiresAt_idx" ON "ArchiveSignInLink"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ArchiveMemberSession_tokenHash_key" ON "ArchiveMemberSession"("tokenHash");

-- CreateIndex
CREATE INDEX "ArchiveMemberSession_identityId_idx" ON "ArchiveMemberSession"("identityId");

-- CreateIndex
CREATE INDEX "ArchiveMemberSession_expiresAt_idx" ON "ArchiveMemberSession"("expiresAt");
