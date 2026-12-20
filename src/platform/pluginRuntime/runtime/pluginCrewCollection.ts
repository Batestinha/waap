import { serving } from '../../governance/units/authority';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { PluginCrewCollection } from '../../../../packages/plugin-sdk/src/data-store';
import { CREWS_SETTING_KEY, crewRoleOf, readCrews } from '../../governance/crews/crewRegistry';

export function pluginCrewCollection(db: PrismaClient, bindingId: string, pluginId: string,
  enabled: (unitId: string) => Promise<boolean>): PluginCrewCollection {
  async function within<T>(unitId: string, operation: (tx: Prisma.TransactionClient, crewId: string) => Promise<T>) {
    if (!await enabled(unitId)) throw new Error('The plugin is disabled in this context.');
    return db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${CREWS_SETTING_KEY}))`;
      const pool = tx.unitAuthority && await serving(tx, unitId);
      if (pool) {
        if (!pool.members.some(m => m.bindingId === bindingId)) throw new Error('This bot no longer serves the unit.');
        return operation(tx, 'unit/' + unitId);
      }
      const role = crewRoleOf(await readCrews(tx), bindingId);
      return operation(tx, role?.crew.id ?? 'solo/' + bindingId);
    });
  }
  const receipt = { where: { bindingId }, select: { revision: true, status: true } };
  const display = (row: Prisma.PluginCrewItemGetPayload<{ include: { receipts: { select: { revision: true; status: true } } } }>) => ({
    id: row.id, key: row.key, value: row.value, revision: row.revision, sourceBindingId: row.sourceBindingId,
    own: row.sourceBindingId === bindingId, deleted: row.deleted, receipt: row.receipts[0] ?? null
  });
  return {
    get: (unitId, key) => within(unitId, async (tx, crewId) => {
      const row = await tx.pluginCrewItem.findUnique({ where: { pluginId_crewId_key: { pluginId, crewId, key } }, include: { receipts: receipt } });
      return row ? display(row) : undefined;
    }),
    page: (unitId, after) => within(unitId, async (tx, crewId) => {
      const rows = await tx.pluginCrewItem.findMany({ where: { pluginId, crewId, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' }, take: 100, include: { receipts: receipt } });
      return rows.map(display);
    }),
    put: (unitId, key, raw, expectedRevision, deleted = false) => within(unitId, async (tx, crewId) => {
      if (!key || key.length > 300 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('Invalid collection key or revision.');
      const json = JSON.stringify(raw);
      if (!json || Buffer.byteLength(json) > 16_384 || raw === null) throw new Error('Collection entries require a value of at most 16 KiB.');
      const value = JSON.parse(json) as Prisma.InputJsonValue;
      const identity = { pluginId, crewId, key };
      if (!expectedRevision) return (await tx.pluginCrewItem.createMany({ data: [{ ...identity, sourceBindingId: bindingId, sourceUnitId: unitId, deleted, value }], skipDuplicates: true })).count === 1;
      return (await tx.pluginCrewItem.updateMany({ where: { ...identity, revision: expectedRevision },
        data: { value, deleted, sourceBindingId: bindingId, sourceUnitId: unitId, revision: { increment: 1 } } })).count === 1;
    }),
    acknowledge: (unitId, itemId, revision, status) => within(unitId, async (tx, crewId) => {
      if (!['confirmed', 'preserved', 'retry'].includes(status)) throw new Error('Invalid collection receipt.');
      const item = await tx.pluginCrewItem.findFirst({ where: { id: itemId, pluginId, crewId, revision }, select: { id: true } });
      if (!item) return;
      await acknowledgeCrewItem(tx, bindingId, itemId, revision, status);
    })
  };
}

export async function acknowledgeCrewItem(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, bindingId: string, itemId: string, revision: number, status: string) {
  await tx.$executeRaw`INSERT INTO "PluginCrewReceipt" ("itemId","bindingId",revision,status,"updatedAt")
    VALUES (${itemId},${bindingId},${revision},${status},CURRENT_TIMESTAMP)
    ON CONFLICT ("itemId","bindingId") DO UPDATE SET revision=EXCLUDED.revision,status=EXCLUDED.status,"updatedAt"=CURRENT_TIMESTAMP
    WHERE "PluginCrewReceipt".revision < EXCLUDED.revision OR
      ("PluginCrewReceipt".revision = EXCLUDED.revision AND ("PluginCrewReceipt".status IS DISTINCT FROM EXCLUDED.status
        OR (EXCLUDED.status='retry' AND "PluginCrewReceipt"."updatedAt" < now() - interval '10 minutes')))`;
}
