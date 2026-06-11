-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateTable
CREATE TABLE "WaChat" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "context" "ChatContext" NOT NULL,
    "groupId" TEXT,
    "displayName" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessageSearchDocument" (
    "id" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "authorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "messageType" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "bodyLength" INTEGER NOT NULL,
    "language" TEXT,
    "expiresAt" TIMESTAMP(3),
    "storedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redactedAt" TIMESTAMP(3),

    CONSTRAINT "WaMessageSearchDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessageMention" (
    "id" TEXT NOT NULL,
    "searchDocumentId" TEXT NOT NULL,
    "mentionedWid" TEXT NOT NULL,

    CONSTRAINT "WaMessageMention_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_chatId_key" ON "WaChat"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "WaChat_groupId_key" ON "WaChat"("groupId");

-- CreateIndex
CREATE INDEX "WaChat_context_idx" ON "WaChat"("context");

-- CreateIndex
CREATE INDEX "WaChat_lastMessageAt_idx" ON "WaChat"("lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessageSearchDocument_waMessageId_key" ON "WaMessageSearchDocument"("waMessageId");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_chatId_timestamp_idx" ON "WaMessageSearchDocument"("chatId", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_authorWid_timestamp_idx" ON "WaMessageSearchDocument"("authorWid", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_messageType_timestamp_idx" ON "WaMessageSearchDocument"("messageType", "timestamp");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_expiresAt_idx" ON "WaMessageSearchDocument"("expiresAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_storedAt_idx" ON "WaMessageSearchDocument"("storedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_redactedAt_idx" ON "WaMessageSearchDocument"("redactedAt");

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_bodyText_trgm_idx" ON "WaMessageSearchDocument" USING GIN ("bodyText" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "WaMessageSearchDocument_bodyText_fts_idx" ON "WaMessageSearchDocument" USING GIN (to_tsvector('simple', coalesce("bodyText", '')));

-- CreateIndex
CREATE UNIQUE INDEX "WaMessageMention_searchDocumentId_mentionedWid_key" ON "WaMessageMention"("searchDocumentId", "mentionedWid");

-- CreateIndex
CREATE INDEX "WaMessageMention_mentionedWid_idx" ON "WaMessageMention"("mentionedWid");

-- AddForeignKey
ALTER TABLE "WaChat" ADD CONSTRAINT "WaChat_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "GroupRegistry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_waMessageId_fkey" FOREIGN KEY ("waMessageId") REFERENCES "WaMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageSearchDocument" ADD CONSTRAINT "WaMessageSearchDocument_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "WaChat"("chatId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessageMention" ADD CONSTRAINT "WaMessageMention_searchDocumentId_fkey" FOREIGN KEY ("searchDocumentId") REFERENCES "WaMessageSearchDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;
