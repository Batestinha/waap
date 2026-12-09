import { EnrollmentStatus, ManagementMode, BotProfileKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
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
  it('registers dangerous bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerGroupCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, testTranslator()).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, testTranslator()).join('\n');

    expect(adminHelp).toContain('/gm restore chatId - Restore group. [dangerous]');
    expect(adminHelp).toContain('/gm ignore [chatId] - Ignore group. [dangerous]');
    expect(adminHelp).toContain('/gm unignore chatId - Unignore group. [dangerous]');
    expect(contactHelp).not.toContain('/gm restore');
    expect(contactHelp).not.toContain('/gm ignore');
    expect(contactHelp).not.toContain('/gm unignore');
  });

  it('does not execute recovery handlers when central authorization denies access', async () => {
    const restoreGroup = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' }),
      enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
    } as never);
    registerGroupCommands(router, { restoreGroup } as unknown as GroupManager);

    await expect(route(router, `/gm restore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(restoreGroup).not.toHaveBeenCalled();
  });

  it('validates and formats restore outcomes', async () => {
    const restoreGroup = vi.fn(async (): Promise<GroupStateMutationResult> =>
      updatedResult(EnrollmentStatus.LEFT, EnrollmentStatus.DISCOVERED)
    );
    const router = groupRouter({ restoreGroup });

    await expect(route(router, '/gm restore', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm restore chatId' }
    });
    await expect(route(router, '/gm restore admin@c.us', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.' }
    });

    restoreGroup.mockResolvedValueOnce({ kind: 'not-found', chatId: OTHER_GROUP_CHAT_ID });
    await expect(route(router, `/gm restore ${OTHER_GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group not found: ${OTHER_GROUP_CHAT_ID}` }
    });

    restoreGroup.mockResolvedValueOnce(noopResult('already-active', EnrollmentStatus.ENROLLED));
    await expect(route(router, `/gm restore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group ${GROUP_CHAT_ID} is already ENROLLED; no persisted state change made.` }
    });

    restoreGroup.mockResolvedValueOnce(rejectedResult('ignored-requires-unignore', EnrollmentStatus.IGNORED));
    await expect(route(router, `/gm restore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group ${GROUP_CHAT_ID} is ignored. Use /gm unignore chatId before restore.` }
    });

    await expect(route(router, `/gm restore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Restored persisted group state for ${GROUP_CHAT_ID}: LEFT -> DISCOVERED, scopes=Ops(scope-1, kind=GROUP_BUNDLE). This does not rejoin WhatsApp groups or use invite links.`
      }
    });
    expect(restoreGroup).toHaveBeenLastCalledWith(GROUP_CHAT_ID, 'admin@c.us');
  });

  it('validates and formats ignore outcomes', async () => {
    const ignoreGroup = vi.fn(async (): Promise<GroupStateMutationResult> =>
      updatedResult(EnrollmentStatus.ENROLLED, EnrollmentStatus.IGNORED)
    );
    const router = groupRouter({ ignoreGroup });

    await expect(route(router, '/gm ignore', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm ignore [chatId]' }
    });
    await expect(route(router, '/gm ignore admin@c.us', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.' }
    });

    await route(router, '/gm ignore', groupMessage());
    expect(ignoreGroup).toHaveBeenLastCalledWith(GROUP_CHAT_ID, 'admin@c.us');

    ignoreGroup.mockResolvedValueOnce({ kind: 'not-found', chatId: OTHER_GROUP_CHAT_ID });
    await expect(route(router, `/gm ignore ${OTHER_GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group not found: ${OTHER_GROUP_CHAT_ID}` }
    });

    ignoreGroup.mockResolvedValueOnce(noopResult('already-ignored', EnrollmentStatus.IGNORED));
    await expect(route(router, `/gm ignore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group ${GROUP_CHAT_ID} is already ignored; no persisted state change made.` }
    });

    ignoreGroup.mockResolvedValueOnce(rejectedResult('left-requires-restore', EnrollmentStatus.LEFT));
    await expect(route(router, `/gm ignore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group ${GROUP_CHAT_ID} is marked LEFT. Use /gm restore chatId before ignoring it.` }
    });

    await expect(route(router, `/gm ignore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Marked group ignored for ${GROUP_CHAT_ID}: ENROLLED -> IGNORED, scopes preserved=Ops(scope-1, kind=GROUP_BUNDLE).`
      }
    });
  });

  it('validates and formats unignore outcomes', async () => {
    const unignoreGroup = vi.fn(async (): Promise<GroupStateMutationResult> =>
      updatedResult(EnrollmentStatus.IGNORED, EnrollmentStatus.DISCOVERED)
    );
    const router = groupRouter({ unignoreGroup });

    await expect(route(router, '/gm unignore', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /gm unignore chatId' }
    });
    await expect(route(router, '/gm unignore admin@c.us', privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.' }
    });

    unignoreGroup.mockResolvedValueOnce({ kind: 'not-found', chatId: OTHER_GROUP_CHAT_ID });
    await expect(route(router, `/gm unignore ${OTHER_GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group not found: ${OTHER_GROUP_CHAT_ID}` }
    });

    unignoreGroup.mockResolvedValueOnce(noopResult('not-ignored', EnrollmentStatus.ENROLLED));
    await expect(route(router, `/gm unignore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: { kind: 'text', text: `Group ${GROUP_CHAT_ID} is ENROLLED, not ignored; no persisted state change made.` }
    });

    await expect(route(router, `/gm unignore ${GROUP_CHAT_ID}`, privateMessage())).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: `Unignored group ${GROUP_CHAT_ID}: IGNORED -> DISCOVERED, scopes preserved=Ops(scope-1, kind=GROUP_BUNDLE).`
      }
    });
    expect(unignoreGroup).toHaveBeenLastCalledWith(GROUP_CHAT_ID, 'admin@c.us');
  });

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
        preservedScopeIds: ['scope-1']
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.ignored',
      targetJson: expect.objectContaining({
        previousStatus: EnrollmentStatus.DISCOVERED,
        newStatus: EnrollmentStatus.IGNORED,
        preservedScopeIds: ['scope-1']
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.unignored',
      targetJson: expect.objectContaining({
        previousStatus: EnrollmentStatus.IGNORED,
        newStatus: EnrollmentStatus.DISCOVERED,
        preservedScopeIds: ['scope-1']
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

function groupRouter(overrides: Partial<GroupManager>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerGroupCommands(router, {
    discover: vi.fn(async () => []),
    addCurrentGroup: vi.fn(),
    syncCurrentGroupMembers: vi.fn(),
    newScope: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    setMode: vi.fn(),
    health: vi.fn(),
    markLeft: vi.fn(),
    listGroups: vi.fn(async (): Promise<GroupListResult> => ({ ok: true, groups: [] })),
    getGroupStatus: vi.fn(async () => null),
    listIgnoredGroups: vi.fn(async () => []),
    restoreGroup: vi.fn(async () => updatedResult(EnrollmentStatus.LEFT, EnrollmentStatus.DISCOVERED)),
    ignoreGroup: vi.fn(async () => updatedResult(EnrollmentStatus.ENROLLED, EnrollmentStatus.IGNORED)),
    unignoreGroup: vi.fn(async () => updatedResult(EnrollmentStatus.IGNORED, EnrollmentStatus.DISCOVERED)),
    ...overrides
  } as unknown as GroupManager);
  return router;
}

async function route(router: CommandRouter, body: string, message: NormalizedMessage) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: { ...message, body },
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor(message.senderWid, [message.senderWid], { fromMe: message.fromMe })
  });
}

function updatedResult(previousStatus: EnrollmentStatus, newStatus: EnrollmentStatus): GroupStateMutationResult {
  return {
    kind: 'updated',
    previousStatus,
    group: groupSummary({ enrollmentStatus: newStatus, managementMode: ManagementMode.OBSERVE })
  };
}

function noopResult(
  reason: 'already-active' | 'already-ignored' | 'not-ignored',
  status: EnrollmentStatus
): GroupStateMutationResult {
  return {
    kind: 'noop',
    reason,
    previousStatus: status,
    group: groupSummary({ enrollmentStatus: status })
  };
}

function rejectedResult(
  reason: 'ignored-requires-unignore' | 'left-requires-restore',
  status: EnrollmentStatus
): GroupStateMutationResult {
  return {
    kind: 'rejected',
    reason,
    previousStatus: status,
    group: groupSummary({ enrollmentStatus: status })
  };
}

function groupSummary(input: Partial<GroupInspectionSummary>): GroupInspectionSummary {
  return {
    id: input.id ?? 'group-1',
    chatId: input.chatId ?? GROUP_CHAT_ID,
    displayName: input.displayName ?? 'Ops Group',
    enrollmentStatus: input.enrollmentStatus ?? EnrollmentStatus.ENROLLED,
    managementMode: input.managementMode ?? ManagementMode.OBSERVE,
    scopes: input.scopes ?? [{ id: 'scope-1', name: 'Ops', kind: BotProfileKind.GROUP_BUNDLE, directlyAttached: true }],
    createdAt: input.createdAt ?? new Date('2026-06-10T00:00:00.000Z'),
    updatedAt: input.updatedAt ?? new Date('2026-06-10T01:00:00.000Z'),
    ...(input.latestCapability ? { latestCapability: input.latestCapability } : {})
  };
}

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
  chatProfiles: Array<{
    botProfileId: string;
    botProfile: {
      id: string;
      name: string;
      kind: BotProfileKind;
      parentScopeId: string | null;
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
    chatProfiles: [
      {
        botProfileId: 'scope-1',
        botProfile: {
          id: 'scope-1',
          name: 'Ops',
          kind: BotProfileKind.GROUP_BUNDLE,
          parentScopeId: null,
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
    chatProfiles: group.chatProfiles.map((link) => ({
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
