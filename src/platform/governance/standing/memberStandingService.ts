import { KnownAccessSourceKind, MemberStandingKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';

export type MemberStandingValue = 'suspended' | 'expelled';

export interface ActiveMemberStanding {
  scopeId: string;
  identityId: string;
  standing: MemberStandingValue;
  pluginId: string;
  caseRef: string;
  startedAt: Date;
  endsAt?: Date | undefined;
  /** Groups the identity belonged to when a suspension started (GroupRegistry ids). */
  retainedGroupIds: string[];
}

export interface SetMemberStandingInput {
  pluginId: string;
  scopeId: string;
  identityId: string;
  standing: MemberStandingValue;
  caseRef: string;
  reason: string;
  endsAt?: Date | undefined;
}

export interface ClearMemberStandingInput {
  pluginId: string;
  scopeId: string;
  identityId: string;
  caseRef: string;
}

export type SetMemberStandingResult = { status: 'recorded' | 'unchanged'; retainedGroupIds: string[] };

const MANAGED_GROUP_SOURCE_KINDS = [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER];

/**
 * Host-owned record of moderation standings. Plugins decide when an identity is suspended or
 * expelled; host features (such as the chat archive) decide what each standing means for them.
 * A standing grants no group membership and never changes WhatsApp membership by itself.
 */
export class MemberStandingService {
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    scopeResolver?: PluginScopeResolver
  ) {
    this.scopeResolver = scopeResolver ?? new PluginScopeResolver(db, whatsAppAccountId, runtimeBindingId);
  }

  /**
   * Records a standing for one case. Replaying the same case is a no-op, so a suspension keeps the
   * groups captured before its removals ran. Any other active standing of the identity in the scope ends.
   */
  async setStanding(input: SetMemberStandingInput): Promise<SetMemberStandingResult> {
    const scopeId = requireText(input.scopeId, 'scopeId');
    const identityId = requireText(input.identityId, 'identityId');
    const caseRef = requireText(input.caseRef, 'caseRef');
    const reason = requireText(input.reason, 'reason').slice(0, 500);
    await this.assertScopeAndIdentity(scopeId, identityId);
    const kind = toKind(input.standing);

    const existing = await this.db.memberStanding.findUnique({
      where: { runtimeBindingId_pluginId_caseRef: { runtimeBindingId: this.runtimeBindingId, pluginId: input.pluginId, caseRef } }
    });
    if (existing && (existing.scopeId !== scopeId || existing.identityId !== identityId)) {
      throw new Error('Member standing case already belongs to another identity or scope.');
    }
    if (existing?.active && existing.standing === kind
      && (existing.endsAt?.getTime() ?? null) === (input.endsAt?.getTime() ?? null)) {
      return { status: 'unchanged', retainedGroupIds: jsonIds(existing.retainedGroupIds) };
    }

    const retainedGroupIds = kind === MemberStandingKind.SUSPENDED
      ? existing?.active && existing.standing === kind
        ? jsonIds(existing.retainedGroupIds)
        : await this.currentGroupIdsInScope(scopeId, identityId)
      : [];
    const now = new Date();
    await this.db.$transaction(async (tx) => {
      await tx.memberStanding.updateMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          scopeId,
          identityId,
          active: true,
          NOT: { pluginId: input.pluginId, caseRef }
        },
        data: { active: false, endedAt: now }
      });
      await tx.memberStanding.upsert({
        where: { runtimeBindingId_pluginId_caseRef: { runtimeBindingId: this.runtimeBindingId, pluginId: input.pluginId, caseRef } },
        create: {
          runtimeBindingId: this.runtimeBindingId,
          scopeId,
          identityId,
          standing: kind,
          pluginId: input.pluginId,
          caseRef,
          reason,
          retainedGroupIds,
          ...(input.endsAt ? { endsAt: input.endsAt } : {})
        },
        update: {
          standing: kind,
          reason,
          retainedGroupIds,
          endsAt: input.endsAt ?? null,
          active: true,
          endedAt: null
        }
      });
    });
    return { status: 'recorded', retainedGroupIds };
  }

  async clearStanding(input: ClearMemberStandingInput): Promise<'cleared' | 'unchanged'> {
    const caseRef = requireText(input.caseRef, 'caseRef');
    const result = await this.db.memberStanding.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        pluginId: input.pluginId,
        caseRef,
        scopeId: requireText(input.scopeId, 'scopeId'),
        identityId: requireText(input.identityId, 'identityId'),
        active: true
      },
      data: { active: false, endedAt: new Date() }
    });
    return result.count > 0 ? 'cleared' : 'unchanged';
  }

  async activeStandingsForScope(scopeId: string): Promise<ActiveMemberStanding[]> {
    const rows = await this.db.memberStanding.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, scopeId: requireText(scopeId, 'scopeId'), active: true },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
    });
    return rows.map(toActive);
  }

  async activeStandingsForIdentities(identityIds: readonly string[]): Promise<ActiveMemberStanding[]> {
    const ids = [...new Set(identityIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return [];
    const rows = await this.db.memberStanding.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, identityId: { in: ids }, active: true },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }]
    });
    return rows.map(toActive);
  }

  /** The scope and every descendant scope, for standings that cover a whole scope tree. */
  async scopeTreeIds(scopeId: string): Promise<string[]> {
    const ids = new Set([scopeId]);
    let frontier = [scopeId];
    while (frontier.length > 0) {
      const children = await this.db.scope.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, parentScopeId: { in: frontier } },
        select: { id: true }
      });
      frontier = children.map((child) => child.id).filter((id) => !ids.has(id));
      frontier.forEach((id) => ids.add(id));
    }
    return [...ids];
  }

  private async currentGroupIdsInScope(scopeId: string, identityId: string): Promise<string[]> {
    const groups = await this.scopeResolver.resolveGroupsForEffectiveScope(scopeId);
    const groupIds = [...new Set(groups.map((group) => group.groupId))];
    if (groupIds.length === 0) return [];
    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        groupId: { in: groupIds }
      },
      select: { groupId: true }
    });
    return [...new Set(records.map((record) => record.groupId).filter((id): id is string => Boolean(id)))].sort();
  }

  private async assertScopeAndIdentity(scopeId: string, identityId: string): Promise<void> {
    const [scope, identity] = await Promise.all([
      this.db.scope.findFirst({ where: { id: scopeId, whatsAppAccountId: this.whatsAppAccountId }, select: { id: true } }),
      this.db.waIdentity.findUnique({ where: { id: identityId }, select: { id: true } })
    ]);
    if (!scope) throw new Error('Member standing scope is not part of this WhatsApp account.');
    if (!identity) throw new Error('Member standing identity is unknown.');
  }
}

function toKind(standing: MemberStandingValue): MemberStandingKind {
  if (standing === 'suspended') return MemberStandingKind.SUSPENDED;
  if (standing === 'expelled') return MemberStandingKind.EXPELLED;
  throw new Error(`Unknown member standing: ${String(standing)}`);
}

function toActive(row: {
  scopeId: string; identityId: string; standing: MemberStandingKind; pluginId: string; caseRef: string;
  startedAt: Date; endsAt: Date | null; retainedGroupIds: unknown;
}): ActiveMemberStanding {
  return {
    scopeId: row.scopeId,
    identityId: row.identityId,
    standing: row.standing === MemberStandingKind.SUSPENDED ? 'suspended' : 'expelled',
    pluginId: row.pluginId,
    caseRef: row.caseRef,
    startedAt: row.startedAt,
    ...(row.endsAt ? { endsAt: row.endsAt } : {}),
    retainedGroupIds: jsonIds(row.retainedGroupIds)
  };
}

function jsonIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

function requireText(value: string, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`Member standing ${field} is required.`);
  return trimmed;
}
