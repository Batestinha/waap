import { describe, expect, it, vi } from 'vitest';
import { AuditService, redactAuditValue, type AuditEventRecord } from '../src/platform/audit';
import { I18nService } from '../src/platform/i18n';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('audit commands', () => {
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
