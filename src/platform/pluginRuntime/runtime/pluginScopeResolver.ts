import { EnrollmentStatus, type ManagementMode, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { serving } from '../../governance/units/authority';
import { selectedChatProfile, UnitResolver } from '../../governance/units/unitResolver';

export interface ResolvedPluginScope {
  /** The unit (community or group) plugins see as unitId. */
  unitId: string;
  /** The Bot Profile this bot uses in the chat. */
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
    whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    units?: UnitResolver
  ) {
    this.units = units ?? new UnitResolver(db, runtimeBindingId);
  }

  /** Bot Profiles v2: whether an id names a unit (a private context's `direct:` id names none). */
  async isUnit(unitId: string): Promise<boolean> {
    return Boolean(await this.db.unit.findUnique({ where: { id: unitId }, select: { id: true } }));
  }

  /**
   * Bot Profiles v2: a group resolves to its unit and the one profile this bot uses there, or to nothing when this bot
   * stands aside, uses no profile, or the chat belongs to no unit. Lifecycle events also reach groups not enrolled.
   */
  private async servingGroupScope(groupWid: string, lifecycle: boolean): Promise<ResolvedPluginScope[]> {
    const group = await this.db.groupRegistry.findUnique({
      where: { runtimeBindingId_chatId: { runtimeBindingId: this.runtimeBindingId, chatId: groupWid } },
      select: { id: true, chatId: true, displayName: true, enrollmentStatus: true, whatsAppDeparture: true, managementMode: true, standsAside: true,
        chatProfiles: { where: { botProfile: { ownership: null } }, select: { botProfileId: true, directlyAttached: true }, orderBy: { id: 'asc' } } }
    });
    const enrolled = group?.enrollmentStatus === EnrollmentStatus.ENROLLED;
    if (!group || group.standsAside || (!lifecycle && (!enrolled || group.whatsAppDeparture))) return [];
    const unitId = await this.units.unitForChat(groupWid);
    if (!unitId) return [];
    const pool = this.db.unitAuthority && await serving(this.db, unitId);
    const profile = pool
      ? pool.members.find(member => member.bindingId === this.runtimeBindingId)?.profileId
      : selectedChatProfile(group.chatProfiles);
    if (!profile) return [];
    return [{
      unitId,
      botProfileId: profile,
      groupId: group.id,
      groupWid: group.chatId,
      ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
      managementMode: enrolled ? group.managementMode : 'OBSERVE'
    }];
  }

  /** Bot Profiles v2: the unit's chats this bot acts in, one resolved scope each. */
  private async servingUnitChats(unitId: string): Promise<ResolvedPluginScope[]> {
    const resolved: ResolvedPluginScope[] = [];
    for (const chatId of await this.units.chatsBotActsIn(unitId)) {
      const [scope] = await this.servingGroupScope(chatId, false);
      if (scope?.unitId === unitId) resolved.push(scope);
    }
    return resolved;
  }

  async resolveGroupScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    return this.servingGroupScope(groupWid, false);
  }

  async resolveGroupLifecycleScopes(groupWid: string): Promise<ResolvedPluginScope[]> {
    return this.servingGroupScope(groupWid, true);
  }

  async coversGroup(unitId: string, groupId?: string, groupWid?: string): Promise<boolean> {
    if (!groupId && !groupWid) return false;
    const chatId = groupWid ?? (await this.db.groupRegistry.findFirst({
      where: { id: groupId!, runtimeBindingId: this.runtimeBindingId }, select: { chatId: true } }))?.chatId;
    if (!chatId) return false;
    const [scope] = await this.servingGroupScope(chatId, false);
    return scope?.unitId === unitId && (!groupId || scope.groupId === groupId);
  }

  /** The scopes whose settings and data a scope sees. Bot Profiles v2: only the unit itself. */
  async resolveEffectiveUnitIds(unitId: string): Promise<string[]> {
    return [unitId];
  }

  async memberUnitFor(unitId: string, enabled: (unitId: string) => Promise<boolean>): Promise<{ id: string; name: string }> {
    // A unit is its own member collection: a community's members are the people in the chats it owns.
    const unit = await this.db.unit.findUnique({ where: { id: unitId }, select: { id: true, name: true } });
    if (!unit) throw new Error('Unknown member scope.');
    return { id: unit.id, name: unit.name };
  }

  async resolveGroupsForEffectiveScope(unitId: string): Promise<ResolvedPluginScope[]> {
    return this.servingUnitChats(unitId);
  }

  async resolveCommunityInheritanceScopesForUnit(unitId: string): Promise<string[]> {
    // Bot Profiles v2: Community Governor writes each chat's profile; the host layers none.
    return [];
  }

  async resolveScope(unitId: string): Promise<ResolvedPluginScope | undefined> {
    return (await this.servingUnitChats(unitId))[0];
  }
}
