import { describe, expect, it, vi } from 'vitest';
import { AuditService, redactAuditValue, registerAuditCommands, type AuditEventRecord } from '../src/platform/audit';
import { I18nService } from '../src/platform/i18n';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('audit commands', () => {
  it('registers private audit help entries only for eligible audit readers', () => {
    const router = new CommandRouter();
    registerAuditCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, new I18nService().translator('en')).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, new I18nService().translator('en')).join('\n');

    expect(adminHelp).toContain('/audit recent [action] [limit] - Show recent sanitized audit events.');
    expect(adminHelp).toContain('/audit search action [since=YYYY-MM-DD] [until=YYYY-MM-DD] [actor=@user|wid] [target=value] [limit=N] - Search sanitized audit events with bounded filters.');
    expect(adminHelp).toContain('/audit show auditId - Show one sanitized audit event in detail.');
    expect(contactHelp).not.toContain('/audit recent');
    expect(contactHelp).not.toContain('/audit search');
    expect(contactHelp).not.toContain('/audit show');
  });

  it('does not execute audit handlers when central authorization denies access', async () => {
    const listRecentAuditEvents = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerAuditCommands(router, { listRecentAuditEvents } as unknown as AuditService);

    await expect(route(router, '/audit recent')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(listRecentAuditEvents).not.toHaveBeenCalled();
  });

  it('formats recent audit rows, handles limits, and keeps payloads sanitized', async () => {
    const listRecentAuditEvents = vi.fn(async () => [auditEvent()]);
    const router = auditRouter({ listRecentAuditEvents });

    await expect(route(router, '/audit recent')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: expect.stringContaining('action=permission.override.allowed')
      }
    });
    expect(listRecentAuditEvents).toHaveBeenLastCalledWith({ limit: 10 });

    await route(router, '/audit recent permission. 5');
    expect(listRecentAuditEvents).toHaveBeenLastCalledWith({ action: 'permission.', limit: 5 });

    await expect(route(router, '/audit recent permission. 99')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Limit must be an integer between 1 and 25.' }
    });

    const result = await route(router, '/audit recent');
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).not.toContain('secret-token');
    expect(result.response.text).toContain('[redacted]');
  });

  it('formats search queries with bounded filters and validates usage', async () => {
    const searchAuditEvents = vi.fn(async () => [auditEvent({ id: 'audit-2' })]);
    const router = auditRouter({ searchAuditEvents });

    await expect(route(router, '/audit search')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Usage: /audit search action [since=YYYY-MM-DD] [until=YYYY-MM-DD] [actor=@user|wid] [target=value] [limit=N]'
      }
    });

    await expect(route(router, '/audit search permission. since=2026-13-01')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Invalid since date: 2026-13-01. Use YYYY-MM-DD.' }
    });

    await expect(route(router, '/audit search permission. bogus')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Invalid filter bogus. Use since=YYYY-MM-DD, until=YYYY-MM-DD, actor=@user|wid, target=value, or limit=N.'
      }
    });

    await route(router, '/audit search permission. since=2026-06-01 until=2026-06-11 actor=@owner target=plugin limit=7', ['owner@c.us']);
    expect(searchAuditEvents).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'permission.',
      actorWid: 'owner@c.us',
      target: 'plugin',
      limit: 7
    }));
  });

  it('shows one sanitized audit event and handles missing or unknown ids', async () => {
    const getAuditEvent = vi.fn(async (auditId: string) =>
      auditId === 'missing'
        ? null
        : auditEvent({
            id: auditId,
            metadataJson: { outcome: 'failed', reason: 'Bearer abc.def.ghi', trace: 'x'.repeat(600) }
          })
    );
    const router = auditRouter({ getAuditEvent });

    await expect(route(router, '/audit show')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /audit show auditId' }
    });

    await expect(route(router, '/audit show missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Audit record not found: missing' }
    });

    const result = await route(router, '/audit show audit-1');
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).toContain('id=audit-1');
    expect(result.response.text).toContain('metadata=');
    expect(result.response.text).toContain('[redacted]');
    expect(result.response.text).toContain('Sanitized payload truncated.');
    expect(result.response.text).not.toContain('abc.def.ghi');
  });

  it('redacts nested sensitive audit payloads and long auth-like strings', () => {
    expect(redactAuditValue({
      token: 'secret-token',
      nested: {
        apiKey: 'abc123',
        sessionCookie: 'cookie=value',
        bearer: 'Bearer xyz',
        plain: 'kept'
      },
      list: [
        { password: 'pw' },
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature'
      ]
    })).toEqual({
      token: '[redacted]',
      nested: {
        apiKey: '[redacted]',
        sessionCookie: '[redacted]',
        bearer: '[redacted]',
        plain: 'kept'
      },
      list: [
        { password: '[redacted]' },
        '[redacted]'
      ]
    });
  });

  it('filters persisted audit rows by action, actor, date, and target, and paginates export scans', async () => {
    const db = auditDb();
    const service = new AuditService(db as never);

    await expect(service.listRecentAuditEvents({ limit: 2 })).resolves.toMatchObject([
      { id: 'audit-3' },
      { id: 'audit-2' }
    ]);

    await expect(service.searchAuditEvents({
      action: 'permission.',
      actorWid: 'owner@c.us',
      target: 'plugin',
      since: new Date('2026-06-10T00:00:00.000Z'),
      until: new Date('2026-06-12T00:00:00.000Z'),
      limit: 5
    })).resolves.toMatchObject([
      { id: 'audit-2', actorWid: 'owner@c.us' }
    ]);

    db.auditLog.findMany.mockClear();
    const exportedIds: string[] = [];
    await expect(service.exportAuditEvents({
      since: new Date('2026-06-09T00:00:00.000Z'),
      until: new Date('2026-06-12T00:00:00.000Z')
    }, async (event) => {
      exportedIds.push(event.id);
    }, 1)).resolves.toBe(3);
    expect(exportedIds).toEqual(['audit-3', 'audit-2', 'audit-1']);
    expect(db.auditLog.findMany).toHaveBeenCalledTimes(4);
  });
});

