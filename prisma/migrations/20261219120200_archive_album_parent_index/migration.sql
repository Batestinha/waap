-- Parent envelopes lack a search document. Look up only album rows by their provider stanza.
CREATE INDEX CONCURRENTLY "WaMessage_album_parent_stanza_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", (
  CASE WHEN split_part("waMsgId", '_', 2) = "chatId" AND "waMsgId" ~ '^(true|false)_[^_]+_[^_]+(_.+)?$'
    THEN split_part("waMsgId", '_', 3) ELSE "waMsgId" END
))
WHERE "messageType" = 'album' AND "archiveDisposition" = 'technical_hidden';
