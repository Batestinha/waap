CREATE INDEX CONCURRENTLY "OutboxMessage_transcript_delivery_idx" ON "OutboxMessage"("runtimeBindingId", "chatId", "status", "createdAt");
