import type { PrismaClient } from '@prisma/client';
import {
  isHostAccessCapability,
  MAX_ACCESS_RESTRICTION_ALLOWED_CHATS,
  type HostAccessCapability,
  type PluginAccessRestriction
} from '../../../../packages/plugin-sdk/src/access-restrictions';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';
import { usableUnitWhere } from '../units/sharedProfiles';

/**
 * One confinement as the host enforces it: inside the chats covered by `scopeIds`
 * (a scope and its descendants), the identity reaches exactly `allowedGroupIds`.
 */
export interface AccessConfinement {
  scopeId: string;
  scopeIds: string[];
  identityId: string;
  allowedGroupIds: string[];
  pluginId: string;
  ref: string;
}

export interface RestrictAccessInput {
  pluginId: string;
  scopeId: string;
  capability: string;
  identityId: string;
  ref: string;
  allowedChatIds: readonly string[];
  endsAt?: Date | undefined;
  reason: string;
}

export interface ReleaseAccessInput {
  pluginId: string;
  scopeId: string;
  capability: string;
  identityId: string;
  ref: string;
}

/**
 * Host store of plugin-recorded access restrictions. Plugins decide who is confined and why;
 * the host checks that the restriction stays inside the plugin's own scope tree and enforces it.
 */
export class AccessRestrictionService {
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    scopeResolver?: PluginScopeResolver
  ) {
    this.scopeResolver = scopeResolver ?? new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
  }

  async restrict(input: RestrictAccessInput): Promise<'recorded' | 'unchanged'> {
    const capability = requireCapability(input.capability);
    const scopeId = requireText(input.scopeId, 'scopeId');
    const identityId = requireText(input.identityId, 'identityId');
    const ref = requireText(input.ref, 'ref').slice(0, 200);
    const reason = requireText(input.reason, 'reason').slice(0, 500);
    if (!Array.isArray(input.allowedChatIds) || input.allowedChatIds.length > MAX_ACCESS_RESTRICTION_ALLOWED_CHATS) {
      throw new Error(`An access restriction allows at most ${MAX_ACCESS_RESTRICTION_ALLOWED_CHATS} chats.`);
    }
    const endsAt = input.endsAt ? new Date(input.endsAt) : undefined;
    if (endsAt && Number.isNaN(endsAt.getTime())) throw new Error('Access restriction endsAt is not a date.');
    await this.assertScopeAndIdentity(scopeId, identityId);
    const allowedGroupIds = await this.groupIdsInScopeTree(scopeId, input.allowedChatIds);

    const key = { runtimeBindingId_pluginId_capability_ref: { runtimeBindingId: this.runtimeBindingId, pluginId: input.pluginId, capability, ref } };
    const existing = await this.db.accessRestriction.findUnique({ where: key });
    if (existing && (existing.scopeId !== scopeId || existing.identityId !== identityId)) {
      throw new Error('Access restriction ref already belongs to another identity or scope.');
    }
    if (existing?.active && sameIds(jsonIds(existing.allowedGroupIds), allowedGroupIds)
      && (existing.endsAt?.getTime() ?? null) === (endsAt?.getTime() ?? null)) {
      return 'unchanged';
    }
    await this.db.accessRestriction.upsert({
      where: key,
      create: {
        runtimeBindingId: this.runtimeBindingId, pluginId: input.pluginId, capability, ref, scopeId, identityId,
        allowedGroupIds, reason, ...(endsAt ? { endsAt } : {})
      },
      update: { allowedGroupIds, reason, endsAt: endsAt ?? null, active: true, endedAt: null }
    });
    return 'recorded';
  }

  async release(input: ReleaseAccessInput): Promise<'released' | 'unchanged'> {
    const result = await this.db.accessRestriction.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        pluginId: input.pluginId,
        capability: requireCapability(input.capability),
        ref: requireText(input.ref, 'ref'),
        scopeId: requireText(input.scopeId, 'scopeId'),
        identityId: requireText(input.identityId, 'identityId'),
        active: true
      },
      data: { active: false, endedAt: new Date() }
    });
    return result.count > 0 ? 'released' : 'unchanged';
  }

  /** The plugin's own active restrictions in one scope, as the SDK reader returns them. */
  async ownForScope(pluginId: string, scopeId: string, filter: { capability?: string | undefined; identityId?: string | undefined } = {}): Promise<PluginAccessRestriction[]> {
    const rows = await this.db.accessRestriction.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId, pluginId, scopeId, active: true,
        ...(filter.capability ? { capability: requireCapability(filter.capability) } : {}),
        ...(filter.identityId ? { identityId: filter.identityId } : {})
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
    });
    const groupIds = [...new Set(rows.flatMap((row) => jsonIds(row.allowedGroupIds)))];
    const groups = groupIds.length
      ? await this.db.groupRegistry.findMany({ where: { runtimeBindingId: this.runtimeBindingId, id: { in: groupIds } }, select: { id: true, chatId: true } })
      : [];
    const chatById = new Map(groups.map((group) => [group.id, group.chatId]));
    return rows.map((row) => ({
      capability: row.capability as HostAccessCapability,
      identityId: row.identityId,
      ref: row.ref,
      allowedChatIds: jsonIds(row.allowedGroupIds).flatMap((id) => chatById.get(id) ?? []).sort(),
      startedAt: row.startedAt,
      ...(row.endsAt ? { endsAt: row.endsAt } : {})
    }));
  }

  /**
   * Confinements in force for these identities. With `pluginId`, only that plugin's records count:
   * the host reads the decision owner's records and nobody else's.
   */
  async confinementsForIdentities(capability: HostAccessCapability, identityIds: readonly string[], pluginId?: string, now = new Date()): Promise<AccessConfinement[]> {
    const ids = [...new Set(identityIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    const rows = await this.db.accessRestriction.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId, capability, identityId: { in: ids }, active: true,
        ...(pluginId ? { pluginId } : {}),
        OR: [{ endsAt: null }, { endsAt: { gt: now } }]
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
    });
    const confinements: AccessConfinement[] = [];
    for (const row of rows) {
      confinements.push({
        scopeId: row.scopeId,
        scopeIds: await this.scopeTreeIds(row.scopeId),
        identityId: row.identityId,
        allowedGroupIds: jsonIds(row.allowedGroupIds),
        pluginId: row.pluginId,
        ref: row.ref
      });
    }
    return confinements;
  }

  /** The scope and every descendant scope. Bot Profiles v2: the unit alone (units have no parents). */
  async scopeTreeIds(scopeId: string): Promise<string[]> {
    if (await this.unitsMode()) return [scopeId];
    const ids = new Set([scopeId]);
    let frontier = [scopeId];
    while (frontier.length > 0) {
      const children = await this.db.botProfile.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, parentScopeId: { in: frontier } },
        select: { id: true }
      });
      frontier = children.map((child) => child.id).filter((id) => !ids.has(id));
      frontier.forEach((id) => ids.add(id));
    }
    return [...ids];
  }

  private async groupIdsInScopeTree(scopeId: string, chatIds: readonly string[]): Promise<string[]> {
    const wanted = [...new Set(chatIds.map((id) => typeof id === 'string' ? id.trim() : '').filter(Boolean))];
    if (wanted.length === 0) return [];
    const covered = new Map<string, string>();
    for (const treeScopeId of await this.scopeTreeIds(scopeId)) {
      for (const group of await this.scopeResolver.resolveGroupsForEffectiveScope(treeScopeId)) {
        covered.set(group.groupWid, group.groupId);
      }
    }
    // Groups the bot has left stay addressable through their recorded scope links.
    const missing = wanted.filter((chatId) => !covered.has(chatId));
    if (missing.length > 0 && await this.unitsMode()) {
      // Bot Profiles v2: the unit's own chats, as this bot registered them.
      const unitChats = await this.db.unitChat.findMany({ where: { unitId: scopeId, chatId: { in: missing } }, select: { chatId: true } });
      const groups = unitChats.length ? await this.db.groupRegistry.findMany({
        where: { runtimeBindingId: this.runtimeBindingId, chatId: { in: unitChats.map((row) => row.chatId) } }, select: { id: true, chatId: true }
      }) : [];
      groups.forEach((group) => covered.set(group.chatId, group.id));
    } else if (missing.length > 0) {
      const links = await this.db.chatProfile.findMany({
        where: { botProfileId: { in: await this.scopeTreeIds(scopeId) }, group: { runtimeBindingId: this.runtimeBindingId, chatId: { in: missing } } },
        select: { groupId: true, group: { select: { chatId: true } } }
      });
      links.forEach((link) => covered.set(link.group.chatId, link.groupId));
    }
    // Chats outside the plugin's scope tree are dropped: a restriction can only narrow access there.
    return [...new Set(wanted.flatMap((chatId) => covered.get(chatId) ?? []))].sort();
  }

  private async assertScopeAndIdentity(scopeId: string, identityId: string): Promise<void> {
    const [scope, identity] = await Promise.all([
      // Bot Profiles v2: the scope is a unit, whichever bot set it up.
      await this.unitsMode()
        ? this.db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(this.whatsAppAccountId) }, select: { id: true } })
        : this.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { id: true } }),
      this.db.waIdentity.findUnique({ where: { id: identityId }, select: { id: true } })
    ]);
    if (!scope) throw new Error('Access restriction scope is not part of this WhatsApp account.');
    if (!identity) throw new Error('Access restriction identity is unknown.');
  }

  /** Bot Profiles v2: scopes are units. Resolvers built without the mode (tests) are v1. */
  private async unitsMode(): Promise<boolean> {
    return (await this.scopeResolver.scopesAreUnits?.()) ?? false;
  }
}

