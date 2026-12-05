CREATE TABLE "FlowNativeEvent" (
  "id" TEXT PRIMARY KEY, "binding" TEXT NOT NULL, "owner" TEXT NOT NULL, "scopeId" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL, "chatId" TEXT NOT NULL, "requestId" TEXT NOT NULL, "messageId" TEXT, "stanzaId" TEXT, "cancelled" BOOLEAN NOT NULL DEFAULT false,
  UNIQUE ("binding","owner","scopeId","eventKey"), UNIQUE ("binding","chatId","stanzaId")
);
CREATE TABLE "FlowNativeRsvp" (
  "eventId" TEXT NOT NULL REFERENCES "FlowNativeEvent"("id") ON DELETE CASCADE,
  "participantId" TEXT NOT NULL, "sourceId" TEXT NOT NULL, "occurredAt" TIMESTAMP(3) NOT NULL,
  "response" TEXT NOT NULL, "guests" INTEGER, PRIMARY KEY ("eventId","participantId")
);
