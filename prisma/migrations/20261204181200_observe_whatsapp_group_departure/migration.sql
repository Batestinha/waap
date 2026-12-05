CREATE TYPE "WhatsAppGroupDeparture" AS ENUM ('LEFT', 'REMOVED', 'UNKNOWN');

ALTER TABLE "GroupRegistry"
  ADD COLUMN "whatsAppDeparture" "WhatsAppGroupDeparture",
  ADD COLUMN "membershipObservedAt" TIMESTAMP(3);
