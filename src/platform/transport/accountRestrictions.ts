import type { AccountRestriction, PrismaClient } from '@prisma/client';

export type RestrictionNotice = {
  kind: 'warning' | 'linked' | 'temporary' | 'ban' | 'reachout' | 'cooldown' | 'first-contact';
  active: boolean;
  source: 'primary' | 'whatsmeow' | 'WAAP';
  endsAt?: number | undefined;
  observedAt?: number | undefined;
  enforcementType?: string | undefined;
};

export function blockingRestriction(rows: Pick<AccountRestriction, 'kind' | 'active' | 'endsAt'>[], now = Date.now()) {
  return rows.filter(r => ['linked', 'temporary', 'ban'].includes(r.kind) && r.active && (!r.endsAt || +r.endsAt > now))
    .sort((a,b) => (b.endsAt?.getTime() ?? Infinity) - (a.endsAt?.getTime() ?? Infinity))[0];
}

type Db = Pick<PrismaClient, 'accountRestriction'>;
export async function observeRestriction(db: Db, accountId: string, notice: RestrictionNotice) {
  const { kind, source, active } = notice;
  const observedAt = new Date(notice.observedAt ?? Date.now());
  const endsAt = notice.endsAt ? new Date(notice.endsAt) : null;
  const enforcementType = notice.enforcementType ?? null;
  const key = { accountId, kind };
  const data = { active, observedAt, endsAt, source, enforcementType };
  // Sidecar inventories may be replayed. A stale notice cannot reinstate a cleared hold.
  const current = await db.accountRestriction.findUnique({ where: { accountId_kind: key } });
  if (current && current.observedAt >= observedAt) return;
  if (!current) await db.accountRestriction.createMany({ data: [{ ...key, ...data }], skipDuplicates: true });
  await db.accountRestriction.updateMany({ where: { ...key, observedAt: { lt: observedAt } }, data });
}

export async function automationHold(db: Pick<PrismaClient, 'whatsAppAccount'>, id: string, now = Date.now()) {
  const account = await db.whatsAppAccount.findUniqueOrThrow({ where: { id }, select: {
    bot: { select: { id: true } }, retiredAt: true, restrictions: { where: { kind: { in: ['linked','temporary','ban'] } } },
    runtimeBinding: { select: { whatsAppSession: { select: { state: true } } } }
  } });
  if (account.retiredAt) throw new Error('This sender has been retired.');
  if (!account.bot) return new Date(now + 300_000);
  const hold = blockingRestriction(account.restrictions, now);
  if (hold) return hold.endsAt ?? new Date(now + 300_000);
  // A timer cannot restore a lost companion session.
  if (account.restrictions.length && account.runtimeBinding?.whatsAppSession.state !== 'READY') return new Date(now + 300_000);
  return null;
}
