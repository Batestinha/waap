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

const HELD_LEASE_TTL_MS = 3 * 60_000;
const HELD_LEASE_RENEW_MS = 60_000;

/**
 * Runs `work` while holding the compatibility lease, so the monitor starts no journey meanwhile
 * (e.g. on a profile that sits on its QR or is mid-link). `held: false` when another holder has
 * it. The lease is renewed while `work` runs and expires on its own if this process dies.
 */
export async function withCompatibilityLease<T>(db: PrismaClient, owner: string, work: () => Promise<T>): Promise<{ held: true; value: T } | { held: false }> {
  const write = (tx: Prisma.TransactionClient) => {
    const value = { owner, until: Date.now() + HELD_LEASE_TTL_MS };
    return tx.botSetting.upsert({ where: { key: LEASE_KEY }, create: { key: LEASE_KEY, valueJson: value }, update: { valueJson: value } });
  };
  const claimed = await db.$transaction(async tx => {
    await monitorLock(tx);
    const active = leaseSchema.safeParse((await tx.botSetting.findUnique({ where: { key: LEASE_KEY } }))?.valueJson);
    if (active.success && active.data.owner !== owner && active.data.until > Date.now()) return false;
    await write(tx);
    return true;
  });
  if (!claimed) return { held: false };
  const heartbeat = setInterval(() => {
    void db.$transaction(async tx => {
      await monitorLock(tx);
      const lease = leaseSchema.safeParse((await tx.botSetting.findUnique({ where: { key: LEASE_KEY } }))?.valueJson);
      if (lease.data?.owner === owner) await write(tx);
    }).catch(() => undefined);
  }, HELD_LEASE_RENEW_MS);
  heartbeat.unref();
  try {
    return { held: true, value: await work() };
  } finally {
    clearInterval(heartbeat);
    await db.botSetting.deleteMany({ where: { key: LEASE_KEY, valueJson: { path: ['owner'], equals: owner } } }).catch(() => undefined);
  }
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
