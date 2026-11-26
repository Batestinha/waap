import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { TARGET_KEY, targetSchema } from './report';

export const LEASE_KEY = 'whatsappWeb.compatibility.lease.v1';
export const leaseSchema = z.object({ owner: z.string(), until: z.number() });
export const TEMPORARY_RUNTIME_KEY = 'whatsappWeb.compatibility.temporaryRuntime.v1';
export const temporaryRuntimeSchema = z.object({
  owner: z.string(), sessionId: z.string(), bindingId: z.string(), envFile: z.string()
});
export type TemporaryRuntime = z.infer<typeof temporaryRuntimeSchema>;

export async function monitorLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('wabp-web-compatibility', 0))`;
}

/** Commit ownership before launching. A replacement console can then finish an interrupted stop. */
export async function recordTemporaryStart(db: PrismaClient, runtime: TemporaryRuntime): Promise<void> {
  await db.$transaction(async tx => {
    await monitorLock(tx);
    const [lease, targets] = await Promise.all([
      tx.botSetting.findUnique({ where: { key: LEASE_KEY } }),
      tx.botSetting.findUnique({ where: { key: TARGET_KEY } })
    ]);
    const active = leaseSchema.safeParse(lease?.valueJson).data;
    const designated = targetSchema.array().parse(targets?.valueJson ?? [])
      .some(target => target.sessionId === runtime.sessionId && target.designated);
    if (!designated || active?.owner !== runtime.owner || active.until <= Date.now()) {
      throw new Error('The designated compatibility check is no longer active.');
    }
    await tx.botSetting.create({ data: { key: TEMPORARY_RUNTIME_KEY, valueJson: runtime } });
  });
}
