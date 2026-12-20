import { Prisma, type PrismaClient } from '@prisma/client';
import type { PluginManifest } from '../manifest';

const onboarding = 'official.onboarding';
const adminIds = ['official.admin-assistant', 'official.community-admin'];
/** The service keeps its name from before the rename. */
const rulesService = 'official.community-admin.rules.v1';
const key = 'host.onboarding-rules.v1';

/** Preserve the Bot Profile overrides before a scrubbed Onboarding config can be saved. */
export async function migrateMemberRules(db: PrismaClient, account: string, manifests: readonly PluginManifest[]) {
  const writer = manifests.find(m => m.pluginId === onboarding);
  const provider = manifests.find(m => adminIds.includes(m.pluginId));
  const reader = provider?.services?.some(s => s.serviceId === rulesService);
  const admin = provider?.pluginId ?? adminIds[0]!;
  if ((!writer && !reader) || writer?.commands.includes('/rules')) return;
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key + ':' + account}, 0))`;
    const rows = await tx.$queryRaw<Array<{ profileId: string; unitId: string; text: string }>>`
      SELECT p."botProfileId" AS "profileId", u."unitId", p."configJson"#>>'{rules,text}' AS text FROM "PluginInstance" p JOIN "BotProfile" s ON s.id=p."botProfileId"
      JOIN "UnitProfile" u ON u."profileId"=s.id AND NOT u.retired
      WHERE s."whatsAppAccountId"=${account} AND p."pluginId"=${onboarding} AND jsonb_typeof(p."configJson"#>'{rules,text}')='string' FOR UPDATE OF p`;
    for (const row of rows) {
      const receiptKey = key + ":" + row.profileId;
      await tx.pluginDataRecord.upsert({ where: { pluginId_unitId_key: { pluginId: admin, unitId: row.unitId, key: receiptKey } },
        create: { pluginId: admin, unitId: row.unitId, key: receiptKey, valueJson: { profileId: row.profileId, text: row.text, pending: true } },
        update: { valueJson: { profileId: row.profileId, text: row.text, pending: true } } });
      await tx.$executeRaw`UPDATE "PluginInstance" SET "configJson"="configJson"-'rules', "updatedAt"=now()
        WHERE "pluginId"=${onboarding} AND "botProfileId"=${row.profileId}`;
    }
    if (!reader) return;
    const pending = await tx.$queryRaw<Array<{ id: string; profileId: string; text: string }>>`
      SELECT r.id, s.id AS "profileId", r."valueJson"->>'text' AS text
      FROM "PluginDataRecord" r JOIN "UnitProfile" u ON u."unitId"=r."unitId" AND NOT u.retired
      JOIN "BotProfile" s ON s.id=u."profileId" AND s.id=coalesce(r."valueJson"->>'profileId',r."unitId")
      WHERE s."whatsAppAccountId"=${account} AND r."pluginId"=${admin} AND (r.key=${key} OR r.key=${key} || ':' || s.id)
        AND r."valueJson"->'pending'='true'::jsonb FOR UPDATE OF r`;
    for (const receipt of pending) {
      const { text } = receipt;
      const book = text.trim() ? [{ id: 'onboarding', text, checks: [] }] : [];
      const value = JSON.stringify({ rulebook: book });
      await tx.$executeRaw`INSERT INTO "PluginInstance" (id,"pluginId","botProfileId","configJson","updatedAt")
        VALUES (gen_random_uuid()::text,${admin},${receipt.profileId},${value}::jsonb,now())
        ON CONFLICT ("pluginId","botProfileId") DO UPDATE SET "configJson"="PluginInstance"."configJson" ||
          CASE WHEN "PluginInstance"."configJson" ? 'rulebook' THEN jsonb_build_object('legacyRulesForReview',${text}::text)
               ELSE EXCLUDED."configJson" END, "updatedAt"=now()
          WHERE "PluginInstance"."configJson"->'rulebook' IS DISTINCT FROM EXCLUDED."configJson"->'rulebook'`;
      await tx.pluginDataRecord.update({ where: { id: receipt.id }, data: { valueJson: { text, pending: false } } });
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 120_000 });
}
