import { reconcileCommunityRoster } from './communityMembership';
import type { AccessPlane, CurrentManagedGroupMembershipMode } from '../../../../packages/plugin-sdk/src/access-types';
export type { AccessPlane, CurrentManagedGroupMembershipMode } from '../../../../packages/plugin-sdk/src/access-types';
import {
  EnrollmentStatus,
  KnownAccessPlane,
  KnownAccessSourceKind,
  type Prisma,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityAddressService, type IdentityAddressSource } from '../../identity/identityAddressService';
import type { GroupParticipant } from '../../transport/transportTypes';
import { ensureRuntimeBinding, resolveRuntimeBindingId, resolveWhatsAppAccountId, resolveWhatsAppSessionId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';




export interface ManagedGroupAccessTarget {
  groupId: string;
  groupWid: string;
  displayName: string;
}

const MANAGED_GROUP_SOURCE_KINDS = [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER];

export class IdentityAccessService {
  private readonly identityAddresses: IdentityAddressService;
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    private readonly whatsAppSessionId: string = resolveWhatsAppSessionId()
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async isDirectlyKnown(wid: string): Promise<boolean> {
    const planes = await this.getAccessPlanes({ wid });
    return planes.includes('group_admin');
  }

  async mayReceivePrivateMessage(wid: string): Promise<boolean> {
    return this.isDirectlyKnown(wid);
  }

  async mayReceivePrivateMessageForIdentity(identityId: string): Promise<boolean> {
    const planes = await this.getAccessPlanesForIdentity({ identityId });
    return planes.includes('group_admin');
  }

  async hasPlane(input: { wid: string; plane: AccessPlane; unitId?: string | undefined; groupId?: string | undefined }): Promise<boolean> {
    const planes = await this.getAccessPlanes(input);
    return planes.includes(input.plane);
  }

  async hasPlaneForIdentity(input: {
    identityId: string;
    plane: AccessPlane;
    unitId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<boolean> {
    const planes = await this.getAccessPlanesForIdentity(input);
    return planes.includes(input.plane);
  }

  async getAccessPlanesForIdentity(input: {
    identityId: string;
    unitId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<AccessPlane[]> {
    const identityId = input.identityId.trim();
    if (!identityId) {
      return [];
    }
    const planes = new Set<AccessPlane>();
    // Command checks with a group must use that group's WhatsApp roster.
    // Scope-only checks can prove membership but cannot confer Admin across groups.
    const scopeGroups = input.unitId && !input.groupId
      ? await this.scopeResolver.resolveGroupsForEffectiveScope(input.unitId)
      : undefined;
    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId, identityId, active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        ...(input.groupId ? { groupId: input.groupId } : scopeGroups ? { groupId: { in: scopeGroups.map(group => group.groupId) } } : {}),
        group: { is: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
      },
      select: { sourceKind: true }
    });
    if (records.length) planes.add('group_member');
    if ((!input.unitId || input.groupId) && records.some(record => record.sourceKind === KnownAccessSourceKind.MANAGED_GROUP_ADMIN)) {
      planes.add('group_admin');
    }
    return [...planes];
  }

  async getAccessPlanes(input: {
    wid: string;
    unitId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<AccessPlane[]> {
    const identityBase = await this.identityAddresses.findByWid(input.wid);
    if (!identityBase) {
      return [];
    }
    return this.getAccessPlanesForIdentity({
      identityId: identityBase.id,
      ...(input.unitId ? { unitId: input.unitId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {})
    });
  }

  async managedGroupTargetsForIdentityId(identityId: string): Promise<ManagedGroupAccessTarget[]> {
    const normalizedIdentityId = identityId.trim();
    if (!normalizedIdentityId) {
      return [];
    }
    const identity = await this.db.waIdentity.findUnique({
      where: { id: normalizedIdentityId },
      select: { id: true }
    });
    if (!identity) {
      return [];
    }
    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: normalizedIdentityId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId,
            enrollmentStatus: EnrollmentStatus.ENROLLED
          }
        }
      },
      include: {
        group: {
          select: {
            id: true,
            chatId: true,
            displayName: true
          }
        }
      },
      orderBy: { id: 'asc' }
    });
    const targets = new Map<string, ManagedGroupAccessTarget>();
    for (const record of records) {
      if (record.group) {
        targets.set(record.group.id, {
          groupId: record.group.id,
          groupWid: record.group.chatId,
          displayName: record.group.displayName
        });
      }
    }
    return [...targets.values()].sort((left, right) =>
      left.displayName.localeCompare(right.displayName) || left.groupWid.localeCompare(right.groupWid)
    );
  }

  async currentManagedGroupMemberIdentityIdsForUnit(unitId: string): Promise<string[]> {
    const normalizedUnitId = unitId.trim();
    if (!normalizedUnitId) return [];
    const effectiveGroups = await this.scopeResolver.resolveGroupsForEffectiveScope(normalizedUnitId);
    const groupIds = [...new Set(effectiveGroups.map((group) => group.groupId))];
    if (groupIds.length === 0) return [];
    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        groupId: { in: groupIds },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId,
            enrollmentStatus: EnrollmentStatus.ENROLLED
          }
        }
      },
      select: { identityId: true },
      orderBy: { identityId: 'asc' }
    });
    return [...new Set(records.map((record) => record.identityId))];
  }

  async hasCurrentManagedGroupMembership(input: {
    wid: string;
    unitId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    mode?: CurrentManagedGroupMembershipMode | undefined;
  }): Promise<boolean> {
    const identity = await this.identityAddresses.findByWid(input.wid);
    if (!identity) {
      return false;
    }

    return this.hasCurrentManagedGroupMembershipForIdentity({
      identityId: identity.id,
      ...(input.unitId ? { unitId: input.unitId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.mode ? { mode: input.mode } : {})
    });
  }

  async hasCurrentManagedGroupMembershipForIdentity(input: {
    identityId: string;
    unitId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    mode?: CurrentManagedGroupMembershipMode | undefined;
  }): Promise<boolean> {
    const identityId = input.identityId.trim();
    if (!identityId) {
      return false;
    }
    const identity = await this.db.waIdentity.findUnique({ where: { id: identityId }, select: { id: true } });
    if (!identity) {
      return false;
    }

    const effectiveScopeMembership = input.mode === 'effective_unit' && Boolean(input.unitId);
    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId,
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            ...(!effectiveScopeMembership && input.groupId ? { id: input.groupId } : {}),
            ...(!effectiveScopeMembership && input.groupWid ? { chatId: input.groupWid } : {})
          }
        }
      },
      include: {
        group: {
          select: {
            id: true,
            chatId: true
          }
        }
      }
    });

    if (!input.unitId) {
      return records.some((record) => Boolean(record.group));
    }

    if (effectiveScopeMembership) {
      const effectiveGroups = await this.scopeResolver.resolveGroupsForEffectiveScope(input.unitId);
      const effectiveGroupIds = new Set(effectiveGroups.map((group) => group.groupId));
      const effectiveGroupWids = new Set(effectiveGroups.map((group) => group.groupWid));
      return records.some((record) => Boolean(
        record.group &&
        (effectiveGroupIds.has(record.group.id) || effectiveGroupWids.has(record.group.chatId))
      ));
    }

    for (const record of records) {
      if (!record.group) {
        continue;
      }
      if (record.unitId === input.unitId && (!input.groupId || record.groupId === input.groupId)) {
        return true;
      }
      const scopes = await this.scopeResolver.resolveGroupScopes(record.group.chatId);
      if (scopes.some((scope) => scope.unitId === input.unitId && (!input.groupId || scope.groupId === input.groupId))) {
        return true;
      }
    }

    return false;
  }

  async hasCurrentScopedGroupMembershipForIdentity(identityId: string): Promise<boolean> {
    const normalizedIdentityId = identityId.trim();
    if (!normalizedIdentityId) {
      return false;
    }
    const record = await this.db.identityAccessRecord.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: normalizedIdentityId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId,
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            chatProfiles: {
              // Bot Profiles v2: a group this bot acts in with any profile of the shared library.
              some: {}
            }
          }
        }
      },
      select: { id: true }
    });
    return Boolean(record);
  }

  async rememberManagedGroupParticipantForIdentity(input: {
    identityId: string;
    chatId: string;
    isAdmin?: boolean | undefined;
    isSuperAdmin?: boolean | undefined;
  }): Promise<void> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(input.chatId),
      include: { chatProfiles: true }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return;
    }

    const identity = await this.db.waIdentity.findUnique({
      where: { id: input.identityId },
      select: { id: true }
    });
    if (!identity) {
      throw new Error(`Authoritative identity ${input.identityId} is unavailable.`);
    }
    const sourceKind =
      input.isAdmin || input.isSuperAdmin ? KnownAccessSourceKind.MANAGED_GROUP_ADMIN : KnownAccessSourceKind.MANAGED_GROUP_MEMBER;
    const plane = input.isAdmin || input.isSuperAdmin ? KnownAccessPlane.GROUP_ADMIN : KnownAccessPlane.GROUP_MEMBER;
    const unitIds = await this.accessRecordUnitIds(group);
    for (const unitId of unitIds) {
      const existing = await this.db.identityAccessRecord.findFirst({
        where: {
          identityId: identity.id,
          plane,
          sourceKind,
          runtimeBindingId: this.runtimeBindingId,
          groupId: group.id,
          unitId: unitId ?? null
        }
      });

      if (existing) {
        await this.db.identityAccessRecord.update({
          where: { id: existing.id },
          data: {
            active: true,
            lastSeenAt: new Date()
          }
        });
        continue;
      }

      await this.db.identityAccessRecord.create({
        data: {
          runtimeBindingId: this.runtimeBindingId,
          identityId: identity.id,
          plane,
          sourceKind,
          groupId: group.id,
          unitId: unitId ?? null,
          active: true,
          lastSeenAt: new Date()
        }
      });
    }
  }

  async syncManagedGroupParticipants(chatId: string, participants: GroupParticipant[], source?: IdentityAddressSource): Promise<number> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: { chatProfiles: true }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return 0;
    }

    const now = new Date();
    const unitIds = await this.accessRecordUnitIds(group);
    const identityAddresses = source ? new IdentityAddressService(this.db) : this.identityAddresses;
    if (source) identityAddresses.bindSource(source);
    // Resolve the complete roster before changing membership, so a failed identity lookup
    // cannot leave a partially updated membership snapshot.
    const resolved = [];
    for (const participant of participants) {
      resolved.push({ participant, identity: await identityAddresses.ensureIdentity(participant.wid, participant.displayName) });
    }
    const currentIdentityIds: string[] = [];
    for (const { participant, identity } of resolved) {
      currentIdentityIds.push(identity.id);
      const isAdmin = participant.isAdmin || participant.isSuperAdmin;
      for (const unitId of unitIds) {
        await this.rememberAccessRecord({
          identityId: identity.id,
          plane: isAdmin ? KnownAccessPlane.GROUP_ADMIN : KnownAccessPlane.GROUP_MEMBER,
          sourceKind: isAdmin ? KnownAccessSourceKind.MANAGED_GROUP_ADMIN : KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
          groupId: group.id,
          unitId: unitId ?? undefined
        });
      }
      await this.db.identityAccessRecord.updateMany({
        where: {
          identityId: identity.id,
          runtimeBindingId: this.runtimeBindingId,
          groupId: group.id,
          sourceKind: isAdmin ? KnownAccessSourceKind.MANAGED_GROUP_MEMBER : KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
          active: true
        },
        data: { active: false, lastSeenAt: now }
      });
    }

    await this.db.identityAccessRecord.updateMany({
      where: {
        groupId: group.id,
        runtimeBindingId: this.runtimeBindingId,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        active: true,
        identityId: { notIn: currentIdentityIds }
      },
      data: { active: false, lastSeenAt: now }
    });

    const update = { where: { id: group.id }, data: {
      participantsSyncedAt: now, participantSyncStatus: 'success', participantSyncError: null
    } };
    if (unitIds[0] && this.db.communityMembershipInterval) {
      const unit = await this.db.unit.findUnique({ where: { id: unitIds[0] }, select: { kind: true } });
      await this.db.$transaction(async tx => {
        await tx.groupRegistry.update(update);
        await reconcileCommunityRoster(tx, { runtimeBindingId: this.runtimeBindingId, chatId,
          unitId: unit?.kind === 'COMMUNITY' ? unitIds[0] : undefined, identityIds: currentIdentityIds,
          previous: group.participantsSyncedAt, now });
      });
    } else await this.db.groupRegistry.update(update);

    return participants.length;
  }

  private async rememberAccessRecord(input: {
    identityId: string;
    plane: KnownAccessPlane;
    sourceKind: KnownAccessSourceKind;
    sourceId?: string | undefined;
    unitId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<void> {
    await this.ensureAccessRuntimeBinding();
    const existing = await this.db.identityAccessRecord.findFirst({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: input.identityId,
        plane: input.plane,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId ?? null,
        unitId: input.unitId ?? null,
        groupId: input.groupId ?? null
      }
    });
    if (existing) {
      await this.db.identityAccessRecord.update({
        where: { id: existing.id },
        data: { active: true, lastSeenAt: new Date() }
      });
      return;
    }
    await this.db.identityAccessRecord.create({
      data: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: input.identityId,
        plane: input.plane,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId ?? null,
        unitId: input.unitId ?? null,
        groupId: input.groupId ?? null,
        active: true,
        lastSeenAt: new Date()
      }
    });
  }

  /**
   * The unit a managed group's access records belong to: IdentityAccessRecord.unitId references Unit. That is the
   * chat's own unit; without one, those of its Bot Profiles that are units too (profiles of release A kept their
   * unit's id). A Bot Profile id is never written as such (12-14: a profile with its own id made the create fail its
   * foreign key, and the bot's process with it).
   */
  private async accessRecordUnitIds(group: { chatId: string; chatProfiles: readonly { botProfileId: string }[] }): Promise<(string | undefined)[]> {
    if (group.chatProfiles.length === 0) {
      return [undefined];
    }
    const chat = await this.db.unitChat.findUnique({ where: { chatId: group.chatId }, select: { unitId: true } });
    if (chat) {
      return [chat.unitId];
    }
    const units = await this.db.unit.findMany({
      where: { id: { in: uniqueStrings(group.chatProfiles.map((profile) => profile.botProfileId)) } },
      select: { id: true }
    });
    return units.length > 0 ? units.map((unit) => unit.id) : [undefined];
  }

  private async ensureAccessRuntimeBinding(): Promise<void> {
    const bindingId = this.assertAccessRuntimeBindingConfigured();

    const sessionId = this.whatsAppSessionId.trim();
    const accountId = this.whatsAppAccountId.trim();
    if (sessionId && accountId) {
      await ensureRuntimeBinding(this.db, bindingId, sessionId, accountId);
      return;
    }

    const runtimeBindings = (this.db as PrismaClient & { runtimeBinding?: PrismaClient['runtimeBinding'] }).runtimeBinding;
    if (runtimeBindings?.findUnique) {
      const existing = await runtimeBindings.findUnique({
        where: { id: bindingId },
        select: { id: true }
      });
      if (existing) {
        return;
      }
    }

    throw new Error(
      `Cannot remember access record for runtime binding "${bindingId}" because WHATSAPP_SESSION_ID is not configured and the runtime binding does not exist.`
    );
  }

  private assertAccessRuntimeBindingConfigured(): string {
    const bindingId = this.runtimeBindingId.trim();
    if (!bindingId) {
      throw new Error('Cannot remember access record without RUNTIME_BINDING_ID.');
    }
    return bindingId;
  }

  private groupChatWhere(chatId: string): Prisma.GroupRegistryWhereUniqueInput {
    return {
      runtimeBindingId_chatId: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      }
    };
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}
