import { OutboxDeliveryClass, OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { redactAuditValue } from '../src/platform/audit';
import { I18nService } from '../src/platform/i18n';
import type { OutboxRetryResult, OutboxService } from '../src/platform/outbox/outboxService';
import { OpsService, type OutboxStatusRecord } from '../src/platform/operations';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('ops commands', () => {
  it('queries persisted outbox rows with deterministic ordering and safe summaries', async () => {
    const rows = [
      outboxRow({
        id: 'outbox-older',
        status: OutboxStatus.PENDING,
        chatId: 'chat-2@g.us',
        createdAt: new Date('2026-06-10T00:00:00.000Z'),
        payloadJson: { kind: 'poll', question: 'Should stay hidden?', options: ['a', 'b'] }
      }),
      outboxRow({
        id: 'outbox-newer',
        status: OutboxStatus.FAILED,
        chatId: 'chat-1@g.us',
        createdAt: new Date('2026-06-11T00:00:00.000Z'),
        lastError: 'qr=session-token'
      })
    ];
    const db = {
      outboxMessage: {
        findMany: vi.fn(async ({ where }: { where?: { status?: OutboxStatus } }) =>
          rows
            .filter((row) => !where?.status || row.status === where.status)
            .sort((left, right) =>
              right.createdAt.toISOString().localeCompare(left.createdAt.toISOString()) ||
              right.id.localeCompare(left.id)
            )
        ),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null)
      },
      groupRegistry: {
        findMany: vi.fn(async ({ where }: { where: { chatId: { in: string[] } } }) =>
          where.chatId.in.includes('chat-1@g.us')
            ? [{ chatId: 'chat-1@g.us', displayName: 'Ops Group' }]
            : []
        )
      }
    };
    const service = new OpsService(db as never, 'test-bot', 'test-binding');

    await expect(service.listOutbox({ limit: 10 })).resolves.toMatchObject([
      {
        id: 'outbox-newer',
        groupDisplayName: 'Ops Group',
        payload: { kind: 'text', textLength: 11 },
        lastError: '[redacted]'
      },
      {
        id: 'outbox-older',
        payload: { kind: 'poll', questionLength: 19, optionsCount: 2 }
      }
    ]);

    await expect(service.listOutbox({ status: OutboxStatus.PENDING, limit: 10 })).resolves.toMatchObject([
      { id: 'outbox-older', status: OutboxStatus.PENDING }
    ]);

    await expect(service.getOutbox('outbox-newer')).resolves.toMatchObject({
      id: 'outbox-newer',
      groupDisplayName: 'Ops Group'
    });
  });

  it('redacts qr-like and nested sensitive values', () => {
    expect(redactAuditValue({
      qrCode: 'scan-me',
      nested: [{ sessionCookie: 'cookie=value' }, { plain: 'ok' }]
    })).toEqual({
      qrCode: '[redacted]',
      nested: [{ sessionCookie: '[redacted]' }, { plain: 'ok' }]
    });
  });
});

function outboxRow(input: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    id: 'outbox-row-1',
    runtimeBindingId: 'test-binding',
    dedupeKey: 'dedupe-1',
    chatId: 'chat-1@g.us',
    payloadJson: { kind: 'text', text: 'hello there' },
    deliveryClass: OutboxDeliveryClass.BACKGROUND,
    status: OutboxStatus.FAILED,
    attempts: 2,
    nextAttemptAt: null,
    lastError: 'Bearer abc.def.ghi',
    createdAt: new Date('2026-06-11T00:00:00.000Z'),
    sentAt: null,
    operatorRetrySafe: false, operatorPrincipalId: null,
    providerMessageId: null,
    ...input
  };
}
