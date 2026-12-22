-- No historical backfill. firstSeenAt can span multiple memberships.
CREATE TABLE "CommunityMembershipInterval" (
    "id" TEXT PRIMARY KEY,
    "runtimeBindingId" TEXT NOT NULL REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "unitId" TEXT NOT NULL REFERENCES "Unit"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "chatId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    CHECK ("endedAt" IS NULL OR "endedAt" >= "startedAt")
);
CREATE INDEX "community_membership_read" ON "CommunityMembershipInterval" ("runtimeBindingId", "unitId", "identityId", "startedAt");
CREATE INDEX "community_membership_sync" ON "CommunityMembershipInterval" ("runtimeBindingId", "chatId", "endedAt");
CREATE UNIQUE INDEX "community_membership_open" ON "CommunityMembershipInterval" ("runtimeBindingId", "unitId", "chatId", "identityId") WHERE "endedAt" IS NULL;
