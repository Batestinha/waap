-- Expand only: plugin-recorded permission suspensions (Core API 0.3.77).
-- CreateTable
CREATE TABLE "PermissionSuspension" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "permissions" TEXT[],
    "reason" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedBy" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PermissionSuspension_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PermissionSuspension_identity_active_idx" ON "PermissionSuspension"("runtimeBindingId", "identityId", "active");

-- CreateIndex
CREATE INDEX "PermissionSuspension_plugin_scope_active_idx" ON "PermissionSuspension"("runtimeBindingId", "pluginId", "scopeId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "PermissionSuspension_runtimeBindingId_pluginId_ref_key" ON "PermissionSuspension"("runtimeBindingId", "pluginId", "ref");

-- AddForeignKey
ALTER TABLE "PermissionSuspension" ADD CONSTRAINT "PermissionSuspension_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PermissionSuspension" ADD CONSTRAINT "PermissionSuspension_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PermissionSuspension" ADD CONSTRAINT "PermissionSuspension_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
