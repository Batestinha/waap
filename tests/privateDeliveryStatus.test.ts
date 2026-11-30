import { OutboxStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { createPrivateDeliveryStatus } from '../src/platform/outbox/privateDeliveryStatus';

const at = (iso: string) => new Date(iso);

function status(rows: Array<{ dedupeKey: string; status: OutboxStatus; nextAttemptAt?: Date | null; sentAt?: Date | null; lastError?: string | null }>, enabled = true) {
  const findMany = vi.fn(async () => rows.map((row) => ({ nextAttemptAt: null, sentAt: null, lastError: null, ...row })));
  const read = createPrivateDeliveryStatus({
    db: { outboxMessage: { findMany } } as never, runtimeBindingId: 'runtime-1', pluginId: 'official.onboarding',
    enabledFor: async () => enabled
  });
  return { read, findMany };
}

const key = (k: string) => `plugin:official.onboarding:scope-1:${k}`;

describe('privateDeliveryStatus', () => {
  it('reports each of the plugin\'s own messages', async () => {
    const { read, findMany } = status([
      { dedupeKey: key('a'), status: OutboxStatus.SENT, sentAt: at('2026-09-01T10:00:00.000Z') },
      { dedupeKey: key('b'), status: OutboxStatus.RETRYING, nextAttemptAt: at('2026-09-01T14:20:00.000Z'), lastError: 'Private message held: newcomer limit' },
      { dedupeKey: key('c'), status: OutboxStatus.RETRYING, nextAttemptAt: at('2026-09-01T10:01:00.000Z'), lastError: 'socket closed' },
      { dedupeKey: key('d'), status: OutboxStatus.FAILED, lastError: 'Private message passed its deliver-by time while held; posted in the group as a mention instead.' },
      { dedupeKey: key('d') + ':deliver-by-fallback', status: OutboxStatus.SENT, sentAt: at('2026-09-01T18:00:05.000Z') },
      { dedupeKey: key('e'), status: OutboxStatus.FAILED, lastError: 'Private message passed its deliver-by time while held; dropped.' },
      { dedupeKey: key('f'), status: OutboxStatus.FAILED, lastError: 'not on WhatsApp' },
      { dedupeKey: key('g'), status: OutboxStatus.PENDING }
    ]);

    await expect(read('scope-1', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'a'])).resolves.toEqual([
      { idempotencyKey: 'a', state: 'sent', sentAt: '2026-09-01T10:00:00.000Z' },
      { idempotencyKey: 'b', state: 'held', nextAttemptAt: '2026-09-01T14:20:00.000Z' },
      { idempotencyKey: 'c', state: 'retrying', nextAttemptAt: '2026-09-01T10:01:00.000Z' },
      { idempotencyKey: 'd', state: 'fell-back', sentAt: '2026-09-01T18:00:05.000Z' },
      { idempotencyKey: 'e', state: 'expired' },
      { idempotencyKey: 'f', state: 'failed' },
      { idempotencyKey: 'g', state: 'queued' },
      { idempotencyKey: 'h', state: 'unknown' }
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [
      expect.objectContaining({ runtimeBindingId: 'runtime-1' }), expect.objectContaining({ dedupeKey: expect.anything() })
    ] } }));
  });

  it('follows a message the employer handed to a crew worker', async () => {
    const { read } = status([
      { dedupeKey: key('w'), status: OutboxStatus.SENT, lastError: 'Handed to crew worker bot-wa-tb1' },
      { dedupeKey: key('w') + ':crew', status: OutboxStatus.SENT, sentAt: at('2026-09-01T10:00:03.000Z') },
      { dedupeKey: key('x'), status: OutboxStatus.SENT, lastError: 'Handed to crew worker bot-wa-tb1' },
      { dedupeKey: key('x') + ':crew', status: OutboxStatus.RETRYING, nextAttemptAt: at('2026-09-01T11:00:00.000Z'), lastError: 'Private message held: spacing' },
      { dedupeKey: key('y'), status: OutboxStatus.SENT, lastError: 'Handed to crew worker bot-wa-tb1' }
    ]);
    await expect(read('scope-1', ['w', 'x', 'y'])).resolves.toEqual([
      { idempotencyKey: 'w', state: 'sent', sentAt: '2026-09-01T10:00:03.000Z' },
      { idempotencyKey: 'x', state: 'held', nextAttemptAt: '2026-09-01T11:00:00.000Z' },
      { idempotencyKey: 'y', state: 'queued' }
    ]);
  });

  it('reads nothing in a scope where the plugin is not enabled', async () => {
    const { read, findMany } = status([], false);
    await expect(read('scope-2', ['a'])).resolves.toEqual([{ idempotencyKey: 'a', state: 'unknown' }]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses more than 500 keys', async () => {
    const { read } = status([]);
    await expect(read('scope-1', Array.from({ length: 501 }, (_, i) => `k${i}`))).rejects.toThrow('at most 500');
  });
});
