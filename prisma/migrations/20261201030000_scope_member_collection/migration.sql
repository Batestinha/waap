-- Neutral host (12-01): a collection says whether its people count as its members, instead of the host reading
-- that from the COMMUNITY_LIKE kind. Expand-only: every existing community keeps exactly its behaviour.
ALTER TABLE "Scope" ADD COLUMN "memberCollection" BOOLEAN NOT NULL DEFAULT false;
UPDATE "Scope" SET "memberCollection" = true WHERE "kind" = 'COMMUNITY_LIKE';
