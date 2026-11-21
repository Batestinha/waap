-- CreateEnum
CREATE TYPE "MemberStandingKind" AS ENUM ('SUSPENDED', 'EXPELLED');

-- CreateTable
CREATE TABLE "MemberStanding" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "standing" "MemberStandingKind" NOT NULL,
    "pluginId" TEXT NOT NULL,
    "caseRef" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "retainedGroupIds" JSONB NOT NULL DEFAULT '[]',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "MemberStanding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MemberStanding_runtimeBindingId_scopeId_active_idx" ON "MemberStanding"("runtimeBindingId", "scopeId", "active");

-- CreateIndex
CREATE INDEX "MemberStanding_runtimeBindingId_identityId_active_idx" ON "MemberStanding"("runtimeBindingId", "identityId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "MemberStanding_runtimeBindingId_pluginId_caseRef_key" ON "MemberStanding"("runtimeBindingId", "pluginId", "caseRef");

-- AddForeignKey
ALTER TABLE "MemberStanding" ADD CONSTRAINT "MemberStanding_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MemberStanding" ADD CONSTRAINT "MemberStanding_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MemberStanding" ADD CONSTRAINT "MemberStanding_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

