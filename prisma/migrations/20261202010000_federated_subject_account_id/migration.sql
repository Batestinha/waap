-- Neutral identity (12-02): a federated link names the person's account at the issuer's service with a generic
-- accountId instead of a Topomare-specific user UUID. Expand-only: accountId is added and backfilled; the old
-- column stays (now nullable) so the previous release keeps reading and writing it during a rollback.
ALTER TABLE "FederatedSubjectLink" ADD COLUMN "accountId" TEXT;
UPDATE "FederatedSubjectLink" SET "accountId" = "topomareUserId"::text WHERE "accountId" IS NULL AND "topomareUserId" IS NOT NULL;
ALTER TABLE "FederatedSubjectLink" ALTER COLUMN "topomareUserId" DROP NOT NULL;
CREATE INDEX "FederatedSubjectLink_accountId_revokedAt_idx" ON "FederatedSubjectLink"("accountId", "revokedAt");
