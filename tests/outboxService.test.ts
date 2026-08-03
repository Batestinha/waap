import { OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { OutboxService } from '../src/platform/outbox/outboxService';
import type { TransportAdapter } from '../src/platform/transport/transportTypes';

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
    const service = new OutboxService(db as never, undefined as never, 'runtime-1');

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(db.outboxMessage.findMany).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      },
      orderBy: { createdAt: 'asc' },
      take: 25
    });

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
    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello', {});
    expect(update).toHaveBeenCalledWith({
      where: { id: row.id },
      data: { status: OutboxStatus.SENT, sentAt: expect.any(Date), lastError: null }
    });
  });

  it('audits the previous send failure when a retry succeeds', async () => {
    const row = outboxRow({
      status: OutboxStatus.RETRYING,
      attempts: 2,
      lastError: 'failed to send message node: websocket not connected'
    });
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never, audit as never, 'runtime-1');

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(audit.record).toHaveBeenCalledWith({
      action: 'outbox.sent_after_retry',
      targetJson: {
        outboxId: row.id,
        chatId: row.chatId,
        attempts: 3
      },
      metadataJson: {
        lastError: 'failed to send message node: websocket not connected'
      }
    });
  });

  it('counts sendable rows for the current runtime binding', async () => {
    const db = {
      outboxMessage: {
        count: vi.fn(async () => 2)
      }
    };
    const service = new OutboxService(db as never, undefined as never, 'runtime-1');

    await expect(service.countSendable()).resolves.toBe(2);

    expect(db.outboxMessage.count).toHaveBeenCalledWith({
      where: {
        runtimeBindingId: 'runtime-1',
        status: { in: [OutboxStatus.PENDING, OutboxStatus.RETRYING] }
      }
    });
  });

  it('preserves quoted message ids for queued text payloads', async () => {
    const row = outboxRow({
      chatId: 'group@g.us',
      payloadJson: {
        kind: 'text',
        text: 'hello',
        quotePolicy: {
          mode: 'required',
          messageId: 'quoted-1',
          sourceChatId: 'group@g.us',
          reason: 'same-group-command-response'
        },
        quotedMessageId: 'quoted-1'
      }
    });
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello', {
      quotePolicy: {
        mode: 'required',
        messageId: 'quoted-1',
        sourceChatId: 'group@g.us',
        reason: 'same-group-command-response'
      },
      quotedMessageId: 'quoted-1'
    });
  });

  it('preserves the stable provider idempotency key for queued text retries', async () => {
    const row = outboxRow({
      status: OutboxStatus.RETRYING,
      attempts: 1,
      payloadJson: {
        kind: 'text',
        text: 'hello',
        idempotencyKey: 'piwigo-gallery:announcement:announcement-1:file:0'
      }
    });
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello', {
      idempotencyKey: 'piwigo-gallery:announcement:announcement-1:file:0'
    });
  });

  it('passes private delivery fallback metadata for queued text payloads', async () => {
    const fallback = {
      chatId: 'group@g.us',
      mentionedWids: ['351928338869@c.us']
    };
    const row = outboxRow({
      payloadJson: { kind: 'text', text: 'hello', privateDeliveryFallback: fallback }
    });
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(transport.sendText).toHaveBeenCalledWith(row.chatId, 'hello', {
      privateDeliveryFallback: fallback
    });
  });

  it('sends queued poll payloads with poll config', async () => {
    const row = outboxRow({
      payloadJson: {
        kind: 'poll',
        question: 'Lunch?',
        options: ['Tacos', 'Pizza'],
        allowMultipleAnswers: true
      }
    });
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(transport.sendPoll).toHaveBeenCalledWith(row.chatId, 'Lunch?', ['Tacos', 'Pizza'], {
      allowMultipleAnswers: true
    });
  });

  it('sends queued scheduled event payloads with date instances', async () => {
    const row = outboxRow({
      payloadJson: {
        kind: 'scheduled-event',
        event: {
          title: 'Town hall',
          startsAt: '2026-07-01T18:00:00.000Z',
          timezone: 'Europe/Lisbon'
        }
      }
    });
    const db = {
      outboxMessage: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => row)
      }
    };
    const transport = transportMock();
    const service = new OutboxService(db as never);

    await expect(service.sendPending(transport)).resolves.toBe(1);

    expect(transport.sendScheduledEvent).toHaveBeenCalledWith(row.chatId, {
      title: 'Town hall',
      startsAt: new Date('2026-07-01T18:00:00.000Z'),
      timezone: 'Europe/Lisbon'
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

  it('moves one FAILED row back to PENDING and audits the retry request', async () => {
    const row = outboxRow({
      id: 'outbox-failed',
      status: OutboxStatus.FAILED,
      attempts: 5,
      lastError: 'cookie=session-secret'
    });
    const audit = { record: vi.fn(async () => undefined) };
    const db = {
      outboxMessage: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === row.id ? row : null),
        updateMany: vi.fn(async () => ({ count: 1 }))
      },
      waIdentity: {
        findUnique: vi.fn(async () => ({ id: 'identity-admin' }))
      }
    };
    const service = new OutboxService(db as never, audit as never);

    await expect(service.retryOutboxMessage({ id: row.id, actorWid: 'admin@c.us' })).resolves.toEqual({
      kind: 'updated',
      outboxId: row.id,
      previousStatus: OutboxStatus.FAILED,
      status: OutboxStatus.PENDING,
      attempts: 5,
      lastError: 'cookie=session-secret'
    });
    expect(db.outboxMessage.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        status: OutboxStatus.FAILED
      },
      data: {
        status: OutboxStatus.PENDING
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      action: 'ops.outbox.retry',
      targetJson: expect.objectContaining({
        outboxId: row.id,
        previousStatus: OutboxStatus.FAILED,
        newStatus: OutboxStatus.PENDING,
        attempts: 5
      }),
      metadataJson: { lastError: 'cookie=session-secret' }
    }));
  });

  it('keeps retry idempotent and rejects PENDING, RETRYING, SENT, or missing rows', async () => {
    const pending = outboxRow({ id: 'pending', status: OutboxStatus.PENDING });
    const retrying = outboxRow({ id: 'retrying', status: OutboxStatus.RETRYING });
    const sent = outboxRow({ id: 'sent', status: OutboxStatus.SENT, sentAt: new Date('2026-06-10T01:00:00.000Z') });
    const db = {
      outboxMessage: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          switch (where.id) {
            case 'pending':
              return pending;
            case 'retrying':
              return retrying;
            case 'sent':
              return sent;
            default:
              return null;
          }
        }),
        updateMany: vi.fn(async () => ({ count: 0 }))
      }
    };
    const audit = { record: vi.fn(async () => undefined) };
    const service = new OutboxService(db as never, audit as never);

    await expect(service.retryOutboxMessage({ id: 'missing' })).resolves.toEqual({
      kind: 'not-found',
      id: 'missing'
    });
    await expect(service.retryOutboxMessage({ id: 'pending' })).resolves.toEqual({
      kind: 'noop',
      reason: 'already-pending',
      outboxId: 'pending',
      status: OutboxStatus.PENDING,
      attempts: 0
    });
    await expect(service.retryOutboxMessage({ id: 'retrying' })).resolves.toEqual({
      kind: 'noop',
      reason: 'already-retrying',
      outboxId: 'retrying',
      status: OutboxStatus.RETRYING,
      attempts: 0
    });
    await expect(service.retryOutboxMessage({ id: 'sent' })).resolves.toEqual({
      kind: 'noop',
      reason: 'already-sent',
      outboxId: 'sent',
      status: OutboxStatus.SENT,
      attempts: 0
    });
    expect(db.outboxMessage.updateMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

function outboxRow(input: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    id: 'outbox-1',
    runtimeBindingId: 'test-binding',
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
    sendText: vi.fn(async () => ({ messageId: 'message-1' })),
    sendPoll: vi.fn(async () => ({ messageId: 'poll-1' })),
    sendScheduledEvent: vi.fn(async () => ({ messageId: 'event-1' }))
  } as unknown as TransportAdapter;
}
