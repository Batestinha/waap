CREATE TABLE "AssistantThread" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "scopeId" TEXT NOT NULL,
    "chatSurface" TEXT NOT NULL,
    "starterInvocation" TEXT NOT NULL,
    "rootMessageId" TEXT,
    "createdByWid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantThread_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AssistantThreadMessage" (
    "id" TEXT NOT NULL,
    "runtimeBindingId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "parentId" TEXT,
    "scopeId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "providerMessageId" TEXT NOT NULL,
    "quotedProviderMessageId" TEXT,
    "chatId" TEXT NOT NULL,
    "actorWid" TEXT,
    "fromMe" BOOLEAN NOT NULL DEFAULT false,
    "messageType" TEXT NOT NULL,
    "text" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL,
    "runId" TEXT,
    "messageTimestamp" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantThreadMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AssistantThread_runtimeBindingId_scopeId_lastActivityAt_idx" ON "AssistantThread"("runtimeBindingId", "scopeId", "lastActivityAt");
CREATE INDEX "AssistantThread_runtimeBindingId_expiresAt_idx" ON "AssistantThread"("runtimeBindingId", "expiresAt");
CREATE INDEX "AssistantThread_scopeId_expiresAt_idx" ON "AssistantThread"("scopeId", "expiresAt");

CREATE UNIQUE INDEX "AssistantThreadMessage_runtimeBindingId_providerMessageId_key" ON "AssistantThreadMessage"("runtimeBindingId", "providerMessageId");
CREATE INDEX "AssistantThreadMessage_runtimeBindingId_chatId_providerMessageId_idx" ON "AssistantThreadMessage"("runtimeBindingId", "chatId", "providerMessageId");
CREATE INDEX "AssistantThreadMessage_runtimeBindingId_expiresAt_idx" ON "AssistantThreadMessage"("runtimeBindingId", "expiresAt");
CREATE INDEX "AssistantThreadMessage_threadId_createdAt_idx" ON "AssistantThreadMessage"("threadId", "createdAt");
CREATE INDEX "AssistantThreadMessage_parentId_idx" ON "AssistantThreadMessage"("parentId");
CREATE INDEX "AssistantThreadMessage_scopeId_expiresAt_idx" ON "AssistantThreadMessage"("scopeId", "expiresAt");

ALTER TABLE "AssistantThread" ADD CONSTRAINT "AssistantThread_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThread" ADD CONSTRAINT "AssistantThread_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId") REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_scopeId_fkey" FOREIGN KEY ("scopeId") REFERENCES "Scope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "AssistantThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AssistantThreadMessage" ADD CONSTRAINT "AssistantThreadMessage_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "AssistantThreadMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
