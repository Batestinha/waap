-- AlterEnum
ALTER TYPE "UnitKind" ADD VALUE 'PERSONAL';

-- DropForeignKey
ALTER TABLE "Scope" DROP CONSTRAINT "Scope_whatsAppAccountId_fkey";

-- DropForeignKey
ALTER TABLE "Unit" DROP CONSTRAINT "Unit_whatsAppAccountId_fkey";

-- AlterTable
ALTER TABLE "Scope" ALTER COLUMN "whatsAppAccountId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Unit" ADD COLUMN     "ownerBotId" TEXT;

-- AlterTable
ALTER TABLE "AssistantScopePersonality" ADD COLUMN     "ownerBotId" TEXT,
ADD COLUMN     "unitId" TEXT;

-- CreateTable
CREATE TABLE "Bot" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "avatar" TEXT,
    "whatsAppAccountId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotAccountChange" (
    "id" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "fromAccountId" TEXT,
    "toAccountId" TEXT,
    "actor" TEXT NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotAccountChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotRoute" (
    "botId" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "ordinarySelfPlugins" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "BotRoute_pkey" PRIMARY KEY ("botId","surface")
);

-- CreateTable
CREATE TABLE "BotPluginRecord" (
    "botId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "pluginId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotPluginRecord_pkey" PRIMARY KEY ("botId","unitId","pluginId","key")
);

-- CreateIndex
CREATE UNIQUE INDEX "Bot_whatsAppAccountId_key" ON "Bot"("whatsAppAccountId");

-- CreateIndex
CREATE INDEX "BotAccountChange_botId_changedAt_idx" ON "BotAccountChange"("botId", "changedAt");

-- CreateIndex
CREATE INDEX "BotRoute_profileId_idx" ON "BotRoute"("profileId");

-- CreateIndex
CREATE INDEX "Unit_ownerBotId_kind_idx" ON "Unit"("ownerBotId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantScopePersonality_ownerBotId_unitId_key" ON "AssistantScopePersonality"("ownerBotId", "unitId");

-- AddForeignKey
ALTER TABLE "Bot" ADD CONSTRAINT "Bot_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotAccountChange" ADD CONSTRAINT "BotAccountChange_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotRoute" ADD CONSTRAINT "BotRoute_botId_fkey" FOREIGN KEY ("botId") REFERENCES "Bot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotRoute" ADD CONSTRAINT "BotRoute_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Scope"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scope" ADD CONSTRAINT "Scope_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Unit" ADD CONSTRAINT "Unit_ownerBotId_fkey" FOREIGN KEY ("ownerBotId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Unit" ADD CONSTRAINT "Unit_whatsAppAccountId_fkey" FOREIGN KEY ("whatsAppAccountId") REFERENCES "WhatsAppAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantScopePersonality" ADD CONSTRAINT "AssistantScopePersonality_ownerBotId_fkey" FOREIGN KEY ("ownerBotId") REFERENCES "Bot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantScopePersonality" ADD CONSTRAINT "AssistantScopePersonality_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "Unit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "AssistantScopePersonality" ADD CONSTRAINT "voice_complete_owner"
  CHECK (("ownerBotId" IS NULL) = ("unitId" IS NULL));
ALTER TABLE "BotRoute" ADD CONSTRAINT "bot_surface"
  CHECK (surface IN ('bot','self','public_pm') AND (surface='self' OR cardinality("ordinarySelfPlugins")=0));

-- Archive-only senders are not runnable bots.
INSERT INTO "Bot" (id, name, "whatsAppAccountId", "updatedAt")
SELECT gen_random_uuid()::text, coalesce(nullif(trim(a."displayName"),''),nullif(trim(r."displayName"),''),'Bot'), a.id, now()
FROM "RuntimeBinding" r JOIN "WhatsAppAccount" a ON a.id=r."whatsAppAccountId"
JOIN "WhatsAppSession" session ON session.id=r."whatsAppSessionId" AND session.role <> 'ARCHIVE_ONLY';
INSERT INTO "BotAccountChange" (id,"botId","toAccountId",actor)
SELECT gen_random_uuid()::text,id,"whatsAppAccountId",'domain-migration' FROM "Bot";
UPDATE "Unit" u SET "ownerBotId"=b.id FROM "Bot" b
WHERE u.kind='ACCOUNT' AND u."whatsAppAccountId"=b."whatsAppAccountId";
INSERT INTO "Unit" (id,kind,name,"ownerBotId","whatsAppAccountId","updatedAt")
SELECT gen_random_uuid()::text,'ACCOUNT',name,id,"whatsAppAccountId",now()
FROM "Bot" b WHERE NOT EXISTS (SELECT FROM "Unit" u WHERE u."ownerBotId"=b.id AND u.kind='ACCOUNT');

-- Adopt unambiguous single-source learning in place, keeping the old keys for rollback.
-- Refuse shared sources, split profiles, mixed evidence and collisions between old profiles.
WITH origins AS (
  SELECT a."voiceId" AS voice, a."botIdentityId" AS sender, a."scopeId" AS profile
  FROM "AssistantVoiceAssignment" a WHERE a."voiceId" IS NOT NULL
  UNION ALL
  SELECT p.id,p."botIdentityId",p."scopeId" FROM "AssistantScopePersonality" p
  WHERE p."botIdentityId" IS NOT NULL AND p."scopeId" IS NOT NULL
    AND NOT EXISTS (SELECT FROM "AssistantVoiceAssignment" a WHERE a."botIdentityId"=p."botIdentityId" AND a."scopeId"=p."scopeId")
), candidates AS (
  SELECT o.voice, b.id AS bot, min(c."unitId") AS unit
  FROM origins o
  JOIN "WhatsAppAccount" a ON a."identityId"=o.sender
  JOIN "Bot" b ON b."whatsAppAccountId"=a.id
  JOIN "RuntimeBinding" r ON r."whatsAppAccountId"=a.id
  JOIN "GroupRegistry" g ON g."runtimeBindingId"=r.id
  JOIN "ScopeGroup" s ON s."groupId"=g.id AND s."scopeId"=o.profile
  LEFT JOIN "UnitChat" c ON c."chatId"=g."chatId"
  WHERE (SELECT count(*) FROM origins x WHERE x.voice=o.voice)=1
  GROUP BY o.voice,b.id,o.sender,o.profile
  HAVING count(DISTINCT c."unitId")=1 AND count(c."unitId")=count(*)
    AND NOT EXISTS (SELECT FROM "AssistantScopeEvidence" e LEFT JOIN "UnitChat" ec ON ec."chatId"=e."sourceChatId"
      WHERE e."profileId"=o.voice AND (e."sourceBotIdentityId" IS DISTINCT FROM o.sender OR e."sourceScopeId" IS DISTINCT FROM o.profile
        OR ec."unitId" IS DISTINCT FROM min(c."unitId")))
    AND NOT EXISTS (SELECT FROM "AssistantHumourCandidate" h LEFT JOIN "UnitChat" hc ON hc."chatId"=h."chatId"
      WHERE h."profileId"=o.voice AND (h."sourceBotIdentityId" IS DISTINCT FROM o.sender OR h."sourceScopeId" IS DISTINCT FROM o.profile
        OR hc."unitId" IS DISTINCT FROM min(c."unitId")))
)
UPDATE "AssistantScopePersonality" v SET "ownerBotId"=c.bot,"unitId"=c.unit
FROM candidates c WHERE c.voice=v.id AND (SELECT count(*) FROM candidates d WHERE d.bot=c.bot AND d.unit=c.unit)=1;
