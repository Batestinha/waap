import { LocalePreferenceSubjectKind, Prisma, type EnrollmentStatus, type ManagementMode, type PrismaClient, type ScopeKind } from '@prisma/client';
import { prisma } from '../../db/prisma';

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

type ScopeRecord = Prisma.ScopeGetPayload<{ include: typeof scopeInclude }>;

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
  constructor(private readonly db: PrismaClient = prisma) {}

  async listScopes(): Promise<ScopeSummary[]> {
    const scopes = await this.loadScopes();
    return sortScopes(scopes.map(toSummary));
  }

  async getScope(scopeId: string): Promise<ScopeDetail | null> {
    const scope = await this.db.scope.findUnique({
      where: { id: scopeId },
      include: scopeInclude
    });
    if (!scope) {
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
    const scope = await this.db.scope.findUnique({ where: { id: scopeId }, select: { id: true } });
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
        await tx.pluginIdentityConfig.deleteMany({ where: { scopeId: { in: scopeIds } } });
        await tx.pluginDataRecord.deleteMany({ where: { scopeId: { in: scopeIds } } });
      }
      if (options.clearPermissions) {
        await tx.roleAssignment.deleteMany({ where: { scopeId: { in: scopeIds } } });
        await tx.permissionOverride.deleteMany({ where: { scopeId: { in: scopeIds } } });
      }
      if (options.clearRuntimeData) {
        await tx.languagePackInstallation.deleteMany({ where: { scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } } });
        await tx.localePreference.deleteMany({ where: { subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } } });
      }
      await tx.scope.deleteMany({ where: { id: { in: scopeIds } } });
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
      include: scopeInclude,
      orderBy: [
        { kind: 'asc' },
        { name: 'asc' },
        { id: 'asc' }
      ]
    });
  }

  private async descendantScopeIds(rootScopeId: string): Promise<string[]> {
    const all = await this.db.scope.findMany({ select: { id: true, parentScopeId: true } });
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
      this.db.pluginIdentityConfig.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.pluginDataRecord.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.roleAssignment.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.permissionOverride.count({ where: { scopeId: { in: scopeIds } } }),
      this.db.languagePackInstallation.count({ where: { scopeKind: LocalePreferenceSubjectKind.SCOPE, scopeId: { in: scopeIds } } }),
      this.db.localePreference.count({ where: { subjectKind: LocalePreferenceSubjectKind.SCOPE, subjectId: { in: scopeIds } } })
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
