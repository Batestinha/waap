import { Prisma, type EnrollmentStatus, type ManagementMode, type PrismaClient, type ScopeKind } from '@prisma/client';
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
