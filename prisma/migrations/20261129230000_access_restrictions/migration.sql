-- Expand only: plugin-recorded access confinements and per-decision writer ownership.
-- CreateTable
CREATE TABLE "HostDecisionOwnership" (
    "runtimeBindingId" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "pluginId" TEXT,
    "revision" INTEGER,
    "receiptJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HostDecisionOwnership_pkey" PRIMARY KEY ("runtimeBindingId","decision")
);

-- CreateTable
CREATE TABLE "AccessRestriction" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "capability" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "allowedGroupIds" JSONB NOT NULL DEFAULT '[]',
    "reason" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccessRestriction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AccessRestriction_identity_capability_active_idx" ON "AccessRestriction"("runtimeBindingId", "identityId", "capability", "active");

-- CreateIndex
CREATE INDEX "AccessRestriction_plugin_capability_scope_active_idx" ON "AccessRestriction"("runtimeBindingId", "pluginId", "capability", "scopeId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "AccessRestriction_runtimeBindingId_pluginId_capability_ref_key" ON "AccessRestriction"("runtimeBindingId", "pluginId", "capability", "ref");

-- AddForeignKey
ALTER TABLE "AccessRestriction" ADD CONSTRAINT "AccessRestriction_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessRestriction" ADD CONSTRAINT "AccessRestriction_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessRestriction" ADD CONSTRAINT "AccessRestriction_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

