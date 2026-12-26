import { EnrollmentStatus, ManagementMode, BotProfileKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import {
  GroupManager,
  type GroupInspectionSummary,
  type GroupListResult,
  type GroupStateMutationResult
} from '../src/platform/governance/groups/groupManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { TranslateFn } from '../src/platform/i18n';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

const GROUP_CHAT_ID = '120363427548927966@g.us';
const OTHER_GROUP_CHAT_ID = '120363000000000000@g.us';

describe('group recovery commands', () => {
  it('mutates persisted group state, preserves scope attachments, and audits successful changes', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = recoveryDb();
    const manager = new GroupManager(db as never, audit as AuditLogger);

    await expect(manager.restoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'updated',
      previousStatus: EnrollmentStatus.LEFT,
      group: {
        chatId: GROUP_CHAT_ID,
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        managementMode: ManagementMode.OBSERVE,
        scopes: [expect.objectContaining({ id: 'scope-1' })]
      }
    });
    await expect(manager.getGroupStatus(GROUP_CHAT_ID)).resolves.toMatchObject({
      enrollmentStatus: EnrollmentStatus.DISCOVERED,
      scopes: [expect.objectContaining({ id: 'scope-1' })]
    });

    await expect(manager.ignoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'updated',
      previousStatus: EnrollmentStatus.DISCOVERED,
      group: {
        enrollmentStatus: EnrollmentStatus.IGNORED,
        managementMode: ManagementMode.OBSERVE,
        scopes: [expect.objectContaining({ id: 'scope-1' })]
      }
    });
    await expect(manager.listIgnoredGroups()).resolves.toMatchObject([
      expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        enrollmentStatus: EnrollmentStatus.IGNORED,
        scopes: [expect.objectContaining({ id: 'scope-1' })]
      })
    ]);

    await expect(manager.unignoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'updated',
      previousStatus: EnrollmentStatus.IGNORED,
      group: {
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        managementMode: ManagementMode.OBSERVE,
        scopes: [expect.objectContaining({ id: 'scope-1' })]
      }
    });
    await expect(manager.listIgnoredGroups()).resolves.toEqual([]);

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.restored',
      targetJson: expect.objectContaining({
        chatId: GROUP_CHAT_ID,
        previousStatus: EnrollmentStatus.LEFT,
        newStatus: EnrollmentStatus.DISCOVERED,
        preservedUnitIds: ['scope-1']
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.ignored',
      targetJson: expect.objectContaining({
        previousStatus: EnrollmentStatus.DISCOVERED,
        newStatus: EnrollmentStatus.IGNORED,
        preservedUnitIds: ['scope-1']
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.unignored',
      targetJson: expect.objectContaining({
        previousStatus: EnrollmentStatus.IGNORED,
        newStatus: EnrollmentStatus.DISCOVERED,
        preservedUnitIds: ['scope-1']
      })
    }));
  });

  it('keeps state transitions idempotent and rejects unsafe lifecycle jumps', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = recoveryDb();
    const manager = new GroupManager(db as never, audit as AuditLogger);

    await manager.restoreGroup(GROUP_CHAT_ID, 'admin@c.us');
    audit.record.mockClear();

    await expect(manager.restoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'noop',
      reason: 'already-active',
      previousStatus: EnrollmentStatus.DISCOVERED
    });

    await manager.ignoreGroup(GROUP_CHAT_ID, 'admin@c.us');
    await expect(manager.ignoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'noop',
      reason: 'already-ignored',
      previousStatus: EnrollmentStatus.IGNORED
    });
    await expect(manager.restoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'rejected',
      reason: 'ignored-requires-unignore',
      previousStatus: EnrollmentStatus.IGNORED
    });

    setGroupStatus(db, EnrollmentStatus.LEFT);
    await expect(manager.ignoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'rejected',
      reason: 'left-requires-restore',
      previousStatus: EnrollmentStatus.LEFT
    });
    await expect(manager.unignoreGroup(GROUP_CHAT_ID, 'admin@c.us')).resolves.toMatchObject({
      kind: 'noop',
      reason: 'not-ignored',
      previousStatus: EnrollmentStatus.LEFT
    });

    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.restored',
      targetJson: expect.objectContaining({ previousStatus: EnrollmentStatus.DISCOVERED })
    }));
  });
});

