import type { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { graphRead, type CloudFlowAction, type CloudFlowBinding } from './cloudFlows';

const digits = z.string().regex(/^[0-9]{6,15}$/);
const instant = z
  .string()
  .regex(/^[0-9]{1,12}$/)
  .transform((s) => Number(s) * 1000);
const identifier = (s: string) => createHash('sha256').update(s).digest('hex');
const inbound = z.object({ from: digits, timestamp: instant, type: z.string() });
const status = z.object({
  recipient_id: digits,
  timestamp: instant,
  status: z.enum(['sent', 'delivered', 'read']),
  conversation: z.object({
    expiration_timestamp: instant,
    origin: z.object({ type: z.literal('referral_conversion') })
  })
});
const envelope = z.object({
  object: z.literal('whatsapp_business_account'),
  entry: z.array(
    z.object({ id: z.string(), changes: z.array(z.object({ field: z.string(), value: z.unknown() })) })
  )
});
const body = z.object({
  metadata: z.object({ phone_number_id: z.string() }),
  messages: z.array(z.unknown()).optional(),
  statuses: z.array(z.unknown()).optional()
});
const hour = 3600000;
export function signedCloudWindows(raw: Buffer, b: CloudFlowBinding, now = Date.now()) {
  const values = envelope.safeParse(JSON.parse(raw.toString('utf8')));
  const result = new Map<string, { serviceUntil: number; freeUntil: number }>();
  if (!values.success) return result;
  const extend = (recipient: string, kind: 'serviceUntil' | 'freeUntil', until: number) => {
    if (until <= now || !b.recipients.includes(recipient)) return;
    const windows = result.get(recipient) ?? { serviceUntil: 0, freeUntil: 0 };
    windows[kind] = Math.max(windows[kind], until);
    result.set(recipient, windows);
  };
  for (const entry of values.data.entry) {
    if (entry.id !== b.wabaId) continue;
    for (const change of entry.changes) {
      const v = body.safeParse(change.value);
      if (change.field !== 'messages' || !v.success || v.data.metadata.phone_number_id !== b.phoneNumberId)
        continue;
      for (const row of v.data.messages ?? []) {
        const m = inbound.safeParse(row);
        if (m.success && m.data.timestamp <= now && !['system', 'unknown'].includes(m.data.type))
          extend(m.data.from, 'serviceUntil', m.data.timestamp + 24 * hour);
      }
      for (const row of v.data.statuses ?? []) {
        const s = status.safeParse(row);
        if (
          s.success &&
          s.data.timestamp <= now &&
          s.data.conversation.expiration_timestamp <= s.data.timestamp + 7 * 24 * hour
        )
          extend(s.data.recipient_id, 'freeUntil', s.data.conversation.expiration_timestamp);
      }
    }
  }
  return result;
}
export async function saveCloudWindows(db: PrismaClient, b: CloudFlowBinding, raw: Buffer) {
  for (const [recipient, windows] of signedCloudWindows(raw, b)) {
    const key = {
      runtimeBindingId: b.runtimeBindingId,
      phoneNumberId: b.phoneNumberId,
      wabaId: b.wabaId,
      recipientHash: identifier(recipient)
    };
    await db.whatsAppCloudWindow.upsert({
      where: { runtimeBindingId_phoneNumberId_wabaId_recipientHash: key },
      create: key,
      update: {}
    });
    for (const col of ['serviceUntil', 'freeUntil'] as const) {
      if (!windows[col]) continue;
      const until = new Date(windows[col]);
      await db.whatsAppCloudWindow.updateMany({
        where: { ...key, OR: [{ [col]: null }, { [col]: { lt: until } }] },
        data: { [col]: until }
      });
    }
  }
}
export async function requireFreeCloudDelivery(
  db: PrismaClient,
  b: CloudFlowBinding,
  a: Extract<CloudFlowAction, { recipient: string }>
) {
  const key = {
    runtimeBindingId: b.runtimeBindingId,
    phoneNumberId: b.phoneNumberId,
    wabaId: b.wabaId,
    recipientHash: identifier(a.recipient)
  };
  const window = await db.whatsAppCloudWindow.findUnique({
    where: { runtimeBindingId_phoneNumberId_wabaId_recipientHash: key }
  });
  const now = new Date();
  const fail = (message: string) => {
    throw Object.assign(new Error(message), { statusCode: 409 });
  };
  if (a.kind === 'send' && (!window?.serviceUntil || window.serviceUntil <= now))
    return fail('A verified open customer service window is required for this Flow.');
  const serviceOpen = Boolean(window?.serviceUntil && window.serviceUntil > now);
  if (!serviceOpen) {
    // The limit counts unique recipients across the whole business portfolio.
    // A counter for this one WABP number cannot establish remaining capacity.
    const phone = await graphRead(
      b,
      b.phoneNumberId + '?fields=id,whatsapp_business_manager_messaging_limit'
    );
    if (phone.id !== b.phoneNumberId || phone.whatsapp_business_manager_messaging_limit !== 'TIER_UNLIMITED')
      return fail(
        'Meta has not confirmed remaining portfolio messaging capacity outside the customer service window.'
      );
  }
  if (window?.freeUntil && window.freeUntil > new Date())
    return Math.min(window.freeUntil.getTime(), serviceOpen ? window.serviceUntil!.getTime() : Infinity);
  if (a.kind === 'send') {
    const policy = await graphRead(b, b.wabaId + '?fields=id,service_pricing_policy');
    if (
      policy.id === b.wabaId &&
      policy.service_pricing_policy === 'PAID_EXEMPT' &&
      window!.serviceUntil! > new Date()
    )
      return window!.serviceUntil!.getTime();
  }
  // Meta shares the monthly allowance across all senders on a number. Past
  // free delivery receipts cannot prove there is still allowance at dispatch.
  return fail('Meta has not confirmed free delivery for this recipient. No message was sent.');
}
