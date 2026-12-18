BEGIN;

CREATE TABLE "WaMessageDelivery" (
    "runtimeBindingId" TEXT NOT NULL,
    "waMsgId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "playedAt" TIMESTAMP(3),
    "recipientCount" INTEGER,
    "deliveredCount" INTEGER NOT NULL DEFAULT 0,
    "readCount" INTEGER NOT NULL DEFAULT 0,
    "playedCount" INTEGER NOT NULL DEFAULT 0,
    "recipients" JSONB NOT NULL,
    CONSTRAINT "WaMessageDelivery_pkey" PRIMARY KEY ("runtimeBindingId", "waMsgId"),
    CONSTRAINT "WaMessageDelivery_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "WaChatState" (
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "readThroughAt" TIMESTAMP(3),
    "markedUnread" BOOLEAN,
    "markedUnreadAt" TIMESTAMP(3),
    "seededUnread" INTEGER,
    "seededUnreadAt" TIMESTAMP(3),
    "pinnedAt" TIMESTAMP(3),
    "pinObservedAt" TIMESTAMP(3),
    "mutedUntil" TIMESTAMP(3),
    "muteObservedAt" TIMESTAMP(3),
    "archived" BOOLEAN,
    "archiveObservedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WaChatState_pkey" PRIMARY KEY ("runtimeBindingId", "chatId"),
    CONSTRAINT "WaChatState_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "WaChatOrganization" (
    "runtimeBindingId" TEXT NOT NULL,
    "collection" TEXT NOT NULL,
    "state" JSONB NOT NULL,
    CONSTRAINT "WaChatOrganization_pkey" PRIMARY KEY ("runtimeBindingId", "collection"),
    CONSTRAINT "WaChatOrganization_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

COMMIT;
