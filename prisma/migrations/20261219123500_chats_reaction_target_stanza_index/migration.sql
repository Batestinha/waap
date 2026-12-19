CREATE INDEX CONCURRENTLY "WaMessageReaction_binding_target_stanza_idx"
ON "WaMessageReaction" ("runtimeBindingId", (
  CASE WHEN "targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+'
    THEN split_part("targetWaMsgId", '_', 3) ELSE "targetWaMsgId" END
), "reactedAt" DESC, "id" DESC);
