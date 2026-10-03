BEGIN;

ALTER TABLE "FlowSession"
ADD COLUMN "externalIdempotencyKey" TEXT;

CREATE UNIQUE INDEX "FlowSession_runtimeBindingId_externalIdempotencyKey_key"
ON "FlowSession"("runtimeBindingId", "externalIdempotencyKey");

-- A private reply can only be routed deterministically when one active flow
-- owns the identity. Keep the most recently touched pre-existing session and
-- close older ambiguous sessions before installing the invariant.
WITH ranked AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "runtimeBindingId", "identityId"
      ORDER BY "updatedAt" DESC, "id" DESC
    ) AS position
  FROM "FlowSession"
  WHERE "status" = 'ACTIVE'
    AND "conversationContext" = 'PRIVATE'
)
UPDATE "FlowSession" AS session
SET "status" = 'CANCELLED'
FROM ranked
WHERE session."id" = ranked."id"
  AND ranked.position > 1;

UPDATE "FlowPrompt" AS prompt
SET "status" = 'CANCELLED'
FROM "FlowSession" AS session
WHERE prompt."flowSessionId" = session."id"
  AND session."status" = 'CANCELLED'
  AND prompt."status" IN ('PENDING_DELIVERY', 'OPEN', 'LOCKED');

CREATE UNIQUE INDEX "FlowSession_one_active_private_identity_key"
ON "FlowSession"("runtimeBindingId", "identityId")
WHERE "status" = 'ACTIVE'
  AND "conversationContext" = 'PRIVATE';

COMMIT;
