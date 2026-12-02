CREATE INDEX CONCURRENTLY IF NOT EXISTS "OutboxMessage_statistics_sent_cursor"
ON "OutboxMessage"("runtimeBindingId","sentAt",id) WHERE status='SENT';
