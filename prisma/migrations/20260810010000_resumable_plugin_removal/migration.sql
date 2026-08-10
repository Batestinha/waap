ALTER TYPE "PluginInstallationStatus" ADD VALUE 'REMOVING';

ALTER TYPE "PluginRuntimeActivationState" ADD VALUE 'DRAINING';

ALTER TABLE "PluginInstallation" ADD COLUMN "removalStateJson" JSONB;

CREATE TABLE "PluginRemovalAccountAck" (
    "id" TEXT NOT NULL,
    "pluginInstallationId" TEXT NOT NULL,
    "whatsAppAccountId" TEXT NOT NULL,
    "removalGeneration" TEXT NOT NULL,
    "consumerKey" TEXT NOT NULL,
    "processInstanceId" TEXT NOT NULL,
    "releasedOwnedDataRows" INTEGER NOT NULL DEFAULT 0,
    "acknowledgedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginRemovalAccountAck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PluginRemovalAccountAck_pluginInstallationId_whatsAppAccountId_key"
ON "PluginRemovalAccountAck"("pluginInstallationId", "whatsAppAccountId");

CREATE INDEX "PluginRemovalAccountAck_whatsAppAccountId_acknowledgedAt_idx"
ON "PluginRemovalAccountAck"("whatsAppAccountId", "acknowledgedAt");

CREATE INDEX "PluginRemovalAccountAck_removalGeneration_idx"
ON "PluginRemovalAccountAck"("removalGeneration");

ALTER TABLE "PluginRemovalAccountAck"
ADD CONSTRAINT "PluginRemovalAccountAck_pluginInstallationId_fkey"
FOREIGN KEY ("pluginInstallationId") REFERENCES "PluginInstallation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PluginRemovalAccountAck"
ADD CONSTRAINT "PluginRemovalAccountAck_whatsAppAccountId_fkey"
FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PluginRuntimeDrainAck" (
    "id" TEXT NOT NULL,
    "consumerKey" TEXT NOT NULL,
    "consumerKind" "PluginRuntimeConsumerKind" NOT NULL,
    "runtimeBindingId" TEXT,
    "whatsAppAccountId" TEXT,
    "processInstanceId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "heartbeatAt" TIMESTAMP(3) NOT NULL,
    "drainingAt" TIMESTAMP(3),
    "stoppedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PluginRuntimeDrainAck_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PluginRuntimeDrainAck_consumerKey_processInstanceId_key"
ON "PluginRuntimeDrainAck"("consumerKey", "processInstanceId");

CREATE INDEX "PluginRuntimeDrainAck_runtimeBindingId_stoppedAt_idx"
ON "PluginRuntimeDrainAck"("runtimeBindingId", "stoppedAt");

CREATE INDEX "PluginRuntimeDrainAck_whatsAppAccountId_stoppedAt_idx"
ON "PluginRuntimeDrainAck"("whatsAppAccountId", "stoppedAt");
