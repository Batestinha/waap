-- Declared event announcements: what the plugin wants shown (desired) and what WhatsApp shows now (published).
ALTER TABLE "FlowNativeEvent"
  ADD COLUMN "groupId" TEXT,
  ADD COLUMN "desiredJson" JSONB,
  ADD COLUMN "publishedJson" JSONB,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "publishedRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastError" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
