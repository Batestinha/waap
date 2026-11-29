-- Keep concurrent index creation in its own migration, outside a multi-statement transaction.
CREATE INDEX CONCURRENTLY "CommandConversation_runtimeBindingId_actorIdentityId_idx" ON "CommandConversation"("runtimeBindingId", "actorIdentityId");
