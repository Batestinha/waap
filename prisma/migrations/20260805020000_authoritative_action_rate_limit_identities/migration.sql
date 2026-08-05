-- Rate limits are short-lived coordination state. Their former actor field
-- stored a WhatsApp address, which cannot safely be promoted to an
-- authoritative principal without re-deriving identity. Invalidate it closed.
BEGIN;

DELETE FROM "ActionRateLimit";

DROP INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_scopeKey_key";
DROP INDEX "ActionRateLimit_runtimeBindingId_actorWid_action_createdAt_idx";

ALTER TABLE "ActionRateLimit"
RENAME COLUMN "actorWid" TO "actorIdentityId";

ALTER TABLE "ActionRateLimit"
ADD CONSTRAINT "ActionRateLimit_actorIdentityId_fkey"
FOREIGN KEY ("actorIdentityId") REFERENCES "WaIdentity"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_scopeKey_key"
ON "ActionRateLimit"("runtimeBindingId", "actorIdentityId", "action", "scopeKey");

CREATE INDEX "ActionRateLimit_runtimeBindingId_actorIdentityId_action_createdAt_idx"
ON "ActionRateLimit"("runtimeBindingId", "actorIdentityId", "action", "createdAt");

COMMIT;
