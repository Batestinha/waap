-- Deploy these readers before any process starts writing personal units
-- or account-independent profiles. Neither value is written by this release.
BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TYPE "UnitKind" ADD VALUE 'PERSONAL';
ALTER TABLE "Scope" ALTER COLUMN "whatsAppAccountId" DROP NOT NULL;
COMMIT;
