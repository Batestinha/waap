import { Prisma, type PrismaClient } from '@prisma/client';
import type { PluginManifest } from '../manifest';

const onboarding = 'official.onboarding';
const adminIds = ['official.admin-assistant', 'official.community-admin'];
/** The service keeps its name from before the rename. */
const rulesService = 'official.community-admin.rules.v1';
const key = 'host.onboarding-rules.v1';

/** Preserve the raw scope overrides before a scrubbed Onboarding config can be saved. */
export async function migrateMemberRules(db: PrismaClient, account: string, manifests: readonly PluginManifest[]) {
  const writer = manifests.find(m => m.pluginId === onboarding);
  const provider = manifests.find(m => adminIds.includes(m.pluginId));
  const reader = provider?.services?.some(s => s.serviceId === rulesService);
  const admin = provider?.pluginId ?? adminIds[0]!;
  if ((!writer && !reader) || writer?.commands.includes('/rules')) return;
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key + ':' + account}, 0))`;
    const rows = await tx.$queryRaw<Array<{ unitId: string; text: string }>>`
      SELECT p."unitId", p."configJson"#>>'{rules,text}' AS text FROM "PluginInstance" p JOIN "Scope" s ON s.id=p."unitId"
      WHERE s."whatsAppAccountId"=${account} AND p."pluginId"=${onboarding} AND jsonb_typeof(p."configJson"#>'{rules,text}')='string' FOR UPDATE OF p`;
    for (const row of rows) {
      await tx.pluginDataRecord.upsert({ where: { pluginId_unitId_key: { pluginId: admin, unitId: row.unitId, key } },
        create: { pluginId: admin, unitId: row.unitId, key, valueJson: { text: row.text, pending: true } },
        update: { valueJson: { text: row.text, pending: true } } });
      await tx.$executeRaw`UPDATE "PluginInstance" SET "configJson"="configJson"-'rules', "updatedAt"=now()
        WHERE "pluginId"=${onboarding} AND "unitId"=${row.unitId}`;
    }
    if (!reader) return;
    const pending = await tx.$queryRaw<Array<{ id: string; unitId: string; text: string }>>`
      SELECT r.id, r."unitId", r."valueJson"->>'text' AS text
      FROM "PluginDataRecord" r JOIN "Scope" s ON s.id=r."unitId"
      WHERE s."whatsAppAccountId"=${account} AND r."pluginId"=${admin} AND r.key=${key}
        AND r."valueJson"->'pending'='true'::jsonb FOR UPDATE OF r`;
    for (const receipt of pending) {
      const { text } = receipt;
      const book = text.trim() ? [{ id: 'onboarding', text, checks: [] }] : [];
      const value = JSON.stringify({ rulebook: book });
      await tx.$executeRaw`INSERT INTO "PluginInstance" (id,"pluginId","unitId","configJson","updatedAt")
        VALUES (gen_random_uuid()::text,${admin},${receipt.unitId},${value}::jsonb,now())
        ON CONFLICT ("pluginId","unitId") DO UPDATE SET "configJson"="PluginInstance"."configJson" ||
          CASE WHEN "PluginInstance"."configJson" ? 'rulebook' THEN jsonb_build_object('legacyRulesForReview',${text}::text)
               ELSE EXCLUDED."configJson" END, "updatedAt"=now()
          WHERE "PluginInstance"."configJson"->'rulebook' IS DISTINCT FROM EXCLUDED."configJson"->'rulebook'`;
      await tx.pluginDataRecord.update({ where: { id: receipt.id }, data: { valueJson: { text, pending: false } } });
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 120_000 });
}