/**
 * Enforces confinements on a readable chat set. Each confinement governs the chats linked to its
 * scope tree; a governed chat stays readable only when every confinement governing it allows it,
 * and an allowed chat becomes readable even without membership.
 */
export function applyConfinements(
  readable: Set<string>,
  confinements: readonly AccessConfinement[],
  linkedChatsByScope: ReadonlyMap<string, readonly string[]>,
  chatIdByGroupId: ReadonlyMap<string, string>
): void {
  if (confinements.length === 0) return;
  const allowed = confinements.map((confinement) =>
    new Set(confinement.allowedGroupIds.flatMap((id) => chatIdByGroupId.get(id) ?? [])));
  const governed = confinements.map((confinement) =>
    new Set(confinement.scopeIds.flatMap((scopeId) => linkedChatsByScope.get(scopeId) ?? [])));
  allowed.forEach((chats) => chats.forEach((chatId) => readable.add(chatId)));
  for (const chatId of [...readable]) {
    if (governed.some((chats, index) => chats.has(chatId) && !allowed[index]!.has(chatId))) readable.delete(chatId);
  }
}

/**
 * Per confined scope, the groups still reachable there (the intersection of every confinement
 * covering the scope). An empty set means nothing of the scope is reachable.
 */
export function confinedScopeGroups(confinements: readonly AccessConfinement[]): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const confinement of confinements) {
    for (const scopeId of confinement.scopeIds) {
      const current = result.get(scopeId);
      const next = new Set(confinement.allowedGroupIds);
      result.set(scopeId, current ? new Set([...current].filter((id) => next.has(id))) : next);
    }
  }
  return result;
}

function requireCapability(value: string): HostAccessCapability {
  if (!isHostAccessCapability(value)) throw new Error(`Unknown host access capability: ${String(value)}`);
  return value;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().every((id, index) => id === [...right].sort()[index]);
}

export function jsonIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

function requireText(value: string, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`Access restriction ${field} is required.`);
  return trimmed;
}

/** Plugin-facing reader: the calling plugin's own restrictions, only in scopes where it is enabled. */
export function pluginAccessRestrictionsReader(input: {
  pluginId: string;
  restrictions: Pick<AccessRestrictionService, 'ownForScope'>;
  enabledFor: (scopeId: string) => Promise<boolean>;
}): import('../../../../packages/plugin-sdk/src/access-restrictions').PluginAccessRestrictionsForScope {
  return async (scopeId, filter = {}) => {
    if (!await input.enabledFor(scopeId)) {
      throw new Error('Access restrictions are only readable in scopes where the plugin is enabled.');
    }
    return input.restrictions.ownForScope(input.pluginId, scopeId, filter);
  };
}
