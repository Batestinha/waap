CREATE INDEX CONCURRENTLY "WaMessage_album_items_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", "albumParentStanzaId")
WHERE "albumParentStanzaId" IS NOT NULL;
