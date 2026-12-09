import { PermissionEffect, BotProfileKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { ChatArchivePolicy } from '../src/platform/chatArchive/chatArchiveService';
import {
  ScopeDuplicationGlobalSourceError,
  ScopeDuplicationRateLimitError,
  ScopeDuplicationService,
  ScopeDuplicationSourceNotFoundError,
  type ScopeDuplicationInput
} from '../src/platform/governance/scopes/scopeDuplicationService';

const ACCOUNT_ID = 'account-1';
const RUNTIME_ID = 'runtime-1';
const SOURCE_ID = 'scope-source';
const DESTINATION_ID = 'scope-copy';
const NOW = new Date('2026-07-27T12:00:00.000Z');

describe('ScopeDuplicationService', () => {
  it('copies configured timezone with language and leaves it inherited when language copying is disabled', async () => {
    const source = { id: SOURCE_ID, whatsAppAccountId: ACCOUNT_ID, parentScopeId: null, kind: BotProfileKind.SINGLE_GROUP, name: 'Source', timezone: 'Europe/Lisbon' };
    for (const copyLanguage of [true, false]) {
      const harness = createHarness({ source });
      await harness.service.duplicate({ ...defaultInput(), copyLanguage }, defaultContext());
      expect(harness.tx.botProfile.create.mock.calls[0]?.[0].data).toMatchObject({ timezone: copyLanguage ? 'Europe/Lisbon' : null });
    }
  });

  it('duplicates the default configuration categories without copying identity or runtime data', async () => {
    const harness = createHarness({
      pluginInstances: [
        { id: 'instance-1', pluginId: 'plugin.one', enabled: true, configJson: { mode: 'one' }, createdAt: new Date('2020-01-01') },
        { id: 'instance-2', pluginId: 'plugin.two', enabled: false, configJson: { mode: 'two' }, createdAt: new Date('2020-01-02') }
      ],
      languagePackInstallations: [{
        id: 'language-1',
        packId: 'pt',
        version: '1.0.0',
        locale: 'pt-PT',
        displayName: 'Português',
        source: '/packs/pt',
        enabled: true,
        manifestJson: { locale: 'pt-PT' },
        catalogsJson: { core: { hello: 'Olá' } },
        sourceCatalogsJson: { core: { hello: 'Original' } },
        sourceProvenanceJson: { core: { kind: 'directory', source: '/packs/pt', version: '1.0.0', catalogSha256: 'a'.repeat(64) } },
        refreshConflictsJson: [{ namespace: 'core', key: 'hello', reason: 'customized' }],
        installedAt: new Date('2020-01-01')
      }],
      localePreferences: [{ id: 'locale-1', locale: 'pt-PT', createdAt: new Date('2020-01-01') }]
    });

    const result = await harness.service.duplicate(defaultInput(), defaultContext({
      scopeIds: [SOURCE_ID],
      scopePolicies: {
        [SOURCE_ID]: { includeBotMessages: true }
      }
    }));

    expect(result).toMatchObject({
      scope: {
        id: DESTINATION_ID,
        whatsAppAccountId: ACCOUNT_ID,
        parentScopeId: 'scope-parent',
        kind: BotProfileKind.SINGLE_GROUP,
        name: 'Source copy'
      },
      sourceScopeId: SOURCE_ID,
      counts: {
        pluginInstances: 2,
        pluginIdentityConfigs: 0,
        languagePackInstallations: 1,
        localePreferences: 1,
        scopeGroups: 0,
        roleAssignments: 0,
        permissionOverrides: 0,
        archiveScopePolicies: 1,
        archiveScopeEnrollments: 1
      }
    });
    expect(harness.committedScopes).toHaveLength(1);
    expect(harness.tx.pluginIdentityConfig.findMany).not.toHaveBeenCalled();
    expect(harness.tx.chatProfile.findMany).not.toHaveBeenCalled();
    expect(harness.tx.roleAssignment.findMany).not.toHaveBeenCalled();
    expect(harness.tx.permissionOverride.findMany).not.toHaveBeenCalled();
    expect(harness.forbiddenCalls()).toEqual([]);

    expect(harness.tx.languagePackInstallation.createMany.mock.calls[0]?.[0].data).toMatchObject([{
      catalogsJson: { core: { hello: 'Olá' } }, sourceCatalogsJson: { core: { hello: 'Original' } },
      sourceProvenanceJson: { core: { source: '/packs/pt' } },
      refreshConflictsJson: [{ namespace: 'core', key: 'hello', reason: 'customized' }]
    }]);
    const copiedPlugins = harness.tx.pluginInstance.createMany.mock.calls[0]?.[0].data;
    expect(copiedPlugins).toEqual([
      { pluginId: 'plugin.one', botProfileId: DESTINATION_ID, enabled: true, configJson: { mode: 'one' } },
      { pluginId: 'plugin.two', botProfileId: DESTINATION_ID, enabled: false, configJson: { mode: 'two' } }
    ]);
    expect(JSON.stringify(copiedPlugins)).not.toContain('instance-1');
    expect(JSON.stringify(copiedPlugins)).not.toContain('createdAt');
  });

  it('keeps direct group attachments off by default', async () => {
    const harness = createHarness({
      scopeGroups: [{ groupId: 'group-direct' }]
    });

    const result = await harness.service.duplicate(defaultInput(), defaultContext());

    expect(result.options.copyGroups).toBe(false);
    expect(result.counts.scopeGroups).toBe(0);
    expect(harness.tx.chatProfile.findMany).not.toHaveBeenCalled();
    expect(harness.tx.chatProfile.createMany).not.toHaveBeenCalled();
  });

  it('rejects missing, cross-account, and GLOBAL source scopes', async () => {
    const missing = createHarness({ source: null });
    await expect(missing.service.duplicate(defaultInput(), defaultContext()))
      .rejects.toBeInstanceOf(ScopeDuplicationSourceNotFoundError);
    expect(missing.db.$transaction).not.toHaveBeenCalled();

    const crossAccount = createHarness({
      source: {
        id: SOURCE_ID,
        whatsAppAccountId: 'account-2',
        parentScopeId: null,
        kind: BotProfileKind.SINGLE_GROUP,
        name: 'Other account'
      }
    });
    await expect(crossAccount.service.duplicate(defaultInput(), defaultContext()))
      .rejects.toBeInstanceOf(ScopeDuplicationSourceNotFoundError);
    expect(crossAccount.db.botProfile.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: SOURCE_ID, whatsAppAccountId: ACCOUNT_ID }
    }));

    const global = createHarness({
      source: {
        id: SOURCE_ID,
        whatsAppAccountId: ACCOUNT_ID,
        parentScopeId: null,
        kind: BotProfileKind.GLOBAL,
        name: 'Global'
      }
    });
    await expect(global.service.duplicate(defaultInput(), defaultContext()))
      .rejects.toBeInstanceOf(ScopeDuplicationGlobalSourceError);
    expect(global.db.$transaction).not.toHaveBeenCalled();
  });

  it('copies only direct, account-owned group links when explicitly requested', async () => {
    const harness = createHarness({
      scopeGroups: [{ groupId: 'group-direct' }]
    });

    const result = await harness.service.duplicate({
      ...defaultInput(),
      copyGroups: true
    }, defaultContext());

    expect(harness.tx.chatProfile.findMany).toHaveBeenCalledWith({
      where: {
        botProfileId: SOURCE_ID,
        directlyAttached: true,
        inheritedFromCommunityGroupId: null,
        group: {
          binding: {
            whatsAppAccountId: ACCOUNT_ID
          }
        }
      },
      select: { groupId: true }
    });
    expect(harness.tx.chatProfile.createMany).toHaveBeenCalledWith({
      data: [{
        botProfileId: DESTINATION_ID,
        groupId: 'group-direct',
        directlyAttached: true,
        inheritedFromCommunityGroupId: null
      }]
    });
    expect(result.counts.scopeGroups).toBe(1);
  });

  it('copies only active, unexpired role assignments and permission overrides', async () => {
    const future = new Date('2026-08-01T00:00:00.000Z');
    const harness = createHarness({
      roleAssignments: [{
        identityId: 'identity-1',
        roleId: 'role-1',
        grantedByIdentityId: 'owner-1',
        expiresAt: future
      }],
      permissionOverrides: [{
        identityId: 'identity-1',
        permissionId: 'permission-1',
        effect: PermissionEffect.ALLOW,
        expiresAt: null
      }]
    });

    const result = await harness.service.duplicate({
      ...defaultInput(),
      copyAccess: true
    }, defaultContext());

    expect(harness.tx.roleAssignment.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        scopeId: SOURCE_ID,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: NOW } }]
      }
    }));
    expect(harness.tx.permissionOverride.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        scopeId: SOURCE_ID,
        OR: [{ expiresAt: null }, { expiresAt: { gt: NOW } }]
      }
    }));
    expect(result.counts).toMatchObject({
      roleAssignments: 1,
      permissionOverrides: 1
    });
  });

  it('copies scoped identity plugin configuration only when explicitly requested', async () => {
    const harness = createHarness({
      pluginIdentityConfigs: [{
        pluginId: 'plugin.one',
        identityId: 'identity-1',
        configJson: { privateMode: true }
      }]
    });

    const result = await harness.service.duplicate({
      ...defaultInput(),
      copyIdentityPluginConfig: true
    }, defaultContext());

    expect(harness.tx.pluginIdentityConfig.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        whatsAppAccountId: ACCOUNT_ID,
        botProfileId: SOURCE_ID
      }
    }));
    expect(result.counts.pluginIdentityConfigs).toBe(1);
  });

  it('remaps only the source archive entry and explicit scope enrollment', async () => {
    const harness = createHarness();
    const policy = {
      archiveAllManagedGroups: false,
      archivePrivateChats: false,
      communityMemberAccess: false,
      retentionDays: 91,
      scopeIds: ['unrelated', SOURCE_ID],
      scopePolicies: {
        unrelated: { includeCommands: true },
        [SOURCE_ID]: {
          includePrivateChats: true,
          includeBotMessages: true
        }
      }
    } satisfies ChatArchivePolicy;

    await harness.service.duplicate(defaultInput(), defaultContext(policy));

    const archivePolicy = harness.tx.runtimeSetting.upsert.mock.calls[0]?.[0].create.valueJson;
    expect(archivePolicy).toEqual({
      ...policy,
      scopeIds: ['unrelated', SOURCE_ID, DESTINATION_ID],
      scopePolicies: {
        ...policy.scopePolicies,
        [DESTINATION_ID]: {
          includePrivateChats: true,
          includeBotMessages: true
        }
      }
    });
    expect(archivePolicy).toMatchObject({
      archiveAllManagedGroups: false,
      archivePrivateChats: false,
      communityMemberAccess: false,
      retentionDays: 91
    });
  });

  it('does not enroll the destination when the source is absent from scopeIds', async () => {
    const harness = createHarness();

    const result = await harness.service.duplicate(defaultInput(), defaultContext({
      scopeIds: ['unrelated'],
      scopePolicies: {
        [SOURCE_ID]: { includeCommands: true }
      }
    }));

    const archivePolicy = harness.tx.runtimeSetting.upsert.mock.calls[0]?.[0].create.valueJson;
    expect(archivePolicy?.scopeIds).toEqual(['unrelated']);
    expect(result.counts.archiveScopeEnrollments).toBe(0);
    expect(result.counts.archiveScopePolicies).toBe(1);
  });

  it('rolls back the destination and every copy when the transaction fails', async () => {
    const harness = createHarness({ failAudit: true });

    await expect(harness.service.duplicate(defaultInput(), defaultContext()))
      .rejects.toThrow('audit failed');

    expect(harness.tx.botProfile.create).toHaveBeenCalledOnce();
    expect(harness.committedScopes).toEqual([]);
  });

  it('records the source, destination, selected options, and copied counts in the transaction audit', async () => {
    const harness = createHarness({
      pluginInstances: [{ pluginId: 'plugin.one', enabled: true, configJson: {} }]
    });

    const result = await harness.service.duplicate(defaultInput(), defaultContext());

    expect(harness.tx.auditLog.create).toHaveBeenCalledWith({
      data: {
        actorIdentityId: 'operator-identity',
        scopeId: DESTINATION_ID,
        action: 'scope.duplicated',
        targetJson: {
          sourceScopeId: SOURCE_ID,
          destinationScopeId: DESTINATION_ID
        },
        metadataJson: {
          actorWid: 'operator-console@system',
          options: result.options,
          counts: result.counts
        }
      }
    });
  });

  it('rate-limits the operator-console actor by source scope', async () => {
    const harness = createHarness({ rateLimitAllowed: false });

    const attempt = harness.service.duplicate(defaultInput(), defaultContext());
    await expect(attempt).rejects.toBeInstanceOf(ScopeDuplicationRateLimitError);
    await expect(attempt).rejects.toMatchObject({
        name: 'ScopeDuplicationRateLimitError',
        retryAfterMs: 30_000
      });
    expect(harness.rateLimiter.attempt).toHaveBeenCalledWith({
      actorIdentityId: 'operator-identity',
      action: 'scope.duplicate',
      scopeId: SOURCE_ID
    });
    expect(harness.db.$transaction).not.toHaveBeenCalled();
  });
});

