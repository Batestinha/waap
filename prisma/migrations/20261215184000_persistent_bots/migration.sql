BEGIN;
SET LOCAL lock_timeout='5s';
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

-- A legacy profile can contain an active community and former groups. Keep
-- its original voice and consent only when every serving link resolves to
-- one unit, the consent key still matches, and every record has one source.
-- Leave missing, multi-author and conflicting mappings unassigned for review.
CREATE TEMP TABLE voice_split ON COMMIT DROP AS
WITH serving AS (
 SELECT v.id voice, b.id bot, a."botIdentityId" sender, a."scopeId" profile, r.id binding,
   min(c."unitId") current_unit
 FROM "AssistantVoiceAssignment" a
 JOIN "AssistantScopePersonality" v ON v.id=a."voiceId" AND v."ownerBotId" IS NULL
   AND v."botIdentityId"=a."botIdentityId" AND v."scopeId"=a."scopeId"
 JOIN "WhatsAppAccount" w ON w."identityId"=a."botIdentityId"
 JOIN "Bot" b ON b."whatsAppAccountId"=w.id
 JOIN "RuntimeBinding" r ON r."whatsAppAccountId"=w.id
 JOIN "GroupRegistry" g ON g."runtimeBindingId"=r.id AND g."enrollmentStatus"='ENROLLED' AND NOT g."standsAside"
 JOIN "ScopeGroup" s ON s."groupId"=g.id AND s."scopeId"=a."scopeId"
 LEFT JOIN "UnitChat" c ON c."chatId"=g."chatId"
 WHERE (SELECT count(*) FROM "AssistantVoiceAssignment" x WHERE x."voiceId"=v.id)=1
 GROUP BY v.id,b.id,a."botIdentityId",a."scopeId",r.id
 HAVING count(DISTINCT c."unitId")=1 AND count(*)=count(c."unitId") AND min(c."unitId")=a."scopeId"
), verified AS (
 SELECT s.* FROM serving s
 WHERE NOT EXISTS (
   SELECT FROM "AssistantScopeEvidence" e
   LEFT JOIN "UnitChat" c ON c."chatId"=e."sourceChatId"
   LEFT JOIN "GroupRegistry" g ON g."chatId"=e."sourceChatId" AND g."runtimeBindingId"=s.binding
   LEFT JOIN "ScopeGroup" p ON p."groupId"=g.id AND p."scopeId"=s.profile
   WHERE e."profileId"=s.voice AND (e."sourceBotIdentityId" IS DISTINCT FROM s.sender
     OR e."sourceScopeId" IS DISTINCT FROM s.profile OR c."unitId" IS NULL OR p.id IS NULL
     OR (c."unitId"<>s.current_unit AND (g."enrollmentStatus"<>'LEFT' OR e."semanticCandidateId" IS NOT NULL))))
 AND NOT EXISTS (
   SELECT FROM "AssistantHumourCandidate" h LEFT JOIN "UnitChat" c ON c."chatId"=h."chatId"
   WHERE h."profileId"=s.voice AND (h."sourceBotIdentityId" IS DISTINCT FROM s.sender
     OR h."sourceScopeId" IS DISTINCT FROM s.profile OR c."unitId" IS DISTINCT FROM s.current_unit))
 AND EXISTS (
   SELECT FROM "AssistantScopeEvidence" e JOIN "UnitChat" c ON c."chatId"=e."sourceChatId"
   WHERE e."profileId"=s.voice AND c."unitId"<>s.current_unit)
), destinations AS (
 SELECT voice, bot, current_unit, current_unit unit FROM verified
 UNION
 SELECT v.voice, v.bot, v.current_unit, c."unitId" FROM verified v
 JOIN "AssistantScopeEvidence" e ON e."profileId"=v.voice
 JOIN "UnitChat" c ON c."chatId"=e."sourceChatId"
), conflicts AS (
 SELECT DISTINCT d.voice FROM destinations d
 WHERE EXISTS (SELECT FROM destinations other WHERE other.bot=d.bot AND other.unit=d.unit AND other.voice<>d.voice)
 OR EXISTS (SELECT FROM "AssistantScopePersonality" p WHERE p."ownerBotId"=d.bot AND p."unitId"=d.unit)
)
SELECT d.*, CASE WHEN d.unit=d.current_unit THEN d.voice ELSE gen_random_uuid()::text END target
FROM destinations d WHERE NOT EXISTS (SELECT FROM conflicts f WHERE f.voice=d.voice);

-- Preserve the original source fields for audit. No historical API keys,
-- configuration, conversation cursors, or consent flow to a departed group.
INSERT INTO "AssistantScopePersonality" (id,"ownerBotId","unitId",mode)
SELECT target,bot,unit,'PAUSED' FROM voice_split WHERE unit<>current_unit;
UPDATE "AssistantScopeEvidence" e SET "profileId"=s.target
FROM voice_split s JOIN "UnitChat" c ON c."unitId"=s.unit
WHERE e."profileId"=s.voice AND c."chatId"=e."sourceChatId" AND s.unit<>s.current_unit;
UPDATE "AssistantScopePersonality" v SET "ownerBotId"=s.bot, "unitId"=s.unit,
 generation=generation+1, summary='[]'::jsonb
FROM voice_split s WHERE v.id=s.voice AND s.unit=s.current_unit;

-- Recompute the same bounded rolling scores as refreshPersonalitySummary.
DO $$
DECLARE dest text;
BEGIN
 FOR dest IN SELECT target FROM voice_split LOOP
    WITH days AS (
      SELECT practice, "memberKey", "occurredAt"::date AS day,
        CASE WHEN practice LIKE 'humour|%' THEN max(weight) ELSE greatest(-3, least(3, sum(weight))) END AS score
      FROM "AssistantScopeEvidence" WHERE "profileId" = dest AND weight <> 0 GROUP BY 1,2,3
    ), recent AS (
      SELECT *, row_number() OVER (PARTITION BY practice, "memberKey" ORDER BY day DESC) AS position FROM days
    ), members AS (
      SELECT practice, "memberKey", greatest(-4, least(4, sum(score))) AS score FROM recent WHERE position <= 4 GROUP BY 1,2
    ), occasions AS (
      SELECT practice, count(DISTINCT day) FILTER (WHERE score > 0)::int AS days,
        (max(day) FILTER (WHERE score > 0) - min(day) FILTER (WHERE score > 0)) AS span FROM recent WHERE position <= 4 GROUP BY 1
    ), totals AS (
    SELECT m.practice, count(*) FILTER (WHERE m.score > 0)::int AS people, sum(m.score)::int AS score, o.days, coalesce(o.span, 0) AS span
    FROM members m JOIN occasions o USING (practice) GROUP BY m.practice, o.days, o.span
    HAVING m.practice NOT LIKE 'humour|reference|%' OR (count(*) FILTER (WHERE m.score > 0) >= 2 AND o.days >= 2)
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY CASE WHEN practice LIKE 'humour|reference|%' THEN 'reference'
        WHEN practice LIKE 'humour|subject|%' THEN 'subject' WHEN practice LIKE 'humour|%' THEN 'humour' ELSE 'ordinary' END
        ORDER BY score DESC, practice) AS rank FROM totals
    )
    UPDATE "AssistantScopePersonality" SET summary=coalesce((
      SELECT jsonb_agg(to_jsonb(r)-'rank' ORDER BY r.score DESC, r.practice)
      FROM ranked r WHERE rank <= CASE WHEN practice LIKE 'humour|reference|%' THEN 12 ELSE 40 END
    ),'[]'::jsonb) WHERE id=dest;
 END LOOP;
END $$;
COMMIT;
