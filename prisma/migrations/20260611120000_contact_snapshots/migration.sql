-- CreateTable
CREATE TABLE "WaContactSnapshot" (
    "id" TEXT NOT NULL,
    "wid" TEXT NOT NULL,
    "displayName" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "missedRefreshes" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRefreshAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaContactSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaContactSnapshot_wid_key" ON "WaContactSnapshot"("wid");

-- CreateIndex
CREATE INDEX "WaContactSnapshot_active_lastRefreshAt_idx" ON "WaContactSnapshot"("active", "lastRefreshAt");

-- CreateIndex
CREATE INDEX "WaContactSnapshot_lastSeenAt_idx" ON "WaContactSnapshot"("lastSeenAt");
