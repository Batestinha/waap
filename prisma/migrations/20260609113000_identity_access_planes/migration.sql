-- CreateEnum
CREATE TYPE "KnownAccessPlane" AS ENUM ('BOT_ADMIN', 'GROUP_ADMIN', 'GROUP_MEMBER');

-- CreateEnum
CREATE TYPE "KnownAccessSourceKind" AS ENUM (
    'OWNER',
    'SUBOWNER',
    'ROLE_ASSIGNMENT',
    'PERMISSION_OVERRIDE',
    'MANAGED_GROUP_MEMBER',
    'MANAGED_GROUP_ADMIN',
    'MANUAL'
);

-- CreateTable
CREATE TABLE "IdentityAccessRecord" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "plane" "KnownAccessPlane" NOT NULL,
    "sourceKind" "KnownAccessSourceKind" NOT NULL,
    "sourceId" TEXT,
    "scopeId" TEXT,
    "groupId" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdentityAccessRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_identityId_plane_active_idx" ON "IdentityAccessRecord"("identityId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_scopeId_plane_active_idx" ON "IdentityAccessRecord"("scopeId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_groupId_plane_active_idx" ON "IdentityAccessRecord"("groupId", "plane", "active");

-- CreateIndex
CREATE INDEX "IdentityAccessRecord_sourceKind_active_idx" ON "IdentityAccessRecord"("sourceKind", "active");

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IdentityAccessRecord" ADD CONSTRAINT "IdentityAccessRecord_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;
