CREATE INDEX CONCURRENTLY "WaObjectStateEvent_poll_target_actor_idx"
ON "WaObjectStateEvent" ("targetWaMessageId", "actorWid", "occurredAt" DESC)
WHERE "eventKind" = 'POLL_VOTE';
