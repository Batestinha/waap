-- CreateTable
CREATE TABLE "GroupCommunityMetadata" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "linkedParentChatId" TEXT,
    "isCommunity" BOOLEAN,
    "isCommunityAnnounce" BOOLEAN,
    "metadataSource" TEXT NOT NULL,
    "metadataKeysJson" JSONB NOT NULL,
    "rawJson" JSONB,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroupCommunityMetadata_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GroupCommunityMetadata_groupId_key" ON "GroupCommunityMetadata"("groupId");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_linkedParentChatId_idx" ON "GroupCommunityMetadata"("linkedParentChatId");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_isCommunity_idx" ON "GroupCommunityMetadata"("isCommunity");

-- CreateIndex
CREATE INDEX "GroupCommunityMetadata_isCommunityAnnounce_idx" ON "GroupCommunityMetadata"("isCommunityAnnounce");

-- AddForeignKey
ALTER TABLE "GroupCommunityMetadata" ADD CONSTRAINT "GroupCommunityMetadata_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;
