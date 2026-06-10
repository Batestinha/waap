-- CreateEnum
CREATE TYPE "LocalePreferenceSubjectKind" AS ENUM ('GLOBAL', 'SCOPE', 'GROUP', 'IDENTITY');

-- CreateTable
CREATE TABLE "LanguagePackInstallation" (
    "id" TEXT NOT NULL,
    "packId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "source" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "manifestJson" JSONB NOT NULL,
    "catalogsJson" JSONB NOT NULL,
    "installedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LanguagePackInstallation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LocalePreference" (
    "id" TEXT NOT NULL,
    "subjectKind" "LocalePreferenceSubjectKind" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LocalePreference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LanguagePackInstallation_packId_version_locale_key" ON "LanguagePackInstallation"("packId", "version", "locale");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_locale_enabled_idx" ON "LanguagePackInstallation"("locale", "enabled");

-- CreateIndex
CREATE INDEX "LanguagePackInstallation_enabled_idx" ON "LanguagePackInstallation"("enabled");

-- CreateIndex
CREATE UNIQUE INDEX "LocalePreference_subjectKind_subjectId_key" ON "LocalePreference"("subjectKind", "subjectId");

-- CreateIndex
CREATE INDEX "LocalePreference_locale_idx" ON "LocalePreference"("locale");
