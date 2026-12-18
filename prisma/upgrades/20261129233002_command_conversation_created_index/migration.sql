-- Keep concurrent index creation in its own migration, outside a multi-statement transaction.
CREATE INDEX CONCURRENTLY "CommandConversation_createdAt_idx" ON "CommandConversation"("createdAt");
