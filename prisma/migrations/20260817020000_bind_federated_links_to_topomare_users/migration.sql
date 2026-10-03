DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "FederatedSubjectLink") THEN
    RAISE EXCEPTION
      'FederatedSubjectLink must be empty before canonical Topomare user binding is installed';
  END IF;
END;
$$;

ALTER TABLE "FederatedSubjectLink"
  ADD COLUMN "topomareUserId" UUID NOT NULL;

CREATE INDEX "FederatedSubjectLink_topomareUserId_revokedAt_idx"
  ON "FederatedSubjectLink"("topomareUserId", "revokedAt");
