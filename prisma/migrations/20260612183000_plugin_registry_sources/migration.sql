-- CreateTable
CREATE TABLE "PluginRegistrySource" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "url" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "trustLabel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastError" TEXT,

    CONSTRAINT "PluginRegistrySource_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PluginRegistrySource_url_key" ON "PluginRegistrySource"("url");

-- CreateIndex
CREATE INDEX "PluginRegistrySource_enabled_idx" ON "PluginRegistrySource"("enabled");

-- CreateIndex
CREATE INDEX "PluginRegistrySource_updatedAt_idx" ON "PluginRegistrySource"("updatedAt");
