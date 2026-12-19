CREATE INDEX CONCURRENTLY "WaMessageReply_targetStanza_idx" ON "WaMessageReply" ((
    CASE WHEN "targetWaMsgId" ~ '^(true|false)_[^_]+_[^_]+'
        THEN split_part("targetWaMsgId", '_', 3) ELSE "targetWaMsgId" END
));
