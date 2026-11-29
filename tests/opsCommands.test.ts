import { OutboxDeliveryClass, OutboxStatus, type OutboxMessage } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { redactAuditValue } from '../src/platform/audit';
import { I18nService } from '../src/platform/i18n';
import type { OutboxRetryResult, OutboxService } from '../src/platform/outbox/outboxService';
import { registerOpsCommands, OpsService, type OutboxStatusRecord } from '../src/platform/operations';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('ops commands', () => {
  it('registers visible bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerOpsCommands(router, {} as never, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, new I18nService().translator('en')).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, new I18nService().translator('en')).join('\n');

    expect(adminHelp).toContain('/ops outbox [status] [limit] - List recent sanitized outbox records.');
    expect(adminHelp).toContain('/ops outbox-show outboxId - Show one sanitized outbox record in detail.');
    expect(adminHelp).toContain('/ops outbox-retry outboxId [CONFIRM] - Queue one failed outbox record for retry through the normal worker path. [dangerous]');
    expect(contactHelp).not.toContain('/ops outbox');
    expect(contactHelp).not.toContain('/ops outbox-show');
    expect(contactHelp).not.toContain('/ops outbox-retry');
  });

  it('does not execute ops handlers when central authorization denies access', async () => {
    const listOutbox = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerOpsCommands(router, { listOutbox } as unknown as OpsService, {} as never);

    await expect(route(router, '/ops outbox')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(listOutbox).not.toHaveBeenCalled();
  });

  it('lists bounded outbox rows, applies filters, and keeps payload content sanitized', async () => {
    const listOutbox = vi.fn(async () => [outboxRecord()]);
    const router = opsRouter({ listOutbox });

    await expect(route(router, '/ops outbox')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: expect.stringContaining('status=PENDING')
      }
    });
    expect(listOutbox).toHaveBeenLastCalledWith({ limit: 10 });

    await route(router, '/ops outbox failed 5');
    expect(listOutbox).toHaveBeenLastCalledWith({ status: OutboxStatus.FAILED, limit: 5 });

    await expect(route(router, '/ops outbox nonsense')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Unknown outbox status. Use one of PENDING|RETRYING|SENT|FAILED.'
      }
    });

    await expect(route(router, '/ops outbox pending 99')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Limit must be an integer between 1 and 25.'
      }
    });

    const result = await route(router, '/ops outbox');
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).toContain('kind=text');
    expect(result.response.text).toContain('textLength=11');
    expect(result.response.text).not.toContain('hello there');
    expect(result.response.text).not.toContain('Bearer abc.def.ghi');
    expect(result.response.text).toContain('[redacted]');
  });

  it('shows one sanitized outbox record and handles missing or unknown ids', async () => {
    const getOutbox = vi.fn(async (outboxId: string) =>
      outboxId === 'missing'
        ? null
        : outboxRecord({
            id: outboxId,
            status: OutboxStatus.RETRYING,
            payload: { kind: 'poll', questionLength: 23, optionsCount: 3 },
            lastError: '[redacted]'
          })
    );
    const router = opsRouter({ getOutbox });

    await expect(route(router, '/ops outbox-show')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /ops outbox-show outboxId' }
    });

    await expect(route(router, '/ops outbox-show missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Outbox record not found: missing' }
    });

    const result = await route(router, '/ops outbox-show outbox-1');
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).toContain('id=outbox-1');
    expect(result.response.text).toContain('kind=poll');
    expect(result.response.text).toContain('options=3');
    expect(result.response.text).toContain('[redacted]');
    expect(result.response.text).not.toContain('Top Secret Poll');
  });

  it('previews and retries failed outbox records while rejecting other statuses', async () => {
    const getOutbox = vi.fn(async (outboxId: string) => {
      if (outboxId === 'missing') {
        return null;
      }
      if (outboxId === 'pending') {
        return outboxRecord({ id: outboxId, status: OutboxStatus.PENDING });
      }
      if (outboxId === 'retrying') {
        return outboxRecord({ id: outboxId, status: OutboxStatus.RETRYING });
      }
      if (outboxId === 'sent') {
        return outboxRecord({ id: outboxId, status: OutboxStatus.SENT });
      }
      return outboxRecord({
        id: outboxId,
        status: OutboxStatus.FAILED,
        payload: { kind: 'poll', questionLength: 23, optionsCount: 3 },
        lastError: '[redacted]'
      });
    });
    const retryOutboxMessage = vi.fn(async (input: { id: string; actorIdentityId?: string }): Promise<OutboxRetryResult> => {
      if (input.id === 'pending') {
        return { kind: 'noop', reason: 'already-pending', outboxId: input.id, status: OutboxStatus.PENDING, attempts: 1 };
      }
      if (input.id === 'retrying') {
        return { kind: 'noop', reason: 'already-retrying', outboxId: input.id, status: OutboxStatus.RETRYING, attempts: 1 };
      }
      if (input.id === 'sent') {
        return { kind: 'noop', reason: 'already-sent', outboxId: input.id, status: OutboxStatus.SENT, attempts: 1 };
      }
      return {
        kind: 'updated',
        outboxId: input.id,
        previousStatus: OutboxStatus.FAILED,
        status: OutboxStatus.PENDING,
        attempts: 2,
        lastError: 'cookie=session'
      };
    });
    const router = opsRouter({ getOutbox }, { retryOutboxMessage });

    await expect(route(router, '/ops outbox-retry')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /ops outbox-retry outboxId [CONFIRM]' }
    });
    await expect(route(router, '/ops outbox-retry missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Outbox record not found: missing' }
    });

    const preview = await route(router, '/ops outbox-retry failed-1');
    if (preview.response?.kind !== 'text' || typeof preview.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(preview.response.text).toContain('FAILED outbox record is eligible for retry.');
    expect(preview.response.text).toContain('Repeat /ops outbox-retry failed-1 CONFIRM');
    expect(preview.response.text).not.toContain('Top Secret Poll');
    expect(retryOutboxMessage).not.toHaveBeenCalled();

    await expect(route(router, '/ops outbox-retry pending CONFIRM')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Outbox record pending is already pending.' }
    });
    await expect(route(router, '/ops outbox-retry retrying CONFIRM')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Outbox record retrying is already retrying.' }
    });
    await expect(route(router, '/ops outbox-retry sent CONFIRM')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Outbox record sent is already SENT and cannot be retried.' }
    });

    await expect(route(router, '/ops outbox-retry failed-1 CONFIRM')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Outbox retry queued for failed-1: FAILED -> PENDING, target=Ops Group(120363000000000000@g.us). The normal outbox worker will pick it up.'
      }
    });
    expect(retryOutboxMessage).toHaveBeenLastCalledWith({
      id: 'failed-1',
      actorIdentityId: 'identity:admin@c.us'
    });
  });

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

