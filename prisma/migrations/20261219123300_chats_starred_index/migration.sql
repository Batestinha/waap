CREATE INDEX CONCURRENTLY "WaMessageStar_binding_observed_idx"
ON "WaMessageStar" ("runtimeBindingId", "observedAt" DESC, "chatId" DESC, "stanzaId" DESC, "fromMe" DESC)
WHERE "starred";