function recoveryDb() {
  const groups = new Map([
    ['group-1', groupRecord({ enrollmentStatus: EnrollmentStatus.LEFT })]
  ]);
  const groupsByChatId = new Map([...groups.values()].map((group) => [group.chatId, group]));
  const identities = new Map([
    ['identity-admin', identity('identity-admin', 'admin@c.us')]
  ]);
  const identitiesByWid = new Map([...identities.values()].map((row) => [row.wid, row]));
  const identityAliases = new Map<string, { id: string; identityId: string; wid: string }>(
    [...identities.values()].map((row) => [
      row.wid,
      { id: `alias-${row.id}`, identityId: row.id, wid: row.wid }
    ])
  );

  const db = {
    $executeRaw: vi.fn(async () => 1),
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; chatId?: string; runtimeBindingId_chatId?: { chatId: string } } }) => {
        const chatId = where.runtimeBindingId_chatId?.chatId ?? where.chatId ?? '';
        const group = where.id ? groups.get(where.id) : groupsByChatId.get(chatId);
        return group ? cloneGroup(group) : null;
      }),
      findMany: vi.fn(async ({ where }: { where?: { enrollmentStatus?: EnrollmentStatus } } = {}) =>
        [...groups.values()]
          .filter((group) => !where?.enrollmentStatus || group.enrollmentStatus === where.enrollmentStatus)
          .map(cloneGroup)
      ),
      update: vi.fn(async ({ where, data }: {
        where: { id: string };
        data: { enrollmentStatus: EnrollmentStatus; managementMode: ManagementMode };
      }) => {
        const group = groups.get(where.id);
        if (!group) {
          throw new Error(`missing group ${where.id}`);
        }
        group.enrollmentStatus = data.enrollmentStatus;
        group.managementMode = data.managementMode;
        group.updatedAt = new Date('2026-06-10T02:00:00.000Z');
        return cloneGroup(group);
      })
    },
    groupCapabilitySnapshot: {
      findFirst: vi.fn(async () => null)
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; wid?: string } }) =>
        where.id ? identities.get(where.id) ?? null : identitiesByWid.get(where.wid ?? '') ?? null
      ),
      findFirst: vi.fn(async ({ where }: { where: { wid?: { in?: string[] } } }) => {
        const wid = where.wid?.in?.find((candidate) => identitiesByWid.has(candidate));
        return wid ? identitiesByWid.get(wid) : null;
      }),
      update: vi.fn(async ({ where }: { where: { id: string } }) => identities.get(where.id)),
      create: vi.fn(async ({ data }: { data: { wid: string } }) => {
        const row = identity(`identity-${data.wid}`, data.wid);
        identities.set(row.id, row);
        identitiesByWid.set(row.wid, row);
        return row;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async ({ where }: { where: { wid: string } }) => identityAliases.get(where.wid) ?? null),
      findFirst: vi.fn(async () => null),
      upsert: vi.fn(async () => undefined),
      create: vi.fn(async ({ data }: { data: { identityId: string; wid: string } }) => {
        const row = { id: `alias-${identityAliases.size + 1}`, identityId: data.identityId, wid: data.wid };
        identityAliases.set(row.wid, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...identityAliases.values()].find((candidate) => candidate.id === where.id);
        if (!row) throw new Error(`missing identity alias ${where.id}`);
        Object.assign(row, data);
        return row;
      })
    },
    __setStatus: (status: EnrollmentStatus) => {
      const group = groups.get('group-1');
      if (group) {
        group.enrollmentStatus = status;
        group.updatedAt = new Date('2026-06-10T03:00:00.000Z');
      }
    }
  };
  return Object.assign(db, {
    $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
  });
}

function setGroupStatus(db: ReturnType<typeof recoveryDb>, status: EnrollmentStatus): void {
  db.__setStatus(status);
}

interface RecoveryGroupRecord {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: EnrollmentStatus;
  managementMode: ManagementMode;
  createdAt: Date;
  updatedAt: Date;
  coverage: Array<{
    unitId: string; botProfileId: string; origin: string;
    botProfile: {
      id: string;
      name: string;
      kind: BotProfileKind;
      parentProfileId: string | null;
      parent: null;
    };
  }>;
  capabilitySnapshots: [];
}

function groupRecord(input: { enrollmentStatus: EnrollmentStatus }): RecoveryGroupRecord {
  return {
    id: 'group-1',
    chatId: GROUP_CHAT_ID,
    displayName: 'Ops Group',
    enrollmentStatus: input.enrollmentStatus,
    managementMode: ManagementMode.MANAGE,
    createdAt: new Date('2026-06-10T00:00:00.000Z'),
    updatedAt: new Date('2026-06-10T01:00:00.000Z'),
    coverage: [
      {
        unitId: 'scope-1', botProfileId: 'scope-1', origin: 'ROOT',
        botProfile: {
          id: 'scope-1',
          name: 'Ops',
          kind: BotProfileKind.GROUP_BUNDLE,
          parentProfileId: null,
          parent: null
        }
      }
    ],
    capabilitySnapshots: []
  };
}

function cloneGroup(group: RecoveryGroupRecord): RecoveryGroupRecord {
  return {
    ...group,
    coverage: group.coverage.map((link) => ({
      ...link,
      botProfile: { ...link.botProfile }
    })),
    capabilitySnapshots: [...group.capabilitySnapshots]
  };
}

function identity(id: string, wid: string) {
  return {
    id,
    wid,
    aliases: [{ wid }],
    displayName: 'Admin',
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
  };
}

function privateMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: 'admin@c.us',
    context: 'private'
  });
}

function groupMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: GROUP_CHAT_ID,
    context: 'group'
  });
}

function message(input: { body: string; chatId: string; context: 'private' | 'group' }): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: input.context
  };
}

function testTranslator(): TranslateFn {
  const messages: Record<string, string> = {
    'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
    'core.help.dangerousSuffix': ' [dangerous]',
    'core.help.family.groupManagement': 'Group management',
    'core.help.description.groupList': 'List groups.',
    'core.help.description.groupDiscover': 'Discover groups.',
    'core.help.description.groupAdd': 'Add group.',
    'core.help.description.groupNewScope': 'New scope.',
    'core.help.description.groupAttach': 'Attach group.',
    'core.help.description.groupDetach': 'Detach group.',
    'core.help.description.groupMode': 'Set mode.',
    'core.help.description.groupStatus': 'Show group status.',
    'core.help.description.groupHealth': 'Health.',
    'core.help.description.groupLeave': 'Leave.',
    'core.help.description.groupRestore': 'Restore group.',
    'core.help.description.groupIgnore': 'Ignore group.',
    'core.help.description.groupUnignore': 'Unignore group.',
    'core.help.description.groupIgnored': 'List ignored groups.'
  };
  return (key) => messages[key] ?? key;
}
