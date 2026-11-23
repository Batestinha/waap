import type { PrismaClient } from '@prisma/client';

/** Only the calling plugin's private text deliveries on this runtime are visible. */
export function pluginTextReceipt(db: PrismaClient, runtimeBindingId: string, pluginId: string) {
  return async (scopeId: string, key: string) => {
    const row = await db.outboxMessage.findUnique({
      where: { dedupeKey: `plugin:${pluginId}:${scopeId}:${key}` },
      select: { status: true, runtimeBindingId: true }
    });
    return row?.runtimeBindingId === runtimeBindingId ? row.status : 'MISSING' as const;
  };
}
