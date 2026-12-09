import type { Prisma, PrismaClient } from '@prisma/client';
import { PROFILES_V2_SETTING_KEY } from './unitResolver';

type SyncDb = Pick<PrismaClient, '$executeRaw' | '$transaction'>;

/**
 * Brings units up to date with today's Bot Profile links, the same way the release-B migration did: every profile
 * has a unit with its id, and every linked chat not yet in a unit joins the unit of its profile (communities first,
 * then the oldest link). Chats already in a unit stay where they are. Run when Bot Profiles v2 is switched on,
 * because until then nothing keeps UnitChat in step with the links.
 */
export async function syncLegacyUnits(db: Pick<PrismaClient, '$executeRaw'> | Prisma.TransactionClient): Promise<{ units: number; chats: number }> {
  const units = await db.$executeRaw`
    INSERT INTO "Unit" ("id", "kind", "name", "whatsAppAccountId", "rootChatId", "createdAt", "updatedAt")
    SELECT s."id",
           CASE WHEN s."kind" = 'GLOBAL' THEN 'ACCOUNT'::"UnitKind"
                WHEN s."memberCollection" THEN 'COMMUNITY'::"UnitKind"
                ELSE 'GROUP'::"UnitKind" END,
           s."name", s."whatsAppAccountId",
           CASE WHEN s."memberCollection" AND s."kind" <> 'GLOBAL' THEN (
             SELECT g."chatId" FROM "ScopeGroup" sg
             JOIN "GroupRegistry" g ON g."id" = sg."groupId"
             JOIN "GroupCommunityMetadata" m ON m."groupId" = g."id"
             WHERE sg."scopeId" = s."id" AND m."isCommunity" IS TRUE
             ORDER BY sg."directlyAttached" DESC, g."createdAt" LIMIT 1) END,
           s."createdAt", CURRENT_TIMESTAMP
    FROM "Scope" s
    ON CONFLICT ("id") DO NOTHING`;
  const chats = await db.$executeRaw`
    INSERT INTO "UnitChat" ("id", "unitId", "chatId", "origin", "derivedByPluginId", "createdAt", "updatedAt")
    SELECT md5('unit-chat:' || pick."chatId"), pick."unitId", pick."chatId",
           CASE WHEN u."kind" <> 'COMMUNITY' THEN 'DIRECT'::"UnitChatOrigin"
                WHEN pick."chatId" = u."rootChatId" THEN 'ROOT'::"UnitChatOrigin"
                WHEN pick."linkedParentChatId" IS NOT NULL AND pick."linkedParentChatId" = u."rootChatId" THEN 'GOVERNOR_DERIVED'::"UnitChatOrigin"
                ELSE 'GOVERNOR_ADOPTED'::"UnitChatOrigin" END,
           CASE WHEN u."kind" = 'COMMUNITY' AND pick."chatId" IS DISTINCT FROM u."rootChatId" THEN pick."derivedByPluginId" END,
           pick."linkedAt", CURRENT_TIMESTAMP
    FROM (
      SELECT DISTINCT ON (g."chatId") g."chatId", sg."scopeId" AS "unitId", m."linkedParentChatId",
             sg."derivedByPluginId", COALESCE(sg."derivedAt", g."createdAt") AS "linkedAt"
      FROM "ScopeGroup" sg
      JOIN "Scope" s ON s."id" = sg."scopeId" AND s."kind" <> 'GLOBAL'
      JOIN "GroupRegistry" g ON g."id" = sg."groupId"
      LEFT JOIN "GroupCommunityMetadata" m ON m."groupId" = g."id"
      ORDER BY g."chatId", s."memberCollection" DESC, s."createdAt", sg."id"
    ) pick
    JOIN "Unit" u ON u."id" = pick."unitId"
    ON CONFLICT ("chatId") DO NOTHING`;
  return { units, chats };
}

/** Switches Bot Profiles v2 on (after syncing units) or off, for every bot at once. */
export async function setProfilesV2(db: SyncDb, input: { enabled: boolean; actor: string; now?: Date }): Promise<{ units: number; chats: number }> {
  return db.$transaction(async (tx) => {
    const synced = input.enabled ? await syncLegacyUnits(tx) : { units: 0, chats: 0 };
    const valueJson = { enabled: input.enabled, since: (input.now ?? new Date()).toISOString(), by: input.actor };
    await tx.botSetting.upsert({
      where: { key: PROFILES_V2_SETTING_KEY },
      create: { key: PROFILES_V2_SETTING_KEY, valueJson, description: 'Bot Profiles v2: units own data, bots choose profiles per chat.' },
      update: { valueJson }
    });
    return synced;
  });
}
