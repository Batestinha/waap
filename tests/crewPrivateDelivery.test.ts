import { OutboxDeliveryClass, OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CrewPrivateDelivery } from '../src/platform/governance/crews/crewPrivateDelivery';
import { CREWS_SETTING_KEY } from '../src/platform/governance/crews/crewRegistry';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  markPrivateNewcomer,
  peekPrivateAudience,
  reservePrivateSend
} from '../src/platform/transport/privateMessageSafety';

const NOW = Date.parse('2026-11-30T20:00:00.000Z');
const GIZ = { bindingId: 'bot-wa-giz', accountId: 'acct-giz' };
const TB1 = { bindingId: 'bot-wa-tb1', accountId: 'acct-tb1' };
const policy = { ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY, newPersonBurst: 1 };
const EARLIER = NOW - 60 * 60_000;

function row(chatId: string, input: Partial<OutboxMessage> = {}): OutboxMessage {
  return { id: `o-${chatId}`, runtimeBindingId: GIZ.bindingId, dedupeKey: `plugin:p:s:${chatId}`, chatId, payloadJson: { kind: 'text', text: 'Olá' },
    deliveryClass: OutboxDeliveryClass.BACKGROUND, status: OutboxStatus.RETRYING, attempts: 1, nextAttemptAt: null, lastError: null,
    createdAt: new Date(NOW - 1000), sentAt: null, operatorRetrySafe: false, operatorPrincipalId: null, providerMessageId: null, ...input };
}

function setup(input: { duties?: string[]; workerState?: string; contactsOf?: Record<string, string[]> } = {}) {
  const store = new MemoryPrivateMessageSafetyStore();
  const crews = { version: 1, crews: [{ id: 'c1', employerBindingId: GIZ.bindingId, createdAt: '', createdBy: '',
    workers: [{ bindingId: TB1.bindingId, duties: input.duties ?? ['standby', 'privateMessages'], addedAt: '', addedBy: '' }] }] };
  const upserts: unknown[] = [];
  const db = {
    unitAuthority: { findUnique: async () => ({ crewId: 'c1' }) },
    crewRoster: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === CREWS_SETTING_KEY ? { valueJson: crews } : null) },
    runtimeBinding: { findMany: vi.fn(async () => [{ id: TB1.bindingId, whatsAppAccountId: TB1.accountId, whatsAppSession: { state: input.workerState ?? 'READY' } }]) },
    runtimeSetting: { findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_key: { key: string } } }) =>
      where.whatsAppAccountId_key.key === 'transport.privateMessageSafety' ? { valueJson: policy } : null),
      // No platform-wide rows: the traffic limits (read with each policy) stay at their defaults.
      findFirst: vi.fn(async () => null) },
    waMessage: { findFirst: vi.fn(async ({ where }: { where: { runtimeBindingId: string; chatId: string } }) =>
      (input.contactsOf?.[where.runtimeBindingId] ?? []).includes(where.chatId) ? { id: 'm' } : null) },
    outboxMessage: {
      upsert: vi.fn(async (args: { create: { dedupeKey: string } }) => { upserts.push(args); return { id: 'handoff-1', ...args.create }; }),
      findMany: vi.fn(async () => []), findUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn()
    }
  };
  const wakeWorker = vi.fn(async () => undefined);
  const crew = new CrewPrivateDelivery({ db: db as never, store, employer: GIZ, wakeWorker, now: () => NOW });
  return { crew, store, db, upserts, wakeWorker };
}

describe('private message reservations', () => {
  it('counts a send only when the limits allow it now', async () => {
    const store = new MemoryPrivateMessageSafetyStore();
    const reserve = (chatId: string) => reservePrivateSend({ store, accountId: 'a', chatId, isContact: false, now: NOW, policy });
    await expect(reserve('p1@lid')).resolves.toBe('first-contact');
    await expect(reserve('p2@lid')).resolves.toBeUndefined();
    expect(Object.keys(store.snapshot('a')?.unanswered ?? {})).toEqual(['p1@lid']);
    // Spacing still applies to contacts: right away it is a wait (nothing reserved), a moment later it goes.
    await expect(reservePrivateSend({ store, accountId: 'a', chatId: 'p2@lid', isContact: true, now: NOW, policy })).resolves.toBeUndefined();
    await expect(reservePrivateSend({ store, accountId: 'a', chatId: 'p2@lid', isContact: true, now: NOW + 60_000, policy })).resolves.toBe('contact');
  });

  it('seeds a newcomer on the reserving account and peeks without changing anything', async () => {
    const store = new MemoryPrivateMessageSafetyStore();
    await expect(peekPrivateAudience({ store, accountId: 'a', chatId: 'n@lid', isContact: false, now: NOW })).resolves.toBe('first-contact');
    await expect(reservePrivateSend({ store, accountId: 'a', chatId: 'n@lid', isContact: false, now: NOW, policy, newcomer: true })).resolves.toBe('newcomer');
    expect(store.snapshot('a')?.newcomers).toHaveProperty('n@lid');
  });
});

