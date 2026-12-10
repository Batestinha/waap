import { Prisma, type PrismaClient } from '@prisma/client';
import type { PaceClass } from './pace';

/** Interactive and background messages share account pace. Classify queued private work using real inbound history. */
export function queuedMessageCounts(db: Pick<PrismaClient, '$queryRaw'>, interactiveOnly = false) {
  type Counts = { groupMessage: number; privateKnown: number; privateNew: number };
  const recent = new Map<string, { until: number; counts: Promise<Counts> }>();
  return async (accountId: string, kind: PaceClass): Promise<number> => {
    if (kind !== 'groupMessage' && kind !== 'privateKnown' && kind !== 'privateNew') return 0;
    const now = Date.now();
    let entry = recent.get(accountId);
    if (!entry || entry.until <= now) {
      const counts = db.$queryRaw<Counts[]>(Prisma.sql`
        SELECT count(*) FILTER (WHERE q.g)::int AS "groupMessage",
          count(*) FILTER (WHERE NOT q.g AND q.known)::int AS "privateKnown",
          count(*) FILTER (WHERE NOT q.g AND NOT q.known)::int AS "privateNew"
        FROM (
          SELECT o."chatId" LIKE '%@g.us' AS g, EXISTS (
            SELECT 1 FROM "WaMessage" m WHERE m."runtimeBindingId"=o."runtimeBindingId"
              AND m."chatId"=o."chatId" AND NOT m."fromMe" AND m."archiveDisposition"='user_content'
          ) AS known
          FROM "OutboxMessage" o JOIN "RuntimeBinding" b ON b.id=o."runtimeBindingId"
          WHERE b."whatsAppAccountId"=${accountId} AND o.status IN ('PENDING','RETRYING')
          AND (${!interactiveOnly} OR o."deliveryClass"='INTERACTIVE')
          AND (o."chatId" LIKE '%@g.us' OR o."chatId" LIKE '%@s.whatsapp.net' OR o."chatId" LIKE '%@lid' OR o."chatId" LIKE '%@c.us')
        ) q`).then(rows => rows[0]!);
      entry = { until: now + 2_000, counts };
      recent.set(accountId, entry);
      void counts.catch(() => { if (recent.get(accountId)?.counts === counts) recent.delete(accountId); });
    }
    const counts = await entry.counts;
    return kind === 'privateKnown' ? counts.privateKnown + counts.privateNew : counts[kind];
  };
}