function opsRouter(overrides: Partial<OpsService>, outboxOverrides: Partial<OutboxService> = {}): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerOpsCommands(router, {
    listOutbox: vi.fn(async () => []),
    getOutbox: vi.fn(async () => null),
    ...overrides
  } as unknown as OpsService, {
    retryOutboxMessage: vi.fn(async (): Promise<OutboxRetryResult> => ({
      kind: 'not-found',
      id: 'missing'
    })),
    ...outboxOverrides
  } as unknown as OutboxService);
  return router;
}

async function route(router: CommandRouter, body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: privateMessage(body),
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor('admin@c.us')
  });
}

function privateMessage(body = ''): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'admin@c.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-11T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function outboxRecord(input: Partial<OutboxStatusRecord> = {}): OutboxStatusRecord {
  return {
    id: input.id ?? 'outbox-1',
    chatId: input.chatId ?? '120363000000000000@g.us',
    groupDisplayName: input.groupDisplayName ?? 'Ops Group',
    status: input.status ?? OutboxStatus.PENDING,
    attempts: input.attempts ?? 1,
    createdAt: input.createdAt ?? new Date('2026-06-11T10:00:00.000Z'),
    sentAt: input.sentAt ?? null,
    payload: input.payload ?? { kind: 'text', textLength: 11 },
    lastError: input.lastError ?? '[redacted]'
  };
}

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
    operatorPrincipalId: null,
    providerMessageId: null,
    ...input
  };
}
