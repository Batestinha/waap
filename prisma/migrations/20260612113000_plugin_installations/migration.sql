-- CreateEnum
CREATE TYPE "PluginSourceKind" AS ENUM ('BUNDLED', 'DIRECTORY', 'ARCHIVE', 'NPM', 'GIT', 'SIGNED_BUNDLE');

-- CreateEnum
CREATE TYPE "PluginTrustLevel" AS ENUM ('OFFICIAL', 'VERIFIED', 'LOCAL_DEV', 'UNSAFE');

-- CreateEnum
CREATE TYPE "PluginInstallationStatus" AS ENUM ('INSTALLED', 'FAILED', 'REMOVED');

-- CreateEnum
CREATE TYPE "PluginMigrationStatus" AS ENUM ('PENDING', 'RUNNING', 'APPLIED', 'FAILED');

-- AlterTable
ALTER TABLE "PluginDefinition"
ADD COLUMN "name" TEXT,
ADD COLUMN "authorJson" JSONB,
ADD COLUMN "manifestJson" JSONB,
ADD COLUMN "compatibilityJson" JSONB,
ADD COLUMN "dependencyJson" JSONB,
ADD COLUMN "checksumSha256" TEXT,
ADD COLUMN "signatureJson" JSONB;

-- CreateTable
CREATE TABLE "PluginInstallation" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "status" "PluginInstallationStatus" NOT NULL DEFAULT 'INSTALLED',
    "sourceKind" "PluginSourceKind" NOT NULL,
    "sourceUri" TEXT,
    "installedPath" TEXT,
    "packageName" TEXT,
    "checksumSha256" TEXT,
    "signatureJson" JSONB,
    "signerKeyId" TEXT,
    "trustLevel" "PluginTrustLevel" NOT NULL,
    "manifestJson" JSONB NOT NULL,
    "packageManifestJson" JSONB NOT NULL,
    "compatibilityJson" JSONB NOT NULL,
    "dependencyJson" JSONB NOT NULL,
    "dataVersion" TEXT,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "removedAt" TIMESTAMP(3),
    "lastVerifiedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "PluginInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginDataRecord" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "scopeId" TEXT,
    "key" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PluginDataRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PluginDataMigration" (
    "id" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "fromDataVersion" TEXT,
    "toDataVersion" TEXT NOT NULL,
    "status" "PluginMigrationStatus" NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "startedAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "PluginDataMigration_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PluginInstallation_pluginId_status_idx" ON "PluginInstallation"("pluginId", "status");

-- CreateIndex
CREATE INDEX "PluginInstallation_trustLevel_idx" ON "PluginInstallation"("trustLevel");

-- CreateIndex
CREATE INDEX "PluginInstallation_sourceKind_idx" ON "PluginInstallation"("sourceKind");

-- CreateIndex
CREATE UNIQUE INDEX "PluginDataRecord_pluginId_scopeId_key_key" ON "PluginDataRecord"("pluginId", "scopeId", "key");

-- CreateIndex
CREATE INDEX "PluginDataRecord_pluginId_idx" ON "PluginDataRecord"("pluginId");

-- CreateIndex
CREATE INDEX "PluginDataRecord_scopeId_idx" ON "PluginDataRecord"("scopeId");

-- CreateIndex
CREATE UNIQUE INDEX "PluginDataMigration_pluginId_toDataVersion_key" ON "PluginDataMigration"("pluginId", "toDataVersion");

-- CreateIndex
CREATE INDEX "PluginDataMigration_pluginId_status_idx" ON "PluginDataMigration"("pluginId", "status");
