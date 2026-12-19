CREATE INDEX CONCURRENTLY "WaMessage_binding_chat_stanza_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", (
  CASE WHEN "waMsgId" ~ '^(true|false)_[^_]+_[^_]+'
    THEN split_part("waMsgId", '_', 3) ELSE "waMsgId" END
), "fromMe");
