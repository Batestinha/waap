CREATE TYPE "PluginRuntimeConsumerKind" AS ENUM ('ACCOUNT_RUNTIME', 'STANDALONE_WORKER');

CREATE TYPE "PluginRuntimeActivationState" AS ENUM ('LOADING', 'ACTIVE', 'FAILED', 'STOPPED');

CREATE TABLE "PluginRuntimeRevision" (
    "id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "desiredFingerprint" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "changeMetadataJson" JSONB NOT NULL DEFAULT '{}',
    "requestedBy" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activateAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginRuntimeRevision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PluginRuntimeRevision_singleton_check" CHECK ("id" = 'global'),
    CONSTRAINT "PluginRuntimeRevision_positive_revision_check" CHECK ("revision" > 0)
);

CREATE TABLE "PluginRuntimeActivation" (
    "consumerKey" TEXT NOT NULL,
    "consumerKind" "PluginRuntimeConsumerKind" NOT NULL,
    "runtimeBindingId" TEXT,
    "whatsAppAccountId" TEXT,
    "processInstanceId" TEXT NOT NULL,
    "targetRevision" INTEGER NOT NULL,
    "targetFingerprint" TEXT NOT NULL,
    "loadedRevision" INTEGER,
    "loadedFingerprint" TEXT,
    "effectiveFingerprint" TEXT,
    "state" "PluginRuntimeActivationState" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginRuntimeActivation_pkey" PRIMARY KEY ("consumerKey"),
    CONSTRAINT "PluginRuntimeActivation_positive_target_revision_check" CHECK ("targetRevision" > 0),
    CONSTRAINT "PluginRuntimeActivation_positive_loaded_revision_check" CHECK ("loadedRevision" IS NULL OR "loadedRevision" > 0)
);

CREATE INDEX "PluginRuntimeRevision_activateAfter_idx" ON "PluginRuntimeRevision"("activateAfter");
CREATE INDEX "PluginRuntimeRevision_updatedAt_idx" ON "PluginRuntimeRevision"("updatedAt");
CREATE INDEX "PluginRuntimeActivation_consumerKind_state_idx" ON "PluginRuntimeActivation"("consumerKind", "state");
CREATE INDEX "PluginRuntimeActivation_runtimeBindingId_idx" ON "PluginRuntimeActivation"("runtimeBindingId");
CREATE INDEX "PluginRuntimeActivation_whatsAppAccountId_idx" ON "PluginRuntimeActivation"("whatsAppAccountId");
CREATE INDEX "PluginRuntimeActivation_loadedRevision_idx" ON "PluginRuntimeActivation"("loadedRevision");
CREATE INDEX "PluginRuntimeActivation_heartbeatAt_idx" ON "PluginRuntimeActivation"("heartbeatAt");
