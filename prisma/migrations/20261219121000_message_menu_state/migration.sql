ALTER TABLE "WaMessage" ADD COLUMN "archivePinExpiresAt" TIMESTAMP(3);

CREATE TABLE "WaMessageStar" (
    "runtimeBindingId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "stanzaId" TEXT NOT NULL,
    "fromMe" BOOLEAN NOT NULL,
    "starred" BOOLEAN NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WaMessageStar_pkey" PRIMARY KEY ("runtimeBindingId", "chatId", "stanzaId", "fromMe"),
    CONSTRAINT "WaMessageStar_runtimeBindingId_fkey" FOREIGN KEY ("runtimeBindingId")
        REFERENCES "RuntimeBinding"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
