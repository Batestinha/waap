import { ScopeClockService, ScopeClockResolutionError, scopeTimezoneSchema, type ScopeTimezoneResolution } from './scopeClock';
import { readProfilesMode } from '../units/unitResolver';
import { resolveAssistantScopeLocality, type AssistantScopeLocality } from '../../nlAssistant/aiRouting';
import { LocalePreferenceSubjectKind, Prisma, BotProfileKind, type EnrollmentStatus, type ManagementMode, type PrismaClient } from '@prisma/client';
import type { ChatArchivePolicy } from '../../chatArchive';
import { CHAT_ARCHIVE_POLICY_SETTING_KEY } from '../../config/configModel';
import { prisma } from '../../db/prisma';
import { resolveWhatsAppAccountId } from '../../tenancy/accountTenant';

const scopeInclude = Prisma.validator<Prisma.BotProfileInclude>()({
  assistantAiPolicy: {
    select: {
      locality: true
    }
  },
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
  chats: {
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
      chats: true,
      pluginInstances: true
    }
  }
});

const scopeDumpInclude = Prisma.validator<Prisma.BotProfileInclude>()({
  assistantAiPolicy: {
    select: {
      locality: true
    }
  },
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
  chats: {
    include: {
      group: {
        include: {
          communityMetadata: true,
          topologyCoverageGrants: {
            orderBy: { updatedAt: 'desc' },
            take: 1,
            select: { enabled: true, createdAt: true, updatedAt: true }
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
      { botProfileId: 'asc' }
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
  _count: {
    select: {
      chats: true,
      pluginInstances: true
    }
  }
});

type ScopeRecord = Prisma.BotProfileGetPayload<{ include: typeof scopeInclude }>;
/** Roles, exceptions and access records belong to the unit with the profile's id (Bot Profiles units). */
const unitDumpInclude = Prisma.validator<Prisma.UnitInclude>()({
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
});

type ScopeDumpRecord = Prisma.BotProfileGetPayload<{ include: typeof scopeDumpInclude }>;
type UnitDumpRecord = Prisma.UnitGetPayload<{ include: typeof unitDumpInclude }>;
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
  directlyAttached: boolean;
  inheritedFromCommunityGroupId?: string | null | undefined;
}

export interface ScopeChildSummary {
  id: string;
  kind: BotProfileKind;
  name: string;
}

export interface ScopeSummary {
  /** This scope's own AI rule; `effectiveAiLocality` also counts its ancestors. */
  aiLocality?: AssistantScopeLocality | undefined;
  effectiveAiLocality?: AssistantScopeLocality | undefined;
  timezoneError?: string | undefined;
  timezone?: string | null | undefined;
  configuredTimezone?: string | null | undefined;
  effectiveTimezone?: string | undefined;
  timezoneSource?: ScopeTimezoneResolution['timezoneSource'] | undefined;
  id: string;
  kind: BotProfileKind;
  name: string;
  parentScopeId?: string | undefined;
  parentName?: string | undefined;
  groupCount: number;
  pluginCount: number;
  roleAssignmentCount: number;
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
  coveragePolicy?: {
    enabled: boolean;
    createdAt: Date;
    updatedAt: Date;
  } | null | undefined;
  latestCapability?: {
    botIsMember: boolean;
    botIsAdmin: boolean;
    botIsSuperAdmin: boolean;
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
  actorIdentityId: string;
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
  actionRateLimits: number;
  chatArchivePolicies: number;
}

export interface ScopeDeleteResult {
  deleted: boolean;
  scopeId: string;
  blockers: ScopeDeleteBlockers;
  deletedScopeIds: string[];
}

export interface ScopeRenameResult {
  id: string;
  kind: BotProfileKind;
  previousName: string;
  name: string;
}

export class ScopeRenameGlobalScopeError extends Error {
  constructor(scopeId: string) {
    super(`Cannot rename bot-wide settings: ${scopeId}`);
    this.name = 'ScopeRenameGlobalScopeError';
  }
}

export class ScopeManager {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId()
  ) {}

  async listScopes(): Promise<ScopeSummary[]> {
    const scopes = await this.loadScopes();
    const roles = await this.roleAssignmentCounts(scopes.map((scope) => scope.id));
    return Promise.all(sortScopes(scopes.map((scope) => toSummary(scope, roles.get(scope.id) ?? 0)))
      .map(async (scope) => ({ ...scope, ...await this.timezoneMetadata(scope.id) })));
  }

  private clock() { return new ScopeClockService(this.db, this.whatsAppAccountId); }

  private async timezoneMetadata(scopeId: string): Promise<ScopeTimezoneResolution | { timezoneError: string }> {
    try { return await this.clock().resolve(scopeId); }
    catch (error) {
      // Keep damaged hierarchies inspectable while clock-dependent actions fail closed.
      if (error instanceof ScopeClockResolutionError) return { timezoneError: error.message };
      throw error;
    }
  }


  async setTimezone(scopeId: string, value: string | null): Promise<ScopeTimezoneResolution | null> {
    const timezone = value === null ? null : scopeTimezoneSchema.parse(value);
    const updated = await this.db.botProfile.updateMany({
      where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
      data: { timezone }
    });
    if (updated.count !== 1) return null;
    return this.clock().resolve(scopeId);
  }

  /** Keeps AI for this scope and its children on local models, or returns it to the task's own rule. */
  async setAiLocality(scopeId: string, locality: AssistantScopeLocality): Promise<{ aiLocality: AssistantScopeLocality; effectiveAiLocality: AssistantScopeLocality } | null> {
    const scope = await this.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { id: true } });
    if (!scope) return null;
    if (locality === 'local-only') {
      await this.db.assistantProfileAiPolicy.upsert({ where: { botProfileId: scopeId }, create: { botProfileId: scopeId, locality }, update: { locality } });
    } else {
      await this.db.assistantProfileAiPolicy.deleteMany({ where: { botProfileId: scopeId } });
    }
    return { aiLocality: locality, effectiveAiLocality: await resolveAssistantScopeLocality(this.db, scopeId) };
  }

  async getScope(scopeId: string): Promise<ScopeDetail | null> {
    const scope = await this.db.botProfile.findUnique({
      where: { id: scopeId },
      include: scopeInclude
    });
    // Bot Profiles v2: any profile the list shows (the shared library); never another bot's own defaults.
    if (!scope || (scope.whatsAppAccountId !== this.whatsAppAccountId
      && (scope.kind === BotProfileKind.GLOBAL || !(await readProfilesMode(this.db)).v2))) {
      return null;
    }
    return {
      ...toSummary(scope, (await this.roleAssignmentCounts([scope.id])).get(scope.id) ?? 0),
      effectiveAiLocality: await resolveAssistantScopeLocality(this.db, scope.id),
      ...await this.timezoneMetadata(scope.id),
      children: [...scope.children].sort(compareScopeLike).map((child) => ({
        id: child.id,
        kind: child.kind,
        name: child.name
      })),
      groups: scope.chats
        .map((link) => ({
          id: link.group.id,
          chatId: link.group.chatId,
          displayName: link.group.displayName,
          enrollmentStatus: link.group.enrollmentStatus,
          managementMode: link.group.enrollmentStatus === 'ENROLLED' ? ('MANAGE' as const) : ('OBSERVE' as const),
          directlyAttached: link.directlyAttached,
          inheritedFromCommunityGroupId: link.inheritedFromCommunityGroupId
        }))
        .sort(compareGroups)
    };
  }

  async getConsoleScope(scopeId: string) {
    const scope = await this.getScope(scopeId);
    if (!scope) {
      return null;
    }
    const [
      pluginInstances,
      pluginIdentityConfigs,
      pluginQuotaUsages,
      roleAssignments,
      permissionOverrides,
      languagePacks,
      localePreferences
    ] = await Promise.all([
      this.db.pluginInstance.findMany({
        where: { botProfileId: scopeId },
        select: { pluginId: true, enabled: true },
        orderBy: [{ pluginId: 'asc' }]
      }),
      this.db.pluginIdentityConfig.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, botProfileId: scopeId },
        select: { pluginId: true },
        orderBy: [{ pluginId: 'asc' }]
      }),
      this.db.pluginQuotaUsage.findMany({
        where: { scopeId },
        select: {
          pluginId: true,
          identity: { select: { wid: true, displayName: true } },
          provider: true,
          periodKind: true,
          periodKey: true,
          scopeKey: true,
          requestCount: true,
          createdAt: true,
          updatedAt: true
        },
        orderBy: [
          { pluginId: 'asc' },
          { provider: 'asc' },
          { periodKind: 'asc' },
          { periodKey: 'asc' }
        ]
      }),
      this.db.roleAssignment.findMany({
        where: { scopeId },
        select: {
          identity: { select: { wid: true, displayName: true } },
          role: { select: { name: true } },
          grantedBy: { select: { wid: true, displayName: true } },
          expiresAt: true,
          createdAt: true,
          revokedAt: true
        },
        orderBy: [{ createdAt: 'asc' }]
      }),
      this.db.permissionOverride.findMany({
        where: { scopeId },
        select: {
          identity: { select: { wid: true, displayName: true } },
          permission: { select: { action: true } },
          effect: true,
          expiresAt: true,
          createdAt: true
        },
        orderBy: [{ createdAt: 'asc' }]
      }),
      this.optionalLanguagePacks([scopeId]),
      this.optionalLocalePreferences([scopeId])
    ]);

    return {
      ...scope,
      pluginInstances,
      pluginIdentityConfigs,
      pluginQuotaUsages: pluginQuotaUsages.map((usage) => ({
        ...usage,
        identity: identitySummary(usage.identity)
      })),
      roleAssignments: roleAssignments.map((assignment) => ({
        identity: identitySummary(assignment.identity),
        roleName: assignment.role.name,
        ...(assignment.grantedBy ? { grantedBy: identitySummary(assignment.grantedBy) } : {}),
        expiresAt: assignment.expiresAt,
        createdAt: assignment.createdAt,
        revokedAt: assignment.revokedAt
      })),
      permissionOverrides: permissionOverrides.map((override) => ({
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
        subjectId: preference.subjectId,
        locale: preference.locale,
        createdAt: preference.createdAt,
        updatedAt: preference.updatedAt
      }))
    };
  }

  async dumpScopes(scopeId?: string | undefined): Promise<ScopeDump[] | null> {
    const scopes = await this.db.botProfile.findMany({
      where: {
        whatsAppAccountId: this.whatsAppAccountId,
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
    const [units, pluginDataRecords, languagePacks, localePreferences, actionRateLimits] = await Promise.all([
      this.optionalUnits(scopeIds),
      this.optionalPluginDataRecords(scopeIds),
      this.optionalLanguagePacks(scopeIds),
      this.optionalLocalePreferences(scopeIds),
      this.optionalActionRateLimits(scopeIds)
    ]);

    const pluginDataByScope = groupBy(pluginDataRecords, (row) => row.scopeId ?? '');
    const languagePacksByScope = groupBy(languagePacks, (row) => row.scopeId);
    const localePreferencesByScope = groupBy(localePreferences, (row) => row.subjectId);
    const actionRateLimitsByScope = groupBy(actionRateLimits, (row) => row.scopeId ?? '');

    const unitsById = new Map(units.map((unit) => [unit.id, unit]));
    return Promise.all(sortScopes(scopes.map((scope) => toSummary(scope, unitsById.get(scope.id)?.roleAssignments.length ?? 0))).map(async (summary) => {
      const scope = scopes.find((candidate) => candidate.id === summary.id)!;
      return { ...toDump(
        scope,
        unitsById.get(scope.id),
        pluginDataByScope.get(scope.id) ?? [],
        languagePacksByScope.get(scope.id) ?? [],
        localePreferencesByScope.get(scope.id) ?? [],
        actionRateLimitsByScope.get(scope.id) ?? []
      ), ...await this.timezoneMetadata(scope.id) };
    }));
  }

  async buildTree(rootScopeId?: string | undefined): Promise<ScopeTree | null> {
    const scopes = await this.listScopes();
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

  /**
   * Whether people in any group of this collection count as its members (one welcome per person, member
   * preferences, inheritance). The GLOBAL scope never is one.
   */
  async setMemberCollection(scopeId: string, memberCollection: boolean): Promise<{ id: string; name: string; memberCollection: boolean } | null> {
    const scope = await this.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { id: true, kind: true } });
    if (!scope) return null;
    if (scope.kind === BotProfileKind.GLOBAL) throw new ScopeRenameGlobalScopeError(scopeId);
    return this.db.botProfile.update({ where: { id: scope.id }, data: { memberCollection }, select: { id: true, name: true, memberCollection: true } });
  }

  async renameScope(scopeId: string, name: string): Promise<ScopeRenameResult | null> {
    const nextName = name.trim();
    if (!nextName) {
      throw new Error('Enter a name for the Bot Profile.');
    }

    const scope = await this.db.botProfile.findFirst({
      where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
      select: { id: true, kind: true, name: true }
    });
    if (!scope) {
      return null;
    }
    if (scope.kind === BotProfileKind.GLOBAL) {
      throw new ScopeRenameGlobalScopeError(scopeId);
    }

    const updated = await this.db.botProfile.update({
      where: { id: scope.id },
      data: { name: nextName },
      select: { id: true, kind: true, name: true }
    });
    return {
      id: updated.id,
      kind: updated.kind,
      previousName: scope.name,
      name: updated.name
    };
  }

  async deleteScope(scopeId: string, options: ScopeDeleteOptions = {}): Promise<ScopeDeleteResult | null> {
    const scope = await this.db.botProfile.findFirst({
      where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
      select: { id: true }
    });
    if (!scope) {
      return null;
    }

    const scopeIds = await this.descendantScopeIds(scopeId);
    const blockers = await this.deleteBlockers(scopeIds);
    if (!options.confirm) {
      return {
        deleted: false,
        scopeId,
        blockers,
        deletedScopeIds: []
      };
    }

    await this.db.$transaction(async (tx) => {
      await tx.chatProfile.deleteMany({ where: { botProfileId: { in: scopeIds } } });
      await tx.pluginInstance.deleteMany({ where: { botProfileId: { in: scopeIds } } });
      await tx.pluginIdentityConfig.deleteMany({ where: { whatsAppAccountId: this.whatsAppAccountId, botProfileId: { in: scopeIds } } });
      await tx.pluginDataRecord.deleteMany({ where: { scopeId: { in: scopeIds } } });
      await tx.roleAssignment.deleteMany({ where: { scopeId: { in: scopeIds } } });
      await tx.permissionOverride.deleteMany({ where: { scopeId: { in: scopeIds } } });
      await tx.actionRateLimit.deleteMany({ where: { scopeId: { in: scopeIds } } });
      await tx.languagePackInstallation.deleteMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } }
      });
      await tx.localePreference.deleteMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } }
      });
      await this.pruneChatArchiveScopeReferences(tx, scopeIds);
      await tx.botProfile.deleteMany({ where: { id: { in: scopeIds }, whatsAppAccountId: this.whatsAppAccountId } });
    });

    return {
      deleted: true,
      scopeId,
      blockers,
      deletedScopeIds: scopeIds
    };
  }

  private async loadScopes(): Promise<ScopeRecord[]> {
    // Bot Profiles v2: the shared library (every profile but other bots' own defaults).
    const shared = (await readProfilesMode(this.db)).v2;
    return this.db.botProfile.findMany({
      where: shared
        ? { OR: [{ whatsAppAccountId: this.whatsAppAccountId }, { kind: { not: BotProfileKind.GLOBAL } }] }
        : { whatsAppAccountId: this.whatsAppAccountId },
      include: scopeInclude,
      orderBy: [
        { kind: 'asc' },
        { name: 'asc' },
        { id: 'asc' }
      ]
    });
  }

  private async descendantScopeIds(rootScopeId: string): Promise<string[]> {
    const all = await this.db.botProfile.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId },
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
      localePreferences,
      actionRateLimits,
      chatArchivePolicies
    ] = await Promise.all([
      this.db.botProfile.count({ where: { parentScopeId: { in: scopeIds } } }),
      this.db.chatProfile.count({ where: { botProfileId: { in: scopeIds } } }),
      this.db.pluginInstance.count({ where: { botProfileId: { in: scopeIds } } }),
      this.db.pluginIdentityConfig.count({ where: { whatsAppAccountId: this.whatsAppAccountId, botProfileId: { in: scopeIds } } }),
      this.db.pluginDataRecord.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.roleAssignment.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.permissionOverride.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.languagePackInstallation.count({
        where: { whatsAppAccountId: this.whatsAppAccountId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } }
      }),
      this.db.localePreference.count({
        where: { whatsAppAccountId: this.whatsAppAccountId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } }
      }),
      this.db.actionRateLimit.count({ where: { scopeId: { in: scopeIds } } }),
      this.countChatArchiveScopeReferences(scopeIds)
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
      localePreferences,
      actionRateLimits,
      chatArchivePolicies
    };
  }

  private async countChatArchiveScopeReferences(scopeIds: string[]): Promise<number> {
    const settings = await this.db.runtimeSetting.findMany({
      where: this.chatArchivePolicySettingWhere(),
      select: { valueJson: true }
    });
    return settings.filter((setting) =>
      pruneChatArchivePolicyScopeReferences(setting.valueJson, scopeIds) !== undefined
    ).length;
  }

  private async pruneChatArchiveScopeReferences(
    tx: Pick<PrismaClient, 'runtimeSetting'>,
    scopeIds: string[]
  ): Promise<void> {
    const settings = await tx.runtimeSetting.findMany({
      where: this.chatArchivePolicySettingWhere(),
      select: {
        id: true,
        valueJson: true
      }
    });
    for (const setting of settings) {
      const next = pruneChatArchivePolicyScopeReferences(setting.valueJson, scopeIds);
      if (!next) {
        continue;
      }
      await tx.runtimeSetting.update({
        where: { id: setting.id },
        data: { valueJson: next as Prisma.InputJsonValue }
      });
    }
  }

  private chatArchivePolicySettingWhere(): Prisma.RuntimeSettingWhereInput {
    return {
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      OR: [
        { whatsAppAccountId: this.whatsAppAccountId },
        { whatsAppAccountId: null }
      ]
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

  /** Roles held in each profile's unit (same id), revoked ones included, as the profile list has always counted. */
  private async roleAssignmentCounts(scopeIds: string[]): Promise<Map<string, number>> {
    const db = this.optionalModels();
    if (!scopeIds.length || !db.roleAssignment?.groupBy) return new Map();
    const rows = await db.roleAssignment.groupBy({ by: ['scopeId'], where: { scopeId: { in: scopeIds } }, _count: { _all: true } });
    return new Map(rows.map((row) => [row.scopeId, row._count._all]));
  }

  private async optionalUnits(scopeIds: string[]): Promise<UnitDumpRecord[]> {
    const db = this.optionalModels();
    return db.unit?.findMany ? db.unit.findMany({ where: { id: { in: scopeIds } }, include: unitDumpInclude }) : [];
  }

  private async optionalLanguagePacks(scopeIds: string[]): Promise<LanguagePackInstallationRow[]> {
    const db = this.optionalModels();
    return db.languagePackInstallation?.findMany
      ? db.languagePackInstallation.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } },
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
        where: { whatsAppAccountId: this.whatsAppAccountId, subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } },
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
          { actorIdentityId: 'asc' }
        ]
      })
      : [];
  }

  private optionalModels(): PrismaClient & {
    roleAssignment?: PrismaClient['roleAssignment'] | undefined;
    unit?: PrismaClient['unit'] | undefined;
    pluginDataRecord?: PrismaClient['pluginDataRecord'] | undefined;
    languagePackInstallation?: PrismaClient['languagePackInstallation'] | undefined;
    localePreference?: PrismaClient['localePreference'] | undefined;
    actionRateLimit?: PrismaClient['actionRateLimit'] | undefined;
  } {
    return this.db as PrismaClient & {
    roleAssignment?: PrismaClient['roleAssignment'] | undefined;
    unit?: PrismaClient['unit'] | undefined;
      pluginDataRecord?: PrismaClient['pluginDataRecord'] | undefined;
      languagePackInstallation?: PrismaClient['languagePackInstallation'] | undefined;
      localePreference?: PrismaClient['localePreference'] | undefined;
      actionRateLimit?: PrismaClient['actionRateLimit'] | undefined;
    };
  }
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

