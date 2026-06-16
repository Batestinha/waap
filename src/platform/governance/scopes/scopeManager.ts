import { LocalePreferenceSubjectKind, Prisma, type EnrollmentStatus, type ManagementMode, type PrismaClient, type ScopeKind } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveBotInstanceId } from '../../tenancy/botInstanceTenant';

const scopeInclude = Prisma.validator<Prisma.ScopeInclude>()({
  parent: {
    select: {
      id: true,
      name: true
    }
  },
  children: {
    select: {
      id: true,
      kind: true,
      name: true
    }
  },
  groups: {
    include: {
      group: {
        select: {
          id: true,
          chatId: true,
          displayName: true,
          enrollmentStatus: true,
          managementMode: true
        }
      }
    }
  },
  _count: {
    select: {
      groups: true
    }
  }
});

const scopeDumpInclude = Prisma.validator<Prisma.ScopeInclude>()({
  parent: {
    select: {
      id: true,
      name: true
    }
  },
  children: {
    select: {
      id: true,
      kind: true,
      name: true
    }
  },
  createdBy: {
    select: {
      wid: true,
      displayName: true
    }
  },
  groups: {
    include: {
      group: {
        include: {
          communityMetadata: true,
          communityPolicy: {
            include: {
              communityScope: {
                select: {
                  id: true,
                  kind: true,
                  name: true
                }
              }
            }
          },
          capabilitySnapshots: {
            orderBy: { checkedAt: 'desc' },
            take: 1
          }
        }
      }
    }
  },
  pluginInstances: {
    orderBy: [
      { pluginId: 'asc' },
      { scopeId: 'asc' }
    ]
  },
  pluginIdentityConfigs: {
    include: {
      identity: {
        select: {
          wid: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { pluginId: 'asc' },
      { createdAt: 'asc' }
    ]
  },
  pluginQuotaUsages: {
    include: {
      identity: {
        select: {
          wid: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { pluginId: 'asc' },
      { provider: 'asc' },
      { periodKind: 'asc' },
      { periodKey: 'asc' }
    ]
  },
  roleAssignments: {
    include: {
      identity: {
        select: {
          wid: true,
          displayName: true
        }
      },
      role: {
        select: {
          name: true
        }
      },
      grantedBy: {
        select: {
          wid: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { createdAt: 'asc' }
    ]
  },
  permissionOverrides: {
    include: {
      identity: {
        select: {
          wid: true,
          displayName: true
        }
      },
      permission: {
        select: {
          action: true
        }
      }
    },
    orderBy: [
      { createdAt: 'asc' }
    ]
  },
  flowSessions: {
    orderBy: [
      { updatedAt: 'desc' }
    ]
  },
  auditLogs: {
    include: {
      actor: {
        select: {
          wid: true,
          displayName: true
        }
      },
      group: {
        select: {
          chatId: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { createdAt: 'desc' }
    ],
    take: 10
  },
  accessRecords: {
    include: {
      identity: {
        select: {
          wid: true,
          displayName: true
        }
      },
      group: {
        select: {
          chatId: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { lastSeenAt: 'desc' }
    ]
  },
  communityPolicies: {
    include: {
      communityGroup: {
        select: {
          chatId: true,
          displayName: true
        }
      }
    },
    orderBy: [
      { updatedAt: 'desc' }
    ]
  },
  _count: {
    select: {
      groups: true
    }
  }
});

type ScopeRecord = Prisma.ScopeGetPayload<{ include: typeof scopeInclude }>;
type ScopeDumpRecord = Prisma.ScopeGetPayload<{ include: typeof scopeDumpInclude }>;
type PluginDataRecordRow = Prisma.PluginDataRecordGetPayload<Record<string, never>>;
type LanguagePackInstallationRow = Prisma.LanguagePackInstallationGetPayload<Record<string, never>>;
type LocalePreferenceRow = Prisma.LocalePreferenceGetPayload<Record<string, never>>;
type ActionRateLimitRow = Prisma.ActionRateLimitGetPayload<Record<string, never>>;

export interface ScopeGroupSummary {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: EnrollmentStatus;
  managementMode: ManagementMode;
}

export interface ScopeChildSummary {
  id: string;
  kind: ScopeKind;
  name: string;
}

export interface ScopeSummary {
  id: string;
  kind: ScopeKind;
  name: string;
  parentScopeId?: string | undefined;
  parentName?: string | undefined;
  groupCount: number;
  createdAt: Date;
}

export interface ScopeDetail extends ScopeSummary {
  children: ScopeChildSummary[];
  groups: ScopeGroupSummary[];
}

export interface ScopeDumpIdentitySummary {
  wid: string;
  displayName?: string | null | undefined;
}

export interface ScopeDumpGroupSummary extends ScopeGroupSummary {
  createdAt?: Date | undefined;
  updatedAt?: Date | undefined;
  communityMetadata?: {
    linkedParentChatId?: string | null | undefined;
    isCommunity?: boolean | null | undefined;
    isCommunityAnnounce?: boolean | null | undefined;
    metadataSource: string;
    observedAt: Date;
  } | null | undefined;
  communityPolicy?: {
    enabled: boolean;
    communityScopeId?: string | null | undefined;
    communityScopeName?: string | null | undefined;
    createdAt: Date;
    updatedAt: Date;
  } | null | undefined;
  latestCapability?: {
    botIsMember: boolean;
    botIsAdmin: boolean;
    canSend: boolean;
    canChangeInfo: boolean;
    canAddMembers: boolean;
    canRemoveMembers: boolean;
    canPromoteDemote: boolean;
    canDeleteMessages: boolean;
    canApproveMembers: boolean;
    canManageInvite: boolean;
    canSetSubject: boolean;
    canSetDescription: boolean;
    checkedAt: Date;
  } | undefined;
}

export interface ScopeDumpPluginInstance {
  pluginId: string;
  enabled: boolean;
  configJson: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpPluginIdentityConfig {
  pluginId: string;
  identity: ScopeDumpIdentitySummary;
  configJson: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpPluginQuotaUsage {
  pluginId: string;
  identity: ScopeDumpIdentitySummary;
  provider: string;
  periodKind: string;
  periodKey: string;
  scopeKey: string;
  requestCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpPluginDataRecord {
  pluginId: string;
  key: string;
  valueJson: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpRoleAssignment {
  identity: ScopeDumpIdentitySummary;
  roleName: string;
  grantedBy?: ScopeDumpIdentitySummary | undefined;
  expiresAt?: Date | null | undefined;
  createdAt: Date;
  revokedAt?: Date | null | undefined;
}

export interface ScopeDumpPermissionOverride {
  identity: ScopeDumpIdentitySummary;
  permissionAction: string;
  effect: string;
  expiresAt?: Date | null | undefined;
  createdAt: Date;
}

export interface ScopeDumpLanguagePack {
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  source?: string | null | undefined;
  enabled: boolean;
  installedAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpLocalePreference {
  locale: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpAccessRecord {
  identity: ScopeDumpIdentitySummary;
  plane: string;
  sourceKind: string;
  sourceId?: string | null | undefined;
  group?: {
    chatId: string;
    displayName: string;
  } | null | undefined;
  active: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

export interface ScopeDumpFlowSession {
  flowType: string;
  chatId: string;
  originChatId?: string | null | undefined;
  conversationChatId?: string | null | undefined;
  identityId: string;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpActionRateLimit {
  actorWid: string;
  action: string;
  scopeKey: string;
  lastAttemptAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpCommunityPolicy {
  communityGroup: {
    chatId: string;
    displayName: string;
  };
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScopeDumpAuditLog {
  id: string;
  actor?: ScopeDumpIdentitySummary | null | undefined;
  group?: {
    chatId: string;
    displayName: string;
  } | null | undefined;
  action: string;
  targetJson?: Prisma.JsonValue | null | undefined;
  metadataJson?: Prisma.JsonValue | null | undefined;
  createdAt: Date;
}

export interface ScopeDump extends ScopeSummary {
  createdBy?: ScopeDumpIdentitySummary | undefined;
  children: ScopeChildSummary[];
  groups: ScopeDumpGroupSummary[];
  pluginInstances: ScopeDumpPluginInstance[];
  pluginIdentityConfigs: ScopeDumpPluginIdentityConfig[];
  pluginQuotaUsages: ScopeDumpPluginQuotaUsage[];
  pluginDataRecords: ScopeDumpPluginDataRecord[];
  roleAssignments: ScopeDumpRoleAssignment[];
  permissionOverrides: ScopeDumpPermissionOverride[];
  languagePacks: ScopeDumpLanguagePack[];
  localePreferences: ScopeDumpLocalePreference[];
  accessRecords: ScopeDumpAccessRecord[];
  flowSessions: ScopeDumpFlowSession[];
  actionRateLimits: ScopeDumpActionRateLimit[];
  communityPolicies: ScopeDumpCommunityPolicy[];
  auditLogs: ScopeDumpAuditLog[];
}

export interface ScopeTreeNode extends ScopeSummary {
  children: ScopeTreeNode[];
  cycle?: boolean | undefined;
}

export interface ScopeTree {
  roots: ScopeTreeNode[];
}

export interface ScopeDeleteOptions {
  detachGroups?: boolean | undefined;
  deleteChildren?: boolean | undefined;
  clearPluginConfig?: boolean | undefined;
  clearPermissions?: boolean | undefined;
  clearRuntimeData?: boolean | undefined;
  confirm?: boolean | undefined;
}

export interface ScopeDeleteBlockers {
  children: number;
  groups: number;
  pluginInstances: number;
  pluginIdentityConfigs: number;
  pluginDataRecords: number;
  roleAssignments: number;
  permissionOverrides: number;
  languagePackInstallations: number;
  localePreferences: number;
}

export interface ScopeDeleteResult {
  deleted: boolean;
  scopeId: string;
  blockers: ScopeDeleteBlockers;
  deletedScopeIds: string[];
}

export class ScopeManager {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botInstanceId: string = resolveBotInstanceId()
  ) {}

  async listScopes(): Promise<ScopeSummary[]> {
    const scopes = await this.loadScopes();
    return sortScopes(scopes.map(toSummary));
  }

  async getScope(scopeId: string): Promise<ScopeDetail | null> {
    const scope = await this.db.scope.findUnique({
      where: { id: scopeId },
      include: scopeInclude
    });
    if (!scope || scope.botInstanceId !== this.botInstanceId) {
      return null;
    }
    return {
      ...toSummary(scope),
      children: [...scope.children].sort(compareScopeLike).map((child) => ({
        id: child.id,
        kind: child.kind,
        name: child.name
      })),
      groups: scope.groups
        .map((link) => ({
          id: link.group.id,
          chatId: link.group.chatId,
          displayName: link.group.displayName,
          enrollmentStatus: link.group.enrollmentStatus,
          managementMode: link.group.managementMode
        }))
        .sort(compareGroups)
    };
  }

  async dumpScopes(scopeId?: string | undefined): Promise<ScopeDump[] | null> {
    const scopes = await this.db.scope.findMany({
      where: {
        botInstanceId: this.botInstanceId,
        ...(scopeId ? { id: scopeId } : {})
      },
      include: scopeDumpInclude,
      orderBy: [
        { kind: 'asc' },
        { name: 'asc' },
        { id: 'asc' }
      ]
    });
    if (scopeId && scopes.length === 0) {
      return null;
    }
    if (scopes.length === 0) {
      return [];
    }

    const scopeIds = scopes.map((scope) => scope.id);
    const [pluginDataRecords, languagePacks, localePreferences, actionRateLimits] = await Promise.all([
      this.optionalPluginDataRecords(scopeIds),
      this.optionalLanguagePacks(scopeIds),
      this.optionalLocalePreferences(scopeIds),
      this.optionalActionRateLimits(scopeIds)
    ]);

    const pluginDataByScope = groupBy(pluginDataRecords, (row) => row.scopeId ?? '');
    const languagePacksByScope = groupBy(languagePacks, (row) => row.scopeId);
    const localePreferencesByScope = groupBy(localePreferences, (row) => row.subjectId);
    const actionRateLimitsByScope = groupBy(actionRateLimits, (row) => row.scopeId ?? '');

    return sortScopes(scopes.map(toSummary)).map((summary) => {
      const scope = scopes.find((candidate) => candidate.id === summary.id)!;
      return toDump(
        scope,
        pluginDataByScope.get(scope.id) ?? [],
        languagePacksByScope.get(scope.id) ?? [],
        localePreferencesByScope.get(scope.id) ?? [],
        actionRateLimitsByScope.get(scope.id) ?? []
      );
    });
  }

  async buildTree(rootScopeId?: string | undefined): Promise<ScopeTree | null> {
    const scopes = sortScopes((await this.loadScopes()).map(toSummary));
    const byId = new Map(scopes.map((scope) => [scope.id, scope]));
    if (rootScopeId && !byId.has(rootScopeId)) {
      return null;
    }

    const childrenByParent = new Map<string, ScopeSummary[]>();
    for (const scope of scopes) {
      if (!scope.parentScopeId) {
        continue;
      }
      const siblings = childrenByParent.get(scope.parentScopeId) ?? [];
      siblings.push(scope);
      childrenByParent.set(scope.parentScopeId, siblings);
    }
    for (const siblings of childrenByParent.values()) {
      siblings.sort(compareScopeLike);
    }

    const expanded = new Set<string>();
    const roots = rootScopeId
      ? [buildNode(byId.get(rootScopeId)!, childrenByParent, new Set(), expanded)]
      : scopes
        .filter((scope) => !scope.parentScopeId || !byId.has(scope.parentScopeId))
        .map((scope) => buildNode(scope, childrenByParent, new Set(), expanded));

    if (!rootScopeId) {
      for (const scope of scopes) {
        if (!expanded.has(scope.id)) {
          roots.push(buildNode(scope, childrenByParent, new Set(), expanded));
        }
      }
    }

    return { roots };
  }

  async deleteScope(scopeId: string, options: ScopeDeleteOptions = {}): Promise<ScopeDeleteResult | null> {
    const scope = await this.db.scope.findFirst({
      where: { id: scopeId, botInstanceId: this.botInstanceId },
      select: { id: true }
    });
    if (!scope) {
      return null;
    }

    const scopeIds = options.deleteChildren ? await this.descendantScopeIds(scopeId) : [scopeId];
    const blockers = await this.deleteBlockers(scopeIds);
    const unresolved = unresolvedBlockers(blockers, options);
    if (!options.confirm || unresolved.length > 0) {
      return {
        deleted: false,
        scopeId,
        blockers,
        deletedScopeIds: []
      };
    }

    await this.db.$transaction(async (tx) => {
      if (options.detachGroups) {
        await tx.scopeGroup.deleteMany({ where: { scopeId: { in: scopeIds } } });
      }
      if (options.clearPluginConfig) {
        await tx.pluginInstance.deleteMany({ where: { scopeId: { in: scopeIds } } });
        await tx.pluginIdentityConfig.deleteMany({ where: { botInstanceId: this.botInstanceId, scopeId: { in: scopeIds } } });
        await tx.pluginDataRecord.deleteMany({ where: { scopeId: { in: scopeIds } } });
      }
      if (options.clearPermissions) {
        await tx.roleAssignment.deleteMany({ where: { scopeId: { in: scopeIds } } });
        await tx.permissionOverride.deleteMany({ where: { scopeId: { in: scopeIds } } });
      }
      if (options.clearRuntimeData) {
        await tx.languagePackInstallation.deleteMany({
          where: { botInstanceId: this.botInstanceId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } }
        });
        await tx.localePreference.deleteMany({
          where: { botInstanceId: this.botInstanceId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } }
        });
      }
      await tx.scope.deleteMany({ where: { id: { in: scopeIds }, botInstanceId: this.botInstanceId } });
    });

    return {
      deleted: true,
      scopeId,
      blockers,
      deletedScopeIds: scopeIds
    };
  }

  private async loadScopes(): Promise<ScopeRecord[]> {
    return this.db.scope.findMany({
      where: { botInstanceId: this.botInstanceId },
      include: scopeInclude,
      orderBy: [
        { kind: 'asc' },
        { name: 'asc' },
        { id: 'asc' }
      ]
    });
  }

  private async descendantScopeIds(rootScopeId: string): Promise<string[]> {
    const all = await this.db.scope.findMany({
      where: { botInstanceId: this.botInstanceId },
      select: { id: true, parentScopeId: true }
    });
    const childrenByParent = new Map<string, string[]>();
    for (const scope of all) {
      if (!scope.parentScopeId) {
        continue;
      }
      const children = childrenByParent.get(scope.parentScopeId) ?? [];
      children.push(scope.id);
      childrenByParent.set(scope.parentScopeId, children);
    }
    const result: string[] = [];
    const pending = [rootScopeId];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (seen.has(next)) {
        continue;
      }
      seen.add(next);
      result.push(next);
      pending.push(...(childrenByParent.get(next) ?? []));
    }
    return result;
  }

  private async deleteBlockers(scopeIds: string[]): Promise<ScopeDeleteBlockers> {
    const [
      children,
      groups,
      pluginInstances,
      pluginIdentityConfigs,
      pluginDataRecords,
      roleAssignments,
      permissionOverrides,
      languagePackInstallations,
      localePreferences
    ] = await Promise.all([
      this.db.scope.count({ where: { parentScopeId: { in: scopeIds } } }),
      this.db.scopeGroup.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.pluginInstance.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.pluginIdentityConfig.count({ where: { botInstanceId: this.botInstanceId, scopeId: { in: scopeIds } } }),
      this.db.pluginDataRecord.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.roleAssignment.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.permissionOverride.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.languagePackInstallation.count({
        where: { botInstanceId: this.botInstanceId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } }
      }),
      this.db.localePreference.count({
        where: { botInstanceId: this.botInstanceId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } }
      })
    ]);
    return {
      children,
      groups,
      pluginInstances,
      pluginIdentityConfigs,
      pluginDataRecords,
      roleAssignments,
      permissionOverrides,
      languagePackInstallations,
      localePreferences
    };
  }

  private async optionalPluginDataRecords(scopeIds: string[]): Promise<PluginDataRecordRow[]> {
    const db = this.optionalModels();
    return db.pluginDataRecord?.findMany
      ? db.pluginDataRecord.findMany({
        where: { scopeId: { in: scopeIds } },
        orderBy: [
          { pluginId: 'asc' },
          { key: 'asc' }
        ]
      })
      : [];
  }

  private async optionalLanguagePacks(scopeIds: string[]): Promise<LanguagePackInstallationRow[]> {
    const db = this.optionalModels();
    return db.languagePackInstallation?.findMany
      ? db.languagePackInstallation.findMany({
        where: { botInstanceId: this.botInstanceId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } },
        orderBy: [
          { scopeId: 'asc' },
          { locale: 'asc' },
          { packId: 'asc' },
          { version: 'asc' }
        ]
      })
      : [];
  }

  private async optionalLocalePreferences(scopeIds: string[]): Promise<LocalePreferenceRow[]> {
    const db = this.optionalModels();
    return db.localePreference?.findMany
      ? db.localePreference.findMany({
        where: { botInstanceId: this.botInstanceId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } },
        orderBy: [
          { subjectId: 'asc' },
          { locale: 'asc' }
        ]
      })
      : [];
  }

  private async optionalActionRateLimits(scopeIds: string[]): Promise<ActionRateLimitRow[]> {
    const db = this.optionalModels();
    return db.actionRateLimit?.findMany
      ? db.actionRateLimit.findMany({
        where: { scopeId: { in: scopeIds } },
        orderBy: [
          { action: 'asc' },
          { actorWid: 'asc' }
        ]
      })
      : [];
  }

  private optionalModels(): PrismaClient & {
    pluginDataRecord?: PrismaClient['pluginDataRecord'] | undefined;
    languagePackInstallation?: PrismaClient['languagePackInstallation'] | undefined;
    localePreference?: PrismaClient['localePreference'] | undefined;
    actionRateLimit?: PrismaClient['actionRateLimit'] | undefined;
  } {
    return this.db as PrismaClient & {
      pluginDataRecord?: PrismaClient['pluginDataRecord'] | undefined;
      languagePackInstallation?: PrismaClient['languagePackInstallation'] | undefined;
      localePreference?: PrismaClient['localePreference'] | undefined;
      actionRateLimit?: PrismaClient['actionRateLimit'] | undefined;
    };
  }
}

function unresolvedBlockers(blockers: ScopeDeleteBlockers, options: ScopeDeleteOptions): string[] {
  const unresolved: string[] = [];
  if (blockers.children > 0 && !options.deleteChildren) {
    unresolved.push('children');
  }
  if (blockers.groups > 0 && !options.detachGroups) {
    unresolved.push('groups');
  }
  if ((blockers.pluginInstances > 0 || blockers.pluginIdentityConfigs > 0 || blockers.pluginDataRecords > 0) && !options.clearPluginConfig) {
    unresolved.push('pluginConfig');
  }
  if ((blockers.roleAssignments > 0 || blockers.permissionOverrides > 0) && !options.clearPermissions) {
    unresolved.push('permissions');
  }
  if ((blockers.languagePackInstallations > 0 || blockers.localePreferences > 0) && !options.clearRuntimeData) {
    unresolved.push('runtimeData');
  }
  return unresolved;
}

function buildNode(
  scope: ScopeSummary,
  childrenByParent: Map<string, ScopeSummary[]>,
  path: Set<string>,
  expanded: Set<string>
): ScopeTreeNode {
  if (path.has(scope.id)) {
    return { ...scope, children: [], cycle: true };
  }

  const nextPath = new Set(path);
  nextPath.add(scope.id);
  expanded.add(scope.id);
  return {
    ...scope,
    children: (childrenByParent.get(scope.id) ?? []).map((child) =>
      buildNode(child, childrenByParent, nextPath, expanded)
    )
  };
}

function toSummary(scope: ScopeRecord): ScopeSummary {
  return {
    id: scope.id,
    kind: scope.kind,
    name: scope.name,
    parentScopeId: scope.parentScopeId ?? undefined,
    parentName: scope.parent?.name,
    groupCount: scope._count.groups,
    createdAt: scope.createdAt
  };
}

function toDump(
  scope: ScopeDumpRecord,
  pluginDataRecords: PluginDataRecordRow[],
  languagePacks: LanguagePackInstallationRow[],
  localePreferences: LocalePreferenceRow[],
  actionRateLimits: ActionRateLimitRow[]
): ScopeDump {
  return {
    ...toSummary(scope),
    ...(scope.createdBy ? { createdBy: identitySummary(scope.createdBy) } : {}),
    children: asArray(scope.children).sort(compareScopeLike).map((child) => ({
      id: child.id,
      kind: child.kind,
      name: child.name
    })),
    groups: asArray(scope.groups)
      .map((link) => toDumpGroup(link.group))
      .sort(compareGroups),
    pluginInstances: asArray(scope.pluginInstances).map((instance) => ({
      pluginId: instance.pluginId,
      enabled: instance.enabled,
      configJson: instance.configJson,
      createdAt: instance.createdAt,
      updatedAt: instance.updatedAt
    })),
    pluginIdentityConfigs: asArray(scope.pluginIdentityConfigs).map((config) => ({
      pluginId: config.pluginId,
      identity: identitySummary(config.identity),
      configJson: config.configJson,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt
    })),
    pluginQuotaUsages: asArray(scope.pluginQuotaUsages).map((usage) => ({
      pluginId: usage.pluginId,
      identity: identitySummary(usage.identity),
      provider: usage.provider,
      periodKind: usage.periodKind,
      periodKey: usage.periodKey,
      scopeKey: usage.scopeKey,
      requestCount: usage.requestCount,
      createdAt: usage.createdAt,
      updatedAt: usage.updatedAt
    })),
    pluginDataRecords: pluginDataRecords.map((record) => ({
      pluginId: record.pluginId,
      key: record.key,
      valueJson: record.valueJson,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt
    })),
    roleAssignments: asArray(scope.roleAssignments).map((assignment) => ({
      identity: identitySummary(assignment.identity),
      roleName: assignment.role.name,
      ...(assignment.grantedBy ? { grantedBy: identitySummary(assignment.grantedBy) } : {}),
      expiresAt: assignment.expiresAt,
      createdAt: assignment.createdAt,
      revokedAt: assignment.revokedAt
    })),
    permissionOverrides: asArray(scope.permissionOverrides).map((override) => ({
      identity: identitySummary(override.identity),
      permissionAction: override.permission.action,
      effect: override.effect,
      expiresAt: override.expiresAt,
      createdAt: override.createdAt
    })),
    languagePacks: languagePacks.map((pack) => ({
      packId: pack.packId,
      version: pack.version,
      locale: pack.locale,
      displayName: pack.displayName,
      source: pack.source,
      enabled: pack.enabled,
      installedAt: pack.installedAt,
      updatedAt: pack.updatedAt
    })),
    localePreferences: localePreferences.map((preference) => ({
      locale: preference.locale,
      createdAt: preference.createdAt,
      updatedAt: preference.updatedAt
    })),
    accessRecords: asArray(scope.accessRecords).map((record) => ({
      identity: identitySummary(record.identity),
      plane: record.plane,
      sourceKind: record.sourceKind,
      sourceId: record.sourceId,
      group: record.group ? {
        chatId: record.group.chatId,
        displayName: record.group.displayName
      } : null,
      active: record.active,
      firstSeenAt: record.firstSeenAt,
      lastSeenAt: record.lastSeenAt
    })),
    flowSessions: asArray(scope.flowSessions).map((session) => ({
      flowType: session.flowType,
      chatId: session.chatId,
      originChatId: session.originChatId,
      conversationChatId: session.conversationChatId,
      identityId: session.identityId,
      status: session.status,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt
    })),
    actionRateLimits: actionRateLimits.map((rateLimit) => ({
      actorWid: rateLimit.actorWid,
      action: rateLimit.action,
      scopeKey: rateLimit.scopeKey,
      lastAttemptAt: rateLimit.lastAttemptAt,
      createdAt: rateLimit.createdAt,
      updatedAt: rateLimit.updatedAt
    })),
    communityPolicies: asArray(scope.communityPolicies).map((policy) => ({
      communityGroup: {
        chatId: policy.communityGroup.chatId,
        displayName: policy.communityGroup.displayName
      },
      enabled: policy.enabled,
      createdAt: policy.createdAt,
      updatedAt: policy.updatedAt
    })),
    auditLogs: asArray(scope.auditLogs).map((log) => ({
      id: log.id,
      actor: log.actor ? identitySummary(log.actor) : null,
      group: log.group ? {
        chatId: log.group.chatId,
        displayName: log.group.displayName
      } : null,
      action: log.action,
      targetJson: log.targetJson,
      metadataJson: log.metadataJson,
      createdAt: log.createdAt
    }))
  };
}

function toDumpGroup(group: ScopeDumpRecord['groups'][number]['group']): ScopeDumpGroupSummary {
  const latestCapability = group.capabilitySnapshots?.[0];
  return {
    id: group.id,
    chatId: group.chatId,
    displayName: group.displayName,
    enrollmentStatus: group.enrollmentStatus,
    managementMode: group.managementMode,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    communityMetadata: group.communityMetadata ? {
      linkedParentChatId: group.communityMetadata.linkedParentChatId,
      isCommunity: group.communityMetadata.isCommunity,
      isCommunityAnnounce: group.communityMetadata.isCommunityAnnounce,
      metadataSource: group.communityMetadata.metadataSource,
      observedAt: group.communityMetadata.observedAt
    } : null,
    communityPolicy: group.communityPolicy ? {
      enabled: group.communityPolicy.enabled,
      communityScopeId: group.communityPolicy.communityScopeId,
      communityScopeName: group.communityPolicy.communityScope?.name,
      createdAt: group.communityPolicy.createdAt,
      updatedAt: group.communityPolicy.updatedAt
    } : null,
    ...(latestCapability ? {
      latestCapability: {
        botIsMember: latestCapability.botIsMember,
        botIsAdmin: latestCapability.botIsAdmin,
        canSend: latestCapability.canSend,
        canChangeInfo: latestCapability.canChangeInfo,
        canAddMembers: latestCapability.canAddMembers,
        canRemoveMembers: latestCapability.canRemoveMembers,
        canPromoteDemote: latestCapability.canPromoteDemote,
        canDeleteMessages: latestCapability.canDeleteMessages,
        canApproveMembers: latestCapability.canApproveMembers,
        canManageInvite: latestCapability.canManageInvite,
        canSetSubject: latestCapability.canSetSubject,
        canSetDescription: latestCapability.canSetDescription,
        checkedAt: latestCapability.checkedAt
      }
    } : {})
  };
}

function asArray<T>(value: T[] | undefined): T[] {
  return value ?? [];
}

function identitySummary(identity: { wid: string; displayName?: string | null | undefined }): ScopeDumpIdentitySummary {
  return {
    wid: identity.wid,
    displayName: identity.displayName
  };
}

function groupBy<T>(rows: T[], keyFor: (row: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyFor(row);
    const bucket = grouped.get(key) ?? [];
    bucket.push(row);
    grouped.set(key, bucket);
  }
  return grouped;
}

function sortScopes(scopes: ScopeSummary[]): ScopeSummary[] {
  return [...scopes].sort(compareScopeLike);
}

function compareScopeLike(
  left: Pick<ScopeSummary, 'kind' | 'name' | 'id'>,
  right: Pick<ScopeSummary, 'kind' | 'name' | 'id'>
): number {
  return left.kind.localeCompare(right.kind) ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id);
}

function compareGroups(left: ScopeGroupSummary, right: ScopeGroupSummary): number {
  return left.displayName.localeCompare(right.displayName) ||
    left.chatId.localeCompare(right.chatId) ||
    left.id.localeCompare(right.id);
}
