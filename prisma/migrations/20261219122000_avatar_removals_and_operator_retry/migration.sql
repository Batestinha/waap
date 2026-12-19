ALTER TABLE "WaArchiveAvatar" ADD COLUMN "confirmedAbsent" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "OutboxMessage" ADD COLUMN "operatorRetrySafe" BOOLEAN NOT NULL DEFAULT false;