function toSummary(scope: ScopeRecord | ScopeDumpRecord, roleAssignmentCount: number): ScopeSummary {
  return {
    id: scope.id,
    kind: scope.kind,
    name: scope.name,
    timezone: scope.timezone ?? null,
    configuredTimezone: scope.timezone ?? null,
    aiLocality: scope.assistantAiPolicy?.locality === 'local-only' ? 'local-only' : 'any',
    parentScopeId: scope.parentScopeId ?? undefined,
    parentName: scope.parent?.name,
    groupCount: scope._count.chats,
    pluginCount: scope._count.pluginInstances,
    roleAssignmentCount,
    createdAt: scope.createdAt
  };
}

function toDump(
  scope: ScopeDumpRecord,
  unit: UnitDumpRecord | undefined,
  pluginDataRecords: PluginDataRecordRow[],
  languagePacks: LanguagePackInstallationRow[],
  localePreferences: LocalePreferenceRow[],
  actionRateLimits: ActionRateLimitRow[]
): ScopeDump {
  return {
    ...toSummary(scope, unit?.roleAssignments.length ?? 0),
    ...(scope.createdBy ? { createdBy: identitySummary(scope.createdBy) } : {}),
    children: asArray(scope.children).sort(compareScopeLike).map((child) => ({
      id: child.id,
      kind: child.kind,
      name: child.name
    })),
    groups: asArray(scope.chats)
      .map(toDumpGroup)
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
    roleAssignments: asArray(unit?.roleAssignments).map((assignment) => ({
      identity: identitySummary(assignment.identity),
      roleName: assignment.role.name,
      ...(assignment.grantedBy ? { grantedBy: identitySummary(assignment.grantedBy) } : {}),
      expiresAt: assignment.expiresAt,
      createdAt: assignment.createdAt,
      revokedAt: assignment.revokedAt
    })),
    permissionOverrides: asArray(unit?.permissionOverrides).map((override) => ({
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
    accessRecords: asArray(unit?.accessRecords).map((record) => ({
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
      actorIdentityId: rateLimit.actorIdentityId,
      action: rateLimit.action,
      scopeKey: rateLimit.scopeKey,
      lastAttemptAt: rateLimit.lastAttemptAt,
      createdAt: rateLimit.createdAt,
      updatedAt: rateLimit.updatedAt
    })),
    // The visible inheritance state of a root is its coverage grant.
    communityPolicies: asArray(scope.chats)
      .filter((link) => link.directlyAttached && link.group.topologyCoverageGrants?.[0])
      .map((link) => ({
      communityGroup: {
        chatId: link.group.chatId,
        displayName: link.group.displayName
      },
      enabled: link.group.topologyCoverageGrants![0]!.enabled,
      createdAt: link.group.topologyCoverageGrants![0]!.createdAt,
      updatedAt: link.group.topologyCoverageGrants![0]!.updatedAt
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

function toDumpGroup(link: ScopeDumpRecord['chats'][number]): ScopeDumpGroupSummary {
  const group = link.group;
  const latestCapability = group.capabilitySnapshots?.[0];
  return {
    id: group.id,
    chatId: group.chatId,
    displayName: group.displayName,
    enrollmentStatus: group.enrollmentStatus,
    managementMode: group.enrollmentStatus === 'ENROLLED' ? 'MANAGE' : 'OBSERVE',
    directlyAttached: link.directlyAttached,
    inheritedFromCommunityGroupId: link.inheritedFromCommunityGroupId,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    communityMetadata: group.communityMetadata ? {
      linkedParentChatId: group.communityMetadata.linkedParentChatId,
      isCommunity: group.communityMetadata.isCommunity,
      isCommunityAnnounce: group.communityMetadata.isCommunityAnnounce,
      metadataSource: group.communityMetadata.metadataSource,
      observedAt: group.communityMetadata.observedAt
    } : null,
    coveragePolicy: group.topologyCoverageGrants?.[0] ? {
      enabled: group.topologyCoverageGrants[0].enabled,
      createdAt: group.topologyCoverageGrants[0].createdAt,
      updatedAt: group.topologyCoverageGrants[0].updatedAt
    } : null,
    ...(latestCapability ? {
      latestCapability: {
        botIsMember: latestCapability.botIsMember,
        botIsAdmin: latestCapability.botIsAdmin,
        botIsSuperAdmin: latestCapability.botIsSuperAdmin,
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

function pruneChatArchivePolicyScopeReferences(
  value: Prisma.JsonValue,
  scopeIds: string[]
): ChatArchivePolicy | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const deletedScopeIds = new Set(scopeIds);
  const next: Record<string, unknown> = { ...value };
  let changed = false;

  if (Array.isArray(value.scopeIds)) {
    const prunedScopeIds = value.scopeIds.filter((scopeId) => (
      !(typeof scopeId === 'string' && deletedScopeIds.has(scopeId.trim()))
    ));
    if (prunedScopeIds.length !== value.scopeIds.length) {
      next.scopeIds = prunedScopeIds;
      changed = true;
    }
  }

  if (isPlainRecord(value.scopePolicies)) {
    const entries = Object.entries(value.scopePolicies)
      .filter(([scopeId]) => !deletedScopeIds.has(scopeId.trim()));
    if (entries.length !== Object.keys(value.scopePolicies).length) {
      next.scopePolicies = Object.fromEntries(entries);
      changed = true;
    }
  }

  return changed ? next as ChatArchivePolicy : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