interface HarnessOptions {
  source?: ScopeFixture | null | undefined;
  pluginInstances?: Array<Record<string, unknown>> | undefined;
  pluginIdentityConfigs?: Array<Record<string, unknown>> | undefined;
  languagePackInstallations?: Array<Record<string, unknown>> | undefined;
  localePreferences?: Array<Record<string, unknown>> | undefined;
  scopeGroups?: Array<Record<string, unknown>> | undefined;
  roleAssignments?: Array<Record<string, unknown>> | undefined;
  permissionOverrides?: Array<Record<string, unknown>> | undefined;
  failAudit?: boolean | undefined;
  rateLimitAllowed?: boolean | undefined;
}

interface ScopeFixture {
  timezone?: string | null;
  id: string;
  whatsAppAccountId: string;
  parentScopeId: string | null;
  kind: BotProfileKind;
  name: string;
}

function createHarness(options: HarnessOptions = {}) {
  const source = options.source === undefined
    ? {
        id: SOURCE_ID,
        whatsAppAccountId: ACCOUNT_ID,
        parentScopeId: 'scope-parent',
        kind: BotProfileKind.SINGLE_GROUP,
        name: 'Source'
      }
    : options.source;
  const committedScopes: ScopeFixture[] = [];
  let transactionDestination: ScopeFixture | undefined;
  const createMany = (rows: Array<Record<string, unknown>> = []) => ({
    findMany: vi.fn(async () => rows),
    createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length }))
  });
  const forbidden = {
    pluginDataRecord: createForbiddenModel('pluginDataRecord'),
    pluginQuotaUsage: createForbiddenModel('pluginQuotaUsage'),
    flowSession: createForbiddenModel('flowSession'),
    assistantThread: createForbiddenModel('assistantThread'),
    actionRateLimit: createForbiddenModel('actionRateLimit')
  };
  const tx = {
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
        source?.id === where.id && source.whatsAppAccountId === where.whatsAppAccountId ? source : null),
      create: vi.fn(async ({ data }: { data: Omit<ScopeFixture, 'id' | 'name'> & { name: string } }) => {
        transactionDestination = {
          id: DESTINATION_ID,
          whatsAppAccountId: data.whatsAppAccountId,
          parentScopeId: data.parentScopeId,
          kind: data.kind,
          name: data.name
        };
        return transactionDestination;
      })
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'operator-identity' ? { id: 'operator-identity' } : null)
    },
    pluginInstance: createMany(options.pluginInstances),
    pluginIdentityConfig: createMany(options.pluginIdentityConfigs),
    languagePackInstallation: createMany(options.languagePackInstallations),
    localePreference: createMany(options.localePreferences),
    chatProfile: createMany(options.scopeGroups),
    roleAssignment: createMany(options.roleAssignments),
    permissionOverride: createMany(options.permissionOverrides),
    runtimeSetting: {
      upsert: vi.fn(async ({ create }: { create: { valueJson: ChatArchivePolicy } }) => create)
    },
    auditLog: {
      create: vi.fn(async () => {
        if (options.failAudit) {
          throw new Error('audit failed');
        }
        return { id: 'audit-1' };
      })
    },
    ...forbidden
  };
  const db = {
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
        source?.id === where.id && source.whatsAppAccountId === where.whatsAppAccountId ? source : null)
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'operator-identity' ? { id: 'operator-identity' } : null)
    },
    $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => {
      transactionDestination = undefined;
      const result = await callback(tx);
      if (transactionDestination) {
        committedScopes.push(transactionDestination);
      }
      return result;
    })
  };
  const rateLimiter = {
    attempt: vi.fn(async () => options.rateLimitAllowed === false
      ? { allowed: false, retryAfterMs: 30_000 }
      : { allowed: true })
  };
  const service = new ScopeDuplicationService(db as never, ACCOUNT_ID, RUNTIME_ID, {
    rateLimiter,
    now: () => NOW
  });

  return {
    db,
    tx,
    rateLimiter,
    service,
    committedScopes,
    forbiddenCalls: () => Object.entries(forbidden)
      .flatMap(([model, methods]) => Object.entries(methods)
        .filter(([, method]) => method.mock.calls.length > 0)
        .map(([method]) => `${model}.${method}`))
  };
}

function createForbiddenModel(_name: string) {
  return {
    findMany: vi.fn(async () => {
      throw new Error('excluded model queried');
    }),
    createMany: vi.fn(async () => {
      throw new Error('excluded model copied');
    })
  };
}

function defaultInput(): ScopeDuplicationInput {
  return {
    sourceScopeId: SOURCE_ID,
    name: 'Source copy',
    copyPlugins: true,
    copyLanguage: true,
    copyArchivePolicy: true,
    copyGroups: false,
    copyAccess: false,
    copyIdentityPluginConfig: false
  };
}

function defaultContext(policy: ChatArchivePolicy = {}): {
  actorIdentityId: string;
  actorWid: string;
  archivePolicy: ChatArchivePolicy;
} {
  return {
    actorIdentityId: 'operator-identity',
    actorWid: 'operator-console@system',
    archivePolicy: policy
  };
}
