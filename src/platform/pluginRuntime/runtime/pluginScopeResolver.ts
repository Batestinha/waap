import { EnrollmentStatus, type ManagementMode, type PrismaClient, type Scope } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';

export interface ResolvedPluginScope {
  scopeId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: ManagementMode;
}

export class PluginScopeResolver {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {}

  async resolveGroupScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: groupWid
        }
      },
      include: {
        communityMetadata: true,
        scopes: {
          orderBy: { id: 'asc' }
        }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return [];
    }
    const inheritedScopeId = await this.resolveCommunityInheritanceScopeForGroup(group);
    return uniqueBy([
      ...(inheritedScopeId
        ? [{
            scopeId: inheritedScopeId,
            groupId: group.id,
            groupWid: group.chatId,
            ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
            managementMode: group.managementMode
          }]
        : []),
      ...group.scopes.map((scopeGroup) => ({
        scopeId: scopeGroup.scopeId,
        groupId: group.id,
        groupWid: group.chatId,
        ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
        managementMode: group.managementMode
      }))
    ], (scope) => scope.scopeId);
  }

  async resolveGroupLifecycleScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: groupWid
        }
      },
      include: {
        communityMetadata: true,
        scopes: {
          orderBy: { id: 'asc' }
        }
      }
    });
    if (!group) {
      return [];
    }
    const inheritedScopeId = await this.resolveCommunityInheritanceScopeForGroup(group);
    return uniqueBy([
      ...(inheritedScopeId
        ? [{
            scopeId: inheritedScopeId,
            groupId: group.id,
            groupWid: group.chatId,
            ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
            managementMode: group.managementMode
          }]
        : []),
      ...group.scopes.map((scopeGroup) => ({
        scopeId: scopeGroup.scopeId,
        groupId: group.id,
        groupWid: group.chatId,
        ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
        managementMode: group.managementMode
      }))
    ], (scope) => scope.scopeId);
  }

  async resolveEffectiveScopeIds(scopeId: string): Promise<string[]> {
    const physicalLineage = await this.physicalScopeLineage(scopeId);
    const communityScopeId = await this.resolveCommunityInheritanceScopeForScope(scopeId);
    if (!communityScopeId || physicalLineage.includes(communityScopeId)) {
      return physicalLineage;
    }
    return unique([
      ...(await this.physicalScopeLineage(communityScopeId)),
      ...physicalLineage
    ]);
  }

  async resolveGroupsForEffectiveScope(scopeId: string): Promise<ResolvedPluginScope[]> {
    await this.physicalScopeLineage(scopeId);
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      select: { chatId: true },
      orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }]
    });
    const matches: ResolvedPluginScope[] = [];
    const seen = new Set<string>();
    for (const group of groups) {
      const groupScopes = await this.resolveGroupScopes(group.chatId);
      for (const groupScope of groupScopes) {
        const effectiveScopeIds = await this.resolveEffectiveScopeIds(groupScope.scopeId);
        if (!effectiveScopeIds.includes(scopeId)) {
          continue;
        }
        if (seen.has(groupScope.groupWid)) {
          continue;
        }
        seen.add(groupScope.groupWid);
        matches.push(groupScope);
        break;
      }
    }
    return matches;
  }

  async resolveCommunityInheritanceScopeForScope(scopeId: string): Promise<string | undefined> {
    const links = await this.db.scopeGroup.findMany({
      where: { scopeId, scope: { whatsAppAccountId: this.whatsAppAccountId }, group: { runtimeBindingId: this.runtimeBindingId } },
      take: 2,
      orderBy: { id: 'asc' },
      include: {
        group: {
          include: {
            communityMetadata: true
          }
        }
      }
    });
    if (links.length !== 1) {
      return undefined;
    }
    return this.resolveCommunityInheritanceScopeForLinkedParent(
      links[0]?.group.chatId,
      links[0]?.group.communityMetadata?.linkedParentChatId ?? undefined
    );
  }

  private async resolveCommunityInheritanceScopeForGroup(group: {
    chatId: string;
    communityMetadata?: { linkedParentChatId: string | null } | null | undefined;
  }): Promise<string | undefined> {
    return this.resolveCommunityInheritanceScopeForLinkedParent(
      group.chatId,
      group.communityMetadata?.linkedParentChatId ?? undefined
    );
  }

  private async resolveCommunityInheritanceScopeForLinkedParent(
    childChatId: string | undefined,
    linkedParentChatId: string | undefined
  ): Promise<string | undefined> {
    if (!linkedParentChatId || linkedParentChatId === childChatId) {
      return undefined;
    }
    const communityGroup = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: linkedParentChatId
        }
      },
      include: {
        communityPolicy: {
          include: {
            communityScope: {
              select: {
                id: true,
                whatsAppAccountId: true
              }
            }
          }
        }
      }
    });
    const policy = communityGroup?.communityPolicy;
    const communityScope = policy?.communityScope;
    if (!policy?.enabled || !policy.communityScopeId || !communityScope || communityScope.whatsAppAccountId !== this.whatsAppAccountId) {
      return undefined;
    }
    return communityScope.id;
  }

  private async physicalScopeLineage(scopeId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;

    while (currentScopeId) {
      if (visited.has(currentScopeId)) {
        throw new Error(`Scope tree cycle detected at ${currentScopeId}`);
      }
      visited.add(currentScopeId);
      const scope = await this.findScopeById(currentScopeId);
      if (!scope) {
        throw new Error(`Unknown scope: ${currentScopeId}`);
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
  }

  private async findScopeById(scopeId: string): Promise<Pick<Scope, 'id' | 'parentScopeId'> | null> {
    const scopeModel = this.db.scope as PrismaClient['scope'] & {
      findFirst?: PrismaClient['scope']['findFirst'];
      findUnique?: PrismaClient['scope']['findUnique'];
    };
    if (scopeModel.findFirst) {
      const scope = await scopeModel.findFirst({
        where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId },
        select: { id: true, parentScopeId: true, whatsAppAccountId: true }
      });
      if (scope) {
        return scope;
      }
    }
    if (!scopeModel.findUnique) {
      return null;
    }
    const scope = await scopeModel.findUnique({
      where: { id: scopeId },
      select: { id: true, parentScopeId: true, whatsAppAccountId: true }
    });
    if (!scope) {
      return null;
    }
    const scoped = scope as Pick<Scope, 'id' | 'parentScopeId'> & { whatsAppAccountId?: string | null | undefined };
    return !scoped.whatsAppAccountId || scoped.whatsAppAccountId === this.whatsAppAccountId
      ? scoped
      : null;
  }

  async resolveScope(scopeId: string): Promise<ResolvedPluginScope | undefined> {
    const link = await this.db.scopeGroup.findFirst({
      where: { scopeId, scope: { whatsAppAccountId: this.whatsAppAccountId }, group: { runtimeBindingId: this.runtimeBindingId } },
      orderBy: { id: 'asc' },
      include: {
        group: true
      }
    });
    if (!link || link.group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return undefined;
    }
    return {
      scopeId,
      groupId: link.group.id,
      groupWid: link.group.chatId,
      managementMode: link.group.managementMode
    };
  }
}

function uniqueBy<T>(values: T[], keyOf: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const key = keyOf(value);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(value);
  }
  return result;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
