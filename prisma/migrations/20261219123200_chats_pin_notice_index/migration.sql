CREATE INDEX CONCURRENTLY "WaMessage_chat_pin_notice_idx"
ON "WaMessage" ("runtimeBindingId", "chatId", "timestamp" DESC, "id" DESC)
WHERE "messageType" = 'pin_in_chat' AND "archivePinExpiresAt" IS NOT NULL;
