-- Add explicit language-pack scope metadata. Existing installations remain global.
ALTER TABLE "LanguagePackInstallation"
ADD COLUMN "scopeKind" "LocalePreferenceSubjectKind" NOT NULL DEFAULT 'GLOBAL',
ADD COLUMN "scopeId" TEXT NOT NULL DEFAULT 'global';

DROP INDEX "LanguagePackInstallation_packId_version_locale_key";

CREATE UNIQUE INDEX "LanguagePackInstallation_scopeKind_scopeId_packId_version_locale_key"
ON "LanguagePackInstallation"("scopeKind", "scopeId", "packId", "version", "locale");

CREATE INDEX "LanguagePackInstallation_scopeKind_scopeId_locale_enabled_idx"
ON "LanguagePackInstallation"("scopeKind", "scopeId", "locale", "enabled");
