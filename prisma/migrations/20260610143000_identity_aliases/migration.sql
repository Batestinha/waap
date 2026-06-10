-- CreateTable
CREATE TABLE "WaIdentityAlias" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "kind" TEXT,
    "source" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaIdentityAlias_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaIdentityAlias_wid_key" ON "WaIdentityAlias"("wid");

-- CreateIndex
CREATE INDEX "WaIdentityAlias_identityId_idx" ON "WaIdentityAlias"("identityId");

-- CreateIndex
CREATE INDEX "WaIdentityAlias_kind_idx" ON "WaIdentityAlias"("kind");

-- AddForeignKey
ALTER TABLE "WaIdentityAlias" ADD CONSTRAINT "WaIdentityAlias_identityId_fkey" FOREIGN KEY ("identityId") REFERENCES "WaIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill one primary alias for every existing identity.
INSERT INTO "WaIdentityAlias" ("id", "identityId", "wid", "kind", "source", "firstSeenAt", "lastSeenAt")
SELECT concat('alias_', "id"), "id", "wid", split_part("wid", '@', 2), 'migration', "firstSeenAt", "lastSeenAt"
FROM "WaIdentity"
ON CONFLICT ("wid") DO NOTHING;
