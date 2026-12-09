import { OutboxStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createPrivateDeliveryEstimate, type EstimateMember } from '../src/platform/outbox/privateDeliveryEstimate';
import {
  emptyPrivateMessageSafetyState,
  MemoryPrivateMessageSafetyStore,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  type PrivateMessageSafetyState
} from '../src/platform/transport/privateMessageSafety';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-03T22:00:00.000Z');
const cautious = PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES.cautious;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const chat = (n: number) => `35193000000${n}@s.whatsapp.net`;

function estimate(options: {
  wrote?: Array<[bindingId: string, chatId: string]>;
  queued?: Array<{ chatId: string; nextAttemptAt?: Date | null }>;
  states?: Record<string, PrivateMessageSafetyState>;
  members?: EstimateMember[];
  enabled?: boolean;
} = {}) {
  const store = new MemoryPrivateMessageSafetyStore();
  for (const [accountId, state] of Object.entries(options.states ?? {})) void store.update(accountId, () => ({ state, result: undefined }));
  const outboxFindMany = vi.fn(async () => (options.queued ?? []).map((row) => ({ nextAttemptAt: null, ...row })));
  const waFindMany = vi.fn(async (args: { where: { chatId: { in: string[] }; runtimeBindingId: { in: string[] } } }) => (options.wrote ?? [])
    .filter(([bindingId, chatId]) => args.where.chatId.in.includes(chatId) && args.where.runtimeBindingId.in.includes(bindingId))
    .map(([runtimeBindingId, chatId]) => ({ runtimeBindingId, chatId })));
  const read = createPrivateDeliveryEstimate({
    db: { outboxMessage: { findMany: outboxFindMany }, waMessage: { findMany: waFindMany } } as never,
    store,
    runtimeBindingId: 'bot',
    members: async () => options.members ?? [{ bindingId: 'bot', accountId: 'account-bot', policy: cautious }],
    enabledFor: async () => options.enabled ?? true,
    now: () => NOW
  });
  return { read, store, outboxFindMany };
}

describe('privateDeliveryEstimate', () => {
  it('people who wrote to the bot get only the spacing', async () => {
    const { read } = estimate({ wrote: [['bot', chat(1)], ['bot', chat(2)]] });
    const result = await read('scope-1', [{ chatId: chat(1) }, { chatId: chat(2) }]);
    expect(result.recipients).toEqual([
      { chatId: chat(1), contactedBot: true, deliveredBy: iso(0) },
      { chatId: chat(2), contactedBot: true, deliveredBy: iso(8_000) }
    ]);
    expect(result).toMatchObject({ neverContactedBot: 0, allDeliveredBy: iso(8_000), queuedAhead: 0, estimatedAt: iso(0), horizonEnd: iso(7 * DAY) });
  });

  it('people who never contacted the bot follow the new-person pace: on Cautious two 20 minutes apart, then one per 3 hours', async () => {
    const { read } = estimate();
    const result = await read('scope-1', [{ chatId: chat(1) }, { chatId: chat(2) }, { chatId: chat(3) }]);
    expect(result.recipients.map((entry) => [entry.contactedBot, entry.deliveredBy])).toEqual([
      [false, iso(0)], [false, iso(20 * MINUTE)], [false, iso(3 * HOUR)]
    ]);
    expect(result.neverContactedBot).toBe(3);
    expect(result.allDeliveredBy).toBe(iso(3 * HOUR));
  });

  it('messages already waiting on the bot go first', async () => {
    const { read } = estimate({ queued: [{ chatId: chat(9), nextAttemptAt: null }] });
    const result = await read('scope-1', [{ chatId: chat(1) }]);
    expect(result.queuedAhead).toBe(1);
    expect(result.recipients[0]!.deliveredBy).toBe(iso(20 * MINUTE));
  });

  it('several messages to one person follow their pace; to someone who never wrote only the first goes until they reply', async () => {
    // Cautious: 3 at once to one person, one per 12 s, and 8 s between any two (spacing and jitter).
    const contact = await estimate({ wrote: [['bot', chat(1)]] }).read('scope-1', [{ chatId: chat(1), messages: 4 }]);
    expect(contact.recipients[0]!.deliveredBy).toBe(iso(24_000));
    const stranger = await estimate().read('scope-1', [{ chatId: chat(1), messages: 2 }]);
    expect(stranger.recipients[0]!.deliveredBy).toBeNull();
  });

  it('beyond the horizon there is no time, and a running pause is reported', async () => {
    const state = { ...emptyPrivateMessageSafetyState(), pauseUntil: NOW + 2 * HOUR, strikes: { count: 1, lastAt: NOW } };
    const paused = await estimate({ states: { 'account-bot': state } }).read('scope-1', [{ chatId: chat(1) }]);
    expect(paused.pausedUntil).toBe(iso(2 * HOUR));
    expect(paused.recipients[0]!.deliveredBy).toBe(iso(2 * HOUR));

    const closed = estimate({ members: [{ bindingId: 'bot', accountId: 'account-bot', policy: { ...cautious, newPersonBurst: 0 } }] });
    const none = await closed.read('scope-1', [{ chatId: chat(1) }, { chatId: chat(2) }]);
    expect(none.recipients.map((entry) => entry.deliveredBy)).toEqual([null, null]);
    expect(none.allDeliveredBy).toBeNull();
  });

  it('a crew worker with room sends what the bot would hold', async () => {
    const members = [{ bindingId: 'bot', accountId: 'account-bot', policy: cautious }, { bindingId: 'worker', accountId: 'account-worker', policy: cautious }];
    const result = await estimate({ members }).read('scope-1', [{ chatId: chat(1) }, { chatId: chat(2) }, { chatId: chat(3) }]);
    // Two accounts, each with its own new-person pace: all three within one account's 20-minute gap.
    expect(result.allDeliveredBy).toBe(iso(20 * MINUTE));
  });

  it('changes nothing in the limits’ state', async () => {
    const { read, store } = estimate();
    await read('scope-1', [{ chatId: chat(1) }, { chatId: chat(2) }]);
    expect(store.snapshot('account-bot')).toEqual(emptyPrivateMessageSafetyState());
  });

  it('refuses a group chat, too many messages, and a scope where the plugin is off', async () => {
    const { read } = estimate();
    await expect(read('scope-1', [{ chatId: '120363000000000000@g.us' }])).rejects.toThrow(/not a private chat/u);
    await expect(read('scope-1', [{ chatId: chat(1), messages: 11 }])).rejects.toThrow(/1 to 10/u);
    await expect(estimate({ enabled: false }).read('scope-1', [{ chatId: chat(1) }])).rejects.toThrow(/not enabled/u);
  });

  it('reads only this bot’s waiting private messages', async () => {
    const { read, outboxFindMany } = estimate();
    await read('scope-1', [{ chatId: chat(1) }]);
    expect(outboxFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ runtimeBindingId: 'bot', status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] } })
    }));
  });
});
