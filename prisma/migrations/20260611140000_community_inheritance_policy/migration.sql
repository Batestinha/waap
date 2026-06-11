-- CreateTable
CREATE TABLE "CommunityInheritancePolicy" (
    "id" TEXT NOT NULL,
    "communityGroupId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "communityScopeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunityInheritancePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommunityInheritancePolicy_communityGroupId_key" ON "CommunityInheritancePolicy"("communityGroupId");

-- CreateIndex
CREATE INDEX "CommunityInheritancePolicy_enabled_idx" ON "CommunityInheritancePolicy"("enabled");

-- CreateIndex
CREATE INDEX "CommunityInheritancePolicy_communityScopeId_idx" ON "CommunityInheritancePolicy"("communityScopeId");

-- AddForeignKey
ALTER TABLE "CommunityInheritancePolicy" ADD CONSTRAINT "CommunityInheritancePolicy_communityGroupId_fkey" FOREIGN KEY ("communityGroupId") REFERENCES "GroupRegistry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommunityInheritancePolicy" ADD CONSTRAINT "CommunityInheritancePolicy_communityScopeId_fkey" FOREIGN KEY ("communityScopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;
