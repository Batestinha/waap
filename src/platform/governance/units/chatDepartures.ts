import type { PrismaClient } from '@prisma/client';

export const GROUP_DISMANTLED_ACTION = 'group.dismantled';

export interface ChatDismantle {
  at: Date;
  bindingId: string | null;
  via: 'group' | 'community';
}

/** Each terminal record identifies the chat verified as dismantled. Membership and per-account departures are separate observations. */
export async function dismantledChats(db: Pick<PrismaClient, 'dismantledChat'>, chatIds: readonly string[]): Promise<Map<string, ChatDismantle>> {
  if (!chatIds.length) return new Map();
  const records = await db.dismantledChat.findMany({ where: { chatId: { in: [...chatIds] } },
    select: { chatId: true, runtimeBindingId: true, dismantledAt: true, via: true } });
  return new Map(records.map(row => [row.chatId, { at: row.dismantledAt, bindingId: row.runtimeBindingId,
    via: row.via === 'community' ? 'community' : 'group' }]));
}

type Observation = { enrollmentStatus: string; whatsAppDeparture?: string | null };
export function departureReason(row?: Observation) {
  if (row?.whatsAppDeparture === 'REMOVED') return 'removed' as const;
  if (row?.whatsAppDeparture === 'LEFT') return 'left' as const;
  if (row?.whatsAppDeparture || row?.enrollmentStatus === 'LEFT') return 'unknown' as const;
  return undefined;
}

export function chatLifecycle(rows: Observation[], dismantled: boolean) {
  if (dismantled) return 'Dismantled';
  if (rows.some(row => row.enrollmentStatus === 'ENROLLED' && !departureReason(row))) return 'Current';
  return rows.some(departureReason) ? 'Former' : 'Unverified';
}
