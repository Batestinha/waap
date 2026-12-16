BEGIN;
-- Fail before modifying any record. Never invent a sender or choose a crew owner.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Bot" WHERE "whatsAppAccountId" IS NULL) THEN
    RAISE EXCEPTION 'Assign a verified account to each existing bot before upgrading';
  END IF;
  IF EXISTS (
    WITH crews AS (
      SELECT jsonb_array_elements("valueJson"->'crews') c FROM "BotSetting" WHERE key='runtime.crews.v1'
    ), members AS (
      SELECT c->>'employerBindingId' AS binding FROM crews UNION ALL
      SELECT w->>'bindingId' FROM crews, jsonb_array_elements(c->'workers') w
    )
    SELECT 1 FROM members LEFT JOIN "RuntimeBinding" r ON r.id=members.binding
    LEFT JOIN "Bot" b ON b."whatsAppAccountId"=r."whatsAppAccountId"
    GROUP BY binding HAVING count(b.id) <> 1 OR count(*) <> 1
  ) THEN
    RAISE EXCEPTION 'Reconcile unassigned or duplicate crew members before upgrading';
  END IF;
END $$;
-- DropForeignKey
ALTER TABLE "Bot" DROP CONSTRAINT "Bot_whatsAppAccountId_fkey";

-- AlterTable
ALTER TABLE "Bot" ALTER COLUMN "whatsAppAccountId" SET NOT NULL;

-- AlterTable
ALTER TABLE "BotRoute" ADD COLUMN     "inheritedCrewId" TEXT;

-- AlterTable
ALTER TABLE "WhatsAppAccount" ADD COLUMN     "retiredAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "GroupRegistry" ADD COLUMN     "enabledByCrew" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "inheritedCrewId" TEXT;

-- CreateTable
CREATE TABLE "BotAssignmentOverride" (
    "botId" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,

    CONSTRAINT "BotAssignmentOverride_pkey" PRIMARY KEY ("botId","surface","targetId")
);

-- CreateTable
CREATE TABLE "CrewProfileRule" (
    "crewId" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "ordinarySelfPlugins" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "CrewProfileRule_pkey" PRIMARY KEY ("crewId","surface","targetId","profileId")
);

-- CreateTable
CREATE TABLE "AccountRestriction" (
    "accountId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "enforcementType" TEXT,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL,

    CONSTRAINT "AccountRestriction_pkey" PRIMARY KEY ("accountId","kind")
);

-- CreateIndex
CREATE INDEX "CrewProfileRule_profileId_idx" ON "CrewProfileRule"("profileId");

-- AddForeignKey
ALTER TABLE "Bot" ADD CONSTRAINT "Bot_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotAssignmentOverride" ADD CONSTRAINT "BotAssignmentOverride_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrewProfileRule" ADD CONSTRAINT "CrewProfileRule_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Scope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountRestriction" ADD CONSTRAINT "AccountRestriction_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "WhatsAppAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Legacy writers include upserts keyed by phone or WID. They cannot change a tombstone.
CREATE FUNCTION protect_retired_sender() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."retiredAt" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW."retiredAt" IS NOT NULL)
    THEN RAISE EXCEPTION 'Restore this retired WhatsApp account before using it'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retired_sender_guard BEFORE UPDATE OR DELETE ON "WhatsAppAccount"
  FOR EACH ROW EXECUTE FUNCTION protect_retired_sender();

CREATE FUNCTION prevent_retired_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "WhatsAppAccount" WHERE id=NEW."whatsAppAccountId" AND "retiredAt" IS NOT NULL)
    THEN RAISE EXCEPTION 'This WhatsApp account is retired'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER retired_runtime_guard BEFORE INSERT OR UPDATE OF "desiredRunning","whatsAppAccountId" ON "RuntimeBinding"
  FOR EACH ROW WHEN (NEW."desiredRunning") EXECUTE FUNCTION prevent_retired_binding();
CREATE TRIGGER retired_bot_guard BEFORE INSERT OR UPDATE OF "whatsAppAccountId" ON "Bot"
  FOR EACH ROW EXECUTE FUNCTION prevent_retired_binding();
COMMIT;
