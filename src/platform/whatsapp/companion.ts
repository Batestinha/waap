import type { Prisma, PrismaClient, WhatsmeowCompanion } from '@prisma/client';

export interface CompanionBinding {
  routeKey: string;
  slot: number;
  accountId: string | null;
  sessionId: string | null;
}

export function desktopModel(slot: number): string {
  return `WABP Desktop ${String(slot).padStart(5, '0')}`;
}

// A slot list allows the same deployment configuration to stage individual accounts.
export function companionRoutingRequired(slot: number, mode = process.env.WABP_COMPANION_ROUTING): boolean {
  if (!mode || mode === 'report') return false;
  if (mode === 'enforce') return true;
  if (!/^slots:[1-9]\d{0,4}(?:,[1-9]\d{0,4})*$/.test(mode)) throw new Error('Invalid WABP companion routing mode.');
  const slots = mode.slice(6).split(',').map(Number);
  if (slots.some(value => value > 65535)) throw new Error('Invalid WABP companion routing slot.');
  return slots.includes(slot);
}

type CompanionStore = Pick<PrismaClient, 'whatsmeowCompanion' | '$transaction'>;

// Serializes new or transferred reservations only. Ordinary reconnects use the unique account index.
async function lockReservations(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1874934201, 1)`;
}

export async function reserveCompanion(db: CompanionStore, accountId: string | null, sessionId: string, phone?: string): Promise<WhatsmeowCompanion> {
  const where = accountId ? { accountId } : { sessionId };
  const existing = await db.whatsmeowCompanion.findUnique({ where });
  const targetNumber = phone?.replace(/\D/g, '') || null;
  if (targetNumber && !/^\d{6,15}$/.test(targetNumber)) throw new Error('Invalid companion pairing number.');
  if (existing) {
    if (!accountId && targetNumber && existing.targetNumber !== targetNumber) {
      if (existing.targetNumber) throw new Error('This pending companion is reserved for another phone.');
      await db.whatsmeowCompanion.updateMany({ where: { slot: existing.slot, sessionId, targetNumber: null }, data: { targetNumber } });
      const current = await db.whatsmeowCompanion.findUniqueOrThrow({ where });
      if (current.targetNumber !== targetNumber) throw new Error('The pending companion reservation changed.');
      return current;
    }
    return existing;
  }
  return db.$transaction(async tx => {
    await lockReservations(tx);
    const reserved = await tx.whatsmeowCompanion.findUnique({ where });
    if (reserved) {
      if (!accountId && targetNumber && reserved.targetNumber !== targetNumber) throw new Error('The pending companion reservation changed.');
      return reserved;
    }
    // Prefer appending. Scan for a released slot only if the catalogue has filled once.
    const max = await tx.whatsmeowCompanion.aggregate({ _max: { slot: true } });
    let slot = (max._max.slot ?? 0) + 1;
    if (slot > 65535) {
      const [free] = await tx.$queryRaw<Array<{ slot: number }>>`
        SELECT n AS slot FROM generate_series(1,65535) n
        WHERE NOT EXISTS (SELECT 1 FROM "WhatsmeowCompanion" c WHERE c.slot = n)
        ORDER BY n LIMIT 1`;
      if (!free) throw new Error('All Whatsmeow desktop profiles are reserved.');
      slot = free.slot;
    }
    return tx.whatsmeowCompanion.create({ data: { slot, targetNumber: accountId ? null : targetNumber, ...where } });
  });
}

// A provisional profile may be adopted only by the identity the linker has just authenticated.
export async function adoptCompanion(db: CompanionStore, sessionId: string, accountId: string, verifiedNumber: string | null): Promise<void> {
  if (!await db.whatsmeowCompanion.findUnique({ where: { sessionId }, select: { slot: true } })) return;
  await db.$transaction(async tx => {
    await lockReservations(tx);
    const pending = await tx.whatsmeowCompanion.findUnique({ where: { sessionId } });
    if (!pending) return;
    if (pending.targetNumber && pending.targetNumber !== verifiedNumber?.replace(/\D/g, '')) {
      throw new Error('The authenticated phone differs from this companion reservation.');
    }
    if (await tx.whatsmeowCompanion.findUnique({ where: { accountId } })) {
      throw new Error('This account already has a companion. Select its existing account to link it.');
    }
    const attached = await tx.whatsAppSession.updateMany({
      where: { id: sessionId, OR: [{ whatsAppAccountId: null }, { whatsAppAccountId: accountId }] }, data: { whatsAppAccountId: accountId }
    });
    if (attached.count !== 1) throw new Error('The linking session belongs to another account.');
    await tx.whatsmeowCompanion.update({ where: { slot: pending.slot }, data: { sessionId: null, accountId } });
  });
}
