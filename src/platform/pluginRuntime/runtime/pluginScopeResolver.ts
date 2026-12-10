import { EnrollmentStatus, type ManagementMode, type PrismaClient, type BotProfile } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { UnknownScopeError } from '../../governance/scopes/scopeErrors';
import { UnitResolver } from '../../governance/units/unitResolver';

export interface ResolvedPluginScope {
  /** The unit (community or group) plugins see as scopeId; until Bot Profiles v2, the linked profile. */
  scopeId: string;
  /** The Bot Profile this bot uses in the chat (Bot Profiles v2 only). */
  botProfileId?: string | undefined;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: ManagementMode;
}

export class PluginScopeResolver {
  private readonly units: UnitResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    units?: UnitResolver
  ) {
    this.units = units ?? new UnitResolver(db, runtimeBindingId);
  }

  private async v2(): Promise<boolean> {
    return (await this.units.profilesMode()).v2;
  }

  /** Whether scopes are units (Bot Profiles v2) rather than this bot's profiles. */
  async scopesAreUnits(): Promise<boolean> {
    return this.v2();
  }

  /** Bot Profiles v2: whether an id names a unit (a private context's `direct:` id names none). */
  async isUnit(scopeId: string): Promise<boolean> {
    return Boolean(await this.db.unit.findUnique({ where: { id: scopeId }, select: { id: true } }));
  }

  /**
   * Bot Profiles v2: a group resolves to its unit and the one profile this bot uses there, or to nothing when this bot
   * stands aside, uses no profile, or the chat belongs to no unit. Lifecycle events also reach groups not enrolled.
   */
  private async resolveV2GroupScope(groupWid: string, lifecycle: boolean): Promise<ResolvedPluginScope[]> {
    const group = await this.db.groupRegistry.findUnique({
      where: { runtimeBindingId_chatId: { runtimeBindingId: this.runtimeBindingId, chatId: groupWid } },
      select: { id: true, chatId: true, displayName: true, enrollmentStatus: true, standsAside: true,
        chatProfiles: { select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } } }
    });
    const enrolled = group?.enrollmentStatus === EnrollmentStatus.ENROLLED;
    if (!group || group.standsAside || (!lifecycle && !enrolled)) return [];
    const profile = [...group.chatProfiles].sort((a, b) => Number(b.directlyAttached) - Number(a.directlyAttached))[0]?.botProfileId;
    const unitId = profile ? await this.units.unitForChat(groupWid) : null;
    if (!profile || !unitId) return [];
    return [{
      scopeId: unitId,
      botProfileId: profile,
      groupId: group.id,
      groupWid: group.chatId,
      ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
      managementMode: enrolled ? 'MANAGE' : 'OBSERVE'
    }];
  }

  /** Bot Profiles v2: the unit's chats this bot acts in, one resolved scope each. */
  private async resolveV2UnitChats(unitId: string): Promise<ResolvedPluginScope[]> {
    const resolved: ResolvedPluginScope[] = [];
    for (const chatId of await this.units.chatsBotActsIn(unitId)) {
      const [scope] = await this.resolveV2GroupScope(chatId, false);
      if (scope?.scopeId === unitId) resolved.push(scope);
    }
    return resolved;
  }

  async resolveGroupScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    if (await this.v2()) return this.resolveV2GroupScope(groupWid, false);
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: groupWid
        }
      },
      include: {
        communityMetadata: true,
        chatProfiles: {
          orderBy: { id: 'asc' }
        }
      }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return [];
    }
    return uniqueBy([
      ...orderedScopeGroupLinks(group.chatProfiles).map((scopeGroup) => ({
        scopeId: scopeGroup.botProfileId,
        groupId: group.id,
        groupWid: group.chatId,
        ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
        // Compatibility for plugins compiled against the group-mode SDK.
        managementMode: 'MANAGE' as const
      }))
    ], (scope) => scope.scopeId);
  }

  async resolveGroupLifecycleScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    if (await this.v2()) return this.resolveV2GroupScope(groupWid, true);
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: groupWid
        }
      },
      include: {
        communityMetadata: true,
        chatProfiles: {
          orderBy: { id: 'asc' }
        }
      }
    });
    if (!group) {
      return [];
    }
    return uniqueBy([
      ...orderedScopeGroupLinks(group.chatProfiles).map((scopeGroup) => ({
        scopeId: scopeGroup.botProfileId,
        groupId: group.id,
        groupWid: group.chatId,
        ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
        managementMode: group.enrollmentStatus === EnrollmentStatus.ENROLLED ? 'MANAGE' as const : 'OBSERVE' as const
      }))
    ], (scope) => scope.scopeId);
  }

  async coversGroup(scopeId: string, groupId?: string, groupWid?: string): Promise<boolean> {
    if (!groupId && !groupWid) return false;
    if (await this.v2()) {
      const chatId = groupWid ?? (await this.db.groupRegistry.findFirst({
        where: { id: groupId!, runtimeBindingId: this.runtimeBindingId }, select: { chatId: true } }))?.chatId;
      if (!chatId) return false;
      const [scope] = await this.resolveV2GroupScope(chatId, false);
      return scope?.scopeId === scopeId && (!groupId || scope.groupId === groupId);
    }
    const group = await this.db.groupRegistry.findFirst({
      where: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED,
        ...(groupId ? { id: groupId } : {}), ...(groupWid ? { chatId: groupWid } : {}) },
      select: { chatProfiles: { select: { botProfileId: true } } }
    });
    if (!group) return false;
    if (group.chatProfiles.some(link => link.botProfileId === scopeId)) return true;
    for (const link of group.chatProfiles) {
      if ((await this.resolveEffectiveScopeIds(link.botProfileId)).includes(scopeId)) return true;
    }
    return false;
  }

  /** The scopes whose settings and data a scope sees. Bot Profiles v2: only the unit itself. */
  async resolveEffectiveScopeIds(scopeId: string): Promise<string[]> {
    if (await this.v2()) return [scopeId];
    const physicalLineage = await this.physicalScopeLineage(scopeId);
    const inheritedScopeIds = await this.resolveCommunityInheritanceScopesForScope(scopeId);
    const inheritedLineages: string[] = [];
    for (const inheritedScopeId of inheritedScopeIds) {
      if (!physicalLineage.includes(inheritedScopeId)) {
        inheritedLineages.push(...(await this.physicalScopeLineage(inheritedScopeId)));
      }
    }
    return unique([
      ...inheritedLineages,
      ...physicalLineage
    ]);
  }

  async memberScopeFor(scopeId: string, enabled: (scopeId: string) => Promise<boolean>): Promise<{ id: string; name: string }> {
    if (await this.v2()) {
      // A unit is its own member collection: a community's members are the people in the chats it owns.
      const unit = await this.db.unit.findUnique({ where: { id: scopeId }, select: { id: true, name: true } });
      if (!unit) throw new Error('Unknown member scope.');
      return { id: unit.id, name: unit.name };
    }
    const lineage = await this.resolveEffectiveScopeIds(scopeId);
    const rows = await this.db.botProfile.findMany({ where: { id: { in: lineage }, whatsAppAccountId: this.whatsAppAccountId },
      select: { id: true, name: true, memberCollection: true } });
    const current = rows.find(row => row.id === scopeId);
    if (!current) throw new Error('Unknown member scope.');
    for (const id of [...lineage].reverse()) {
      const collection = rows.find(row => row.id === id && row.memberCollection);
      if (collection && await enabled(id)) return { id, name: collection.name };
    }
    return { id: current.id, name: current.name };
  }

  async resolveGroupsForEffectiveScope(scopeId: string): Promise<ResolvedPluginScope[]> {
    if (await this.v2()) return this.resolveV2UnitChats(scopeId);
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

  async resolveCommunityInheritanceScopesForScope(scopeId: string): Promise<string[]> {
    // Bot Profiles v2: Community Governor writes each chat's profile; the host layers none.
    if (await this.v2()) return [];
    const links = await this.db.chatProfile.findMany({
      where: { botProfileId: scopeId, botProfile: { whatsAppAccountId: this.whatsAppAccountId }, group: { runtimeBindingId: this.runtimeBindingId } },
      take: 2,
      orderBy: { id: 'asc' },
      select: { groupId: true }
    });
    if (links.length !== 1) {
      return [];
    }
    const inheritedLinks = await this.db.chatProfile.findMany({
      where: {
        groupId: links[0]!.groupId,
        inheritedFromCommunityGroupId: { not: null },
        botProfile: {
          whatsAppAccountId: this.whatsAppAccountId
        }
      },
      select: { botProfileId: true },
      orderBy: { id: 'asc' }
    });
    return unique(inheritedLinks.map((link) => link.botProfileId));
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
        throw new UnknownScopeError(currentScopeId);
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
  }

  private async findScopeById(scopeId: string): Promise<Pick<BotProfile, 'id' | 'parentScopeId'> | null> {
    const scopeModel = this.db.botProfile as PrismaClient['botProfile'] & {
      findFirst?: PrismaClient['botProfile']['findFirst'];
      findUnique?: PrismaClient['botProfile']['findUnique'];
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
    const scoped = scope as Pick<BotProfile, 'id' | 'parentScopeId'> & { whatsAppAccountId?: string | null | undefined };
    return !scoped.whatsAppAccountId || scoped.whatsAppAccountId === this.whatsAppAccountId
      ? scoped
      : null;
  }

  async resolveScope(scopeId: string): Promise<ResolvedPluginScope | undefined> {
    if (await this.v2()) return (await this.resolveV2UnitChats(scopeId))[0];
    const link = await this.db.chatProfile.findFirst({
      where: { botProfileId: scopeId, botProfile: { whatsAppAccountId: this.whatsAppAccountId }, group: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } },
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
      managementMode: 'MANAGE'
    };
  }
}

function orderedScopeGroupLinks<T extends {
  inheritedFromCommunityGroupId: string | null;
}>(links: T[]): T[] {
  return [...links].sort((left, right) =>
    Number(Boolean(right.inheritedFromCommunityGroupId)) - Number(Boolean(left.inheritedFromCommunityGroupId))
  );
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