describe('CrewPrivateDelivery', () => {
  it('leaves people who talk to the employer with it', async () => {
    const { crew, upserts } = setup({ contactsOf: { [GIZ.bindingId]: ['p@lid'] } });
    await expect(crew.route(row('p@lid'), { unitId: 's', kind: 'text', text: 'Olá' })).resolves.toBeUndefined();
    expect(upserts).toEqual([]);
  });

  it('hands a first contact to the worker while the employer\'s new-person pace is used, under the worker\'s own pace', async () => {
    const { crew, store, upserts, wakeWorker } = setup();
    // The employer's one new person is taken; the next comes 90 minutes after it.
    await reservePrivateSend({ store, accountId: GIZ.accountId, chatId: 'earlier@lid', isContact: false, now: EARLIER, policy });
    expect(await crew.route(row('p@lid'), { kind: 'text', text: 'Olá' })).toBeUndefined();
    const route = await crew.route(row('p@lid'), { unitId: 's', kind: 'text', text: 'Olá', deliveryGuard: { pluginId: 'p', unitId: 's', input: {} } });
    expect(route).toEqual({ kind: 'worker', workerBindingId: TB1.bindingId, outboxId: 'handoff-1' });
    expect(upserts[0]).toMatchObject({ where: { dedupeKey: 'plugin:p:s:p@lid:crew' }, create: { runtimeBindingId: TB1.bindingId, chatId: 'p@lid',
      payloadJson: { kind: 'text', text: 'Olá', crewReservation: { bindingId: TB1.bindingId, employerBindingId: GIZ.bindingId } } } });
    expect((upserts[0] as { create: { payloadJson: Record<string, unknown> } }).create.payloadJson).not.toHaveProperty('deliveryGuard');
    expect(Object.keys(store.snapshot(TB1.accountId)?.unanswered ?? {})).toEqual(['p@lid']);
    expect(wakeWorker).toHaveBeenCalledWith(TB1.bindingId, 'handoff-1');
    // Nobody can take a new person now: the message stays with the employer and waits.
    await expect(crew.route(row('q@lid'), { unitId: 's', kind: 'text', text: 'Olá' })).resolves.toBeUndefined();
  });

  it('keeps a newcomer a newcomer on the worker', async () => {
    const { crew, store } = setup();
    await store.update(GIZ.accountId, (state) => ({ state: markPrivateNewcomer(state, 'n@lid', NOW, policy), result: undefined }));
    await reservePrivateSend({ store, accountId: GIZ.accountId, chatId: 'old@lid', isContact: false, now: EARLIER, policy, newcomer: true });
    await expect(crew.route(row('n@lid'), { unitId: 's', kind: 'text', text: 'Bem-vindo' })).resolves.toMatchObject({ kind: 'worker' });
    expect(store.snapshot(TB1.accountId)?.newcomers).toHaveProperty('n@lid');
    expect(Object.keys(store.snapshot(TB1.accountId)?.unanswered ?? {})).toEqual(['n@lid']);
  });

  it('keeps follow-ups on the same worker without a reply', async () => {
    const { crew, store, upserts } = setup();
    // The worker already wrote to p@lid, who hasn't replied; the employer has room for a new person.
    await reservePrivateSend({ store, accountId: TB1.accountId, chatId: 'p@lid', isContact: false, now: EARLIER, policy });
    await expect(crew.route(row('p@lid'), { unitId: 's', kind: 'text', text: 'Olá de novo' })).resolves.toMatchObject({kind:'worker',workerBindingId: TB1.bindingId});
    expect(upserts).toHaveLength(1);
    expect(store.snapshot(GIZ.accountId)?.unanswered ?? {}).toEqual({});
  });

  it('only spreads with ready workers that share private messages', async () => {
    for (const options of [{ duties: ['standby'] }, { workerState: 'DISCONNECTED' }]) {
      const { crew, store, upserts } = setup(options);
      await reservePrivateSend({ store, accountId: GIZ.accountId, chatId: 'earlier@lid', isContact: false, now: EARLIER, policy });
      await expect(crew.route(row('p@lid'), { unitId: 's', kind: 'text', text: 'Olá' })).resolves.toBeUndefined();
      expect(upserts).toEqual([]);
    }
  });

  it('spreads only background, unattached private texts', () => {
    expect(CrewPrivateDelivery.eligible(row('p@lid'), { kind: 'text' })).toBe(true);
    expect(CrewPrivateDelivery.eligible(row('g@g.us'), { kind: 'text' })).toBe(false);
    expect(CrewPrivateDelivery.eligible(row('p@lid'), { kind: 'text', messageSlot: { key: 'k' } })).toBe(false);
    expect(CrewPrivateDelivery.eligible(row('p@lid', { deliveryClass: OutboxDeliveryClass.INTERACTIVE }), { kind: 'text' })).toBe(false);
    expect(CrewPrivateDelivery.eligible(row('p@lid'), { kind: 'poll' })).toBe(false);
  });

  it('takes back only hand-offs the worker never picked up', async () => {
    const { crew, db } = setup();
    db.outboxMessage.findMany.mockResolvedValueOnce([{ id: 'h1', dedupeKey: 'plugin:p:s:a@lid:crew' }] as never);
    db.outboxMessage.findUnique.mockResolvedValueOnce({ id: 'orig-1' } as never);
    db.outboxMessage.updateMany.mockResolvedValueOnce({ count: 1 } as never);
    await expect(crew.reclaimStale()).resolves.toEqual(['orig-1']);
    expect(db.outboxMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: OutboxStatus.PENDING, attempts: 0 }) }));
    expect(db.outboxMessage.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'orig-1' }, data: expect.objectContaining({ status: OutboxStatus.RETRYING }) }));
  });
});