function auditRouter(overrides: Partial<AuditService>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true })
  } as never);
  registerAuditCommands(router, {
    listRecentAuditEvents: vi.fn(async () => []),
    searchAuditEvents: vi.fn(async () => []),
    getAuditEvent: vi.fn(async () => null),
    ...overrides
  } as unknown as AuditService);
  return router;
}

async function route(router: CommandRouter, body: string, mentionedWids: string[] = []) {
  const command = parseCommand(body, mentionedWids);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body, mentionedWids),
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor('admin@c.us')
  });
}

function message(body: string, mentionedWids: string[] = []): NormalizedMessage {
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
    mentions: mentionedWids.map((wid) => ({ wid, token: `@${wid.split('@')[0]}` })),
    context: 'private'
  };
}

function auditEvent(input: Partial<AuditEventRecord> = {}): AuditEventRecord {
  return {
    id: input.id ?? 'audit-1',
    createdAt: input.createdAt ?? new Date('2026-06-11T10:00:00.000Z'),
    action: input.action ?? 'permission.override.allowed',
    actorWid: input.actorWid ?? 'owner@c.us',
    actorDisplayName: input.actorDisplayName ?? 'Owner',
    scopeId: input.scopeId ?? 'scope-1',
    scopeName: input.scopeName ?? 'Ops',
    groupId: input.groupId ?? 'group-1',
    groupChatId: input.groupChatId ?? '120363000000000000@g.us',
    groupDisplayName: input.groupDisplayName ?? 'Ops Group',
    targetJson: input.targetJson ?? { pluginId: 'example.plugin', apiKey: 'secret-token' },
    metadataJson: input.metadataJson ?? { outcome: 'allowed', command: '/pm allow' }
  };
}

