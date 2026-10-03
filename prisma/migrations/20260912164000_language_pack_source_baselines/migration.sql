-- Additive metadata: preserve current catalogs and capture trusted source baselines before rollout.
ALTER TABLE "LanguagePackInstallation"
  ADD COLUMN "sourceCatalogsJson" JSONB,
  ADD COLUMN "sourceProvenanceJson" JSONB,
  ADD COLUMN "refreshConflictsJson" JSONB;
