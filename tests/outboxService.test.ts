import { OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { OutboxService } from '../src/outbox/outboxService';
import type { TransportAdapter } from '../src/wa/transportTypes';

describe('OutboxService', () => {
  it('claims a pending row before sending it', async () => {
    const row = outboxRow();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const update = vi.fn(async () => row);
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany,
        update
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        status: OutboxStatus.PENDING,
        attempts: 0
      },
      data: {
        status: OutboxStatus.RETRYING,
        attempts: { increment: 1 }
      }
    });
    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello');
    expect(update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: { status: OutboxStatus.SENT, sentAt: expect.any(Date), lastError: null }
    });
  });

  it('skips a row when another worker already claimed it', async () => {
    const row = outboxRow();
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 0 })),
        update: vi.fn()
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(0);

    expect(transport.sendText).not.toHaveBeenCalled();
    expect(db.outboxMessage.update).not.toHaveBeenCalled();
  });
});

function outboxRow(input: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    id: 'outbox-1',
    dedupeKey: 'dedupe-1',
    chatId: 'chat@c.us',
    payloadJson: { kind: 'text', text: 'hello' },
    status: OutboxStatus.PENDING,
    attempts: 0,
    lastError: null,
    createdAt: new Date('2026-06-10T00:00:00.000Z'),
    sentAt: null,
    ...input
  };
}

function transportMock(): TransportAdapter {
  return {
    sendText: vi.fn(async () => ({ messageId: 'message-1' }))
  } as unknown as TransportAdapter;
}