function auditDb() {
  const identities = new Map([
    ['identity-owner', { id: 'identity-owner', wid: 'owner@c.us', displayName: 'Owner' }],
    ['identity-admin', { id: 'identity-admin', wid: 'admin@c.us', displayName: 'Admin' }]
  ]);
  const rows = [
    row({
      id: 'audit-1',
      createdAt: new Date('2026-06-10T10:00:00.000Z'),
      actorIdentityId: 'identity-admin',
      action: 'group.ignored',
      targetJson: { chatId: '120@g.us', token: 'secret' },
      metadataJson: { outcome: 'allowed', command: '/gm ignore' }
    }),
    row({
      id: 'audit-2',
      createdAt: new Date('2026-06-11T11:00:00.000Z'),
      actorIdentityId: 'identity-owner',
      action: 'permission.override.allowed',
      targetJson: { pluginId: 'example.plugin', targetWid: 'user@c.us' },
      metadataJson: { outcome: 'allowed', command: '/pm allow' }
    }),
    row({
      id: 'audit-3',
      createdAt: new Date('2026-06-11T12:00:00.000Z'),
      actorIdentityId: 'identity-owner',
      action: 'audit.read',
      targetJson: { auditId: 'audit-2' },
      metadataJson: { outcome: 'allowed', command: '/audit show' }
    })
  ];

  const db = {
    auditLog: {
      findMany: vi.fn(async ({ where, skip = 0, take = 50 }: {
        where?: {
          action?: { startsWith?: string };
          actorIdentityId?: string;
          createdAt?: { gte?: Date; lt?: Date };
        };
        skip?: number;
        take?: number;
      }) => {
        const filtered = rows
          .filter((entry) => !where?.action?.startsWith || entry.action.startsWith(where.action.startsWith))
          .filter((entry) => !where?.actorIdentityId || entry.actorIdentityId === where.actorIdentityId)
          .filter((entry) => !where?.createdAt?.gte || entry.createdAt >= where.createdAt.gte)
          .filter((entry) => !where?.createdAt?.lt || entry.createdAt < where.createdAt.lt)
          .sort((left, right) =>
            right.createdAt.toISOString().localeCompare(left.createdAt.toISOString()) ||
            right.id.localeCompare(left.id)
          );
        return filtered.slice(skip, skip + take).map(cloneRow);
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = rows.find((entry) => entry.id === where.id);
        return found ? cloneRow(found) : null;
      })
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
        if (where.id) {
          return identities.get(where.id) ?? null;
        }
        if (where.wid) {
          return [...identities.values()].find((identity) => identity.wid === where.wid) ?? null;
        }
        return null;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null)
    },
    $executeRaw: vi.fn(async () => 1)
  };
  return Object.assign(db, {
    $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
  });
}

function row(input: Partial<{
  id: string;
  createdAt: Date;
  actorIdentityId: string | null;
  action: string;
  targetJson: unknown;
  metadataJson: unknown;
}>) {
  const actor = input.actorIdentityId === 'identity-owner'
    ? { wid: 'owner@c.us', displayName: 'Owner' }
    : input.actorIdentityId === 'identity-admin'
      ? { wid: 'admin@c.us', displayName: 'Admin' }
      : null;

  return {
    id: input.id ?? 'audit-row',
    actorIdentityId: input.actorIdentityId ?? null,
    scopeId: 'scope-1',
    groupId: 'group-1',
    action: input.action ?? 'audit.read',
    targetJson: input.targetJson ?? null,
    metadataJson: input.metadataJson ?? null,
    createdAt: input.createdAt ?? new Date('2026-06-11T00:00:00.000Z'),
    actor,
    scope: { id: 'scope-1', name: 'Ops' },
    group: { id: 'group-1', chatId: '120363000000000000@g.us', displayName: 'Ops Group' }
  };
}

function cloneRow<T extends {
  createdAt: Date;
  actor?: Record<string, unknown> | null;
  scope?: Record<string, unknown> | null;
  group?: Record<string, unknown> | null;
}>(value: T): T {
  return {
    ...value,
    createdAt: new Date(value.createdAt),
    actor: value.actor ? { ...value.actor } : value.actor,
    scope: value.scope ? { ...value.scope } : value.scope,
    group: value.group ? { ...value.group } : value.group
  } as T;
}
