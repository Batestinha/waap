import {
  EnrollmentStatus,
  KnownAccessPlane,
  KnownAccessSourceKind,
  PermissionEffect,
  type Prisma,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityRepository } from '../owners/identityRepository';
import { IdentityAddressService } from '../../identity/identityAddressService';
import type { GroupParticipant } from '../../transport/transportTypes';
import { ensureRuntimeBinding, resolveRuntimeBindingId, resolveWhatsAppAccountId, resolveWhatsAppSessionId } from '../../tenancy/accountTenant';
import { PluginScopeResolver } from '../../pluginRuntime/runtime/pluginScopeResolver';

export type AccessPlane = 'bot_admin' | 'group_admin' | 'group_member';

export interface ManagedGroupAccessTarget {
  groupId: string;
  groupWid: string;
  displayName: string;
}

const GROUP_ADMIN_ROLES = new Set([
  'scope_admin'
]);

const GROUP_MEMBER_ROLES = new Set(['trusted_member', 'member']);

const GROUP_ADMIN_PERMISSION_PREFIXES = ['group.', 'plugin.', 'permission.'];
const MANAGED_GROUP_SOURCE_KINDS = [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER];

export class IdentityAccessService {
  private readonly identities: IdentityRepository;
  private readonly identityAddresses: IdentityAddressService;
  private readonly scopeResolver: PluginScopeResolver;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    private readonly whatsAppSessionId: string = resolveWhatsAppSessionId()
  ) {
    this.identities = new IdentityRepository(db);
    this.identityAddresses = new IdentityAddressService(db);
    this.scopeResolver = new PluginScopeResolver(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async isDirectlyKnown(wid: string): Promise<boolean> {
    const planes = await this.getAccessPlanes({ wid });
    return planes.includes('bot_admin') || planes.includes('group_admin');
  }

  async mayReceivePrivateMessage(wid: string): Promise<boolean> {
    return this.isDirectlyKnown(wid);
  }

  async hasPlane(input: { wid: string; plane: AccessPlane; scopeId?: string | undefined; groupId?: string | undefined }): Promise<boolean> {
    const planes = await this.getAccessPlanes(input);
    return planes.includes(input.plane);
  }

  async getAccessPlanes(input: {
    wid: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<AccessPlane[]> {
    const planes = new Set<AccessPlane>();
    const identityBase = await this.identityAddresses.findByWid(input.wid);
    const identity = identityBase
      ? await this.db.waIdentity.findUnique({
          where: { id: identityBase.id },
          include: {
            subowners: {
              where: { whatsAppAccountId: this.whatsAppAccountId },
              take: 1
            },
            aliases: true
          }
        })
      : null;
    const candidateWids = unique([input.wid, identity?.wid, ...(identity?.aliases.map((alias) => alias.wid) ?? [])]);

    const whatsAppSession = (this.db as PrismaClient & { whatsAppSession?: PrismaClient['whatsAppSession'] }).whatsAppSession;
    const boundOwner = whatsAppSession?.findFirst
      ? await whatsAppSession.findFirst({
        where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { in: candidateWids } }
      })
      : null;
    if (boundOwner || activeSubownerStatus(identity) === 'ACTIVE') {
      planes.add('bot_admin');
    }

    if (!identity) {
      return [...planes];
    }

    const now = new Date();
    const roleAssignments = await this.db.roleAssignment.findMany({
      where: {
        identityId: identity.id,
        revokedAt: null,
        ...(input.scopeId ? { scopeId: input.scopeId } : {}),
        scope: { whatsAppAccountId: this.whatsAppAccountId },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
      },
      include: { role: true }
    });

    if (roleAssignments.some((assignment) => GROUP_ADMIN_ROLES.has(assignment.role.name))) {
      planes.add('group_admin');
    }
    if (roleAssignments.some((assignment) => GROUP_MEMBER_ROLES.has(assignment.role.name))) {
      planes.add('group_member');
    }

    const adminOverride = await this.db.permissionOverride.findFirst({
      where: {
        identityId: identity.id,
        effect: PermissionEffect.ALLOW,
        ...(input.scopeId ? { scopeId: input.scopeId } : {}),
        scope: { whatsAppAccountId: this.whatsAppAccountId },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        permission: {
          OR: GROUP_ADMIN_PERMISSION_PREFIXES.map((prefix) => ({ action: { startsWith: prefix } }))
        }
      }
    });
    if (adminOverride) {
      planes.add('group_admin');
    }

    const accessScopeFilters: Prisma.IdentityAccessRecordWhereInput[] = [];
    if (input.scopeId) {
      accessScopeFilters.push({ OR: [{ scopeId: input.scopeId }, { scopeId: null }] });
    }
    if (input.groupId) {
      accessScopeFilters.push({ OR: [{ groupId: input.groupId }, { groupId: null }] });
    }

    const accessRecords = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: identity.id,
        active: true,
        ...(accessScopeFilters.length > 0 ? { AND: accessScopeFilters } : {})
      }
    });
    for (const record of accessRecords) {
      planes.add(fromDbPlane(record.plane));
    }

    return [...planes];
  }

  async managedGroupTargetsForWids(wids: string[]): Promise<ManagedGroupAccessTarget[]> {
    const uniqueWids = unique(wids);
    if (uniqueWids.length === 0) {
      return [];
    }
    const identities = await this.db.waIdentity.findMany({
      where: {
        OR: [
          { wid: { in: uniqueWids } },
          { aliases: { some: { wid: { in: uniqueWids } } } }
        ]
      },
      select: { id: true }
    });
    const identityIds = unique(identities.map((identity) => identity.id));
    if (identityIds.length === 0) {
      return [];
    }

    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: { in: identityIds },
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
      if (!record.group) {
        continue;
      }
      targets.set(record.group.id, {
        groupId: record.group.id,
        groupWid: record.group.chatId,
        displayName: record.group.displayName
      });
    }
    return [...targets.values()].sort((left, right) =>
      left.displayName.localeCompare(right.displayName) || left.groupWid.localeCompare(right.groupWid)
    );
  }

  async hasCurrentManagedGroupMembership(input: {
    wid: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
  }): Promise<boolean> {
    const identity = await this.identityAddresses.findByWid(input.wid);
    if (!identity) {
      return false;
    }

    const records = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: identity.id,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId,
            enrollmentStatus: EnrollmentStatus.ENROLLED,
            ...(input.groupId ? { id: input.groupId } : {}),
            ...(input.groupWid ? { chatId: input.groupWid } : {})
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

    if (!input.scopeId) {
      return records.some((record) => Boolean(record.group));
    }

    for (const record of records) {
      if (!record.group) {
        continue;
      }
      if (record.scopeId === input.scopeId && (!input.groupId || record.groupId === input.groupId)) {
        return true;
      }
      const scopes = await this.scopeResolver.resolveGroupScopes(record.group.chatId);
      if (scopes.some((scope) => scope.scopeId === input.scopeId && (!input.groupId || scope.groupId === input.groupId))) {
        return true;
      }
    }

    return false;
  }

  async rememberManagedGroupParticipant(input: {
    wid: string;
    aliases?: string[] | undefined;
    displayName?: string | undefined;
    chatId: string;
    isAdmin?: boolean | undefined;
    isSuperAdmin?: boolean | undefined;
  }): Promise<void> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(input.chatId),
      include: { scopes: true }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return;
    }

    const identity = await this.identities.ensureIdentity(
      input.wid,
      input.displayName,
      (input.aliases ?? []).map((wid) => ({ wid, source: 'managed_group' }))
    );
    const sourceKind =
      input.isAdmin || input.isSuperAdmin ? KnownAccessSourceKind.MANAGED_GROUP_ADMIN : KnownAccessSourceKind.MANAGED_GROUP_MEMBER;
    const plane = input.isAdmin || input.isSuperAdmin ? KnownAccessPlane.GROUP_ADMIN : KnownAccessPlane.GROUP_MEMBER;
    const scopeId = group.scopes[0]?.scopeId;

    const existing = await this.db.identityAccessRecord.findFirst({
      where: {
        identityId: identity.id,
        plane,
        sourceKind,
        runtimeBindingId: this.runtimeBindingId,
        groupId: group.id,
        scopeId: scopeId ?? null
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
      return;
    }

    await this.db.identityAccessRecord.create({
      data: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: identity.id,
        plane,
        sourceKind,
        groupId: group.id,
        scopeId: scopeId ?? null,
        active: true,
        lastSeenAt: new Date()
      }
    });
  }

  async syncManagedGroupParticipants(chatId: string, participants: GroupParticipant[]): Promise<number> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: { scopes: true }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      return 0;
    }

    const now = new Date();
    const scopeId = group.scopes[0]?.scopeId;
    const currentIdentityIds: string[] = [];
    for (const participant of participants) {
      const identity = await this.identities.ensureIdentity(participant.wid, participant.displayName);
      currentIdentityIds.push(identity.id);
      const isAdmin = participant.isAdmin || participant.isSuperAdmin;
      await this.rememberAccessRecord({
        identityId: identity.id,
        plane: isAdmin ? KnownAccessPlane.GROUP_ADMIN : KnownAccessPlane.GROUP_MEMBER,
        sourceKind: isAdmin ? KnownAccessSourceKind.MANAGED_GROUP_ADMIN : KnownAccessSourceKind.MANAGED_GROUP_MEMBER,
        groupId: group.id,
        scopeId: scopeId ?? undefined
      });
      await this.db.identityAccessRecord.updateMany({
        where: {
          identityId: identity.id,
          runtimeBindingId: this.runtimeBindingId,
          groupId: group.id,
          scopeId: scopeId ?? null,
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

    await this.db.groupRegistry.update({
      where: { id: group.id },
      data: {
        participantsSyncedAt: now,
        participantSyncStatus: 'success',
        participantSyncError: null
      }
    });

    return participants.length;
  }

  async rememberBotAdmin(input: {
    wid: string;
    sourceKind: typeof KnownAccessSourceKind.OWNER | typeof KnownAccessSourceKind.SUBOWNER;
    sourceId?: string | undefined;
  }): Promise<void> {
    const identity = await this.identities.ensureIdentity(input.wid);
    await this.rememberAccessRecord({
      identityId: identity.id,
      plane: KnownAccessPlane.BOT_ADMIN,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId
    });
  }

  async rememberIdentityAliases(input: {
    wid: string;
    aliases: string[];
    displayName?: string | undefined;
    source?: string | undefined;
  }): Promise<void> {
    await this.identities.ensureIdentity(
      input.wid,
      input.displayName,
      input.aliases.map((wid) => ({ wid, source: input.source ?? 'message_actor' }))
    );
  }

  async rememberRoleAccess(input: {
    wid: string;
    roleName: string;
    scopeId: string;
    sourceId?: string | undefined;
  }): Promise<void> {
    const identity = await this.identities.ensureIdentity(input.wid);
    const plane = GROUP_ADMIN_ROLES.has(input.roleName)
      ? KnownAccessPlane.GROUP_ADMIN
      : GROUP_MEMBER_ROLES.has(input.roleName)
        ? KnownAccessPlane.GROUP_MEMBER
        : undefined;
    if (!plane) {
      return;
    }
    await this.rememberAccessRecord({
      identityId: identity.id,
      plane,
      sourceKind: KnownAccessSourceKind.ROLE_ASSIGNMENT,
      sourceId: input.sourceId,
      scopeId: input.scopeId
    });
  }

  async deactivateBotAdmin(input: { wid: string; sourceKind: typeof KnownAccessSourceKind.SUBOWNER }): Promise<void> {
    const identity = await this.identityAddresses.findByWid(input.wid);
    if (!identity) {
      return;
    }
    await this.db.identityAccessRecord.updateMany({
      where: {
        identityId: identity.id,
        runtimeBindingId: this.runtimeBindingId,
        plane: KnownAccessPlane.BOT_ADMIN,
        sourceKind: input.sourceKind,
        active: true
      },
      data: { active: false, lastSeenAt: new Date() }
    });
  }

  async deactivateRoleAccess(sourceIds: string[]): Promise<void> {
    if (sourceIds.length === 0) {
      return;
    }
    await this.db.identityAccessRecord.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        sourceKind: KnownAccessSourceKind.ROLE_ASSIGNMENT,
        sourceId: { in: sourceIds },
        active: true
      },
      data: { active: false, lastSeenAt: new Date() }
    });
  }

  private async rememberAccessRecord(input: {
    identityId: string;
    plane: KnownAccessPlane;
    sourceKind: KnownAccessSourceKind;
    sourceId?: string | undefined;
    scopeId?: string | undefined;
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
        scopeId: input.scopeId ?? null,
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
        scopeId: input.scopeId ?? null,
        groupId: input.groupId ?? null,
        active: true,
        lastSeenAt: new Date()
      }
    });
  }

  private async ensureAccessRuntimeBinding(): Promise<void> {
    const bindingId = this.runtimeBindingId.trim();
    if (!bindingId) {
      throw new Error('Cannot remember access record without RUNTIME_BINDING_ID.');
    }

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

  private groupChatWhere(chatId: string): Prisma.GroupRegistryWhereUniqueInput {
    return {
      runtimeBindingId_chatId: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      }
    };
  }
}

function fromDbPlane(plane: KnownAccessPlane): AccessPlane {
  switch (plane) {
    case KnownAccessPlane.BOT_ADMIN:
      return 'bot_admin';
    case KnownAccessPlane.GROUP_ADMIN:
      return 'group_admin';
    case KnownAccessPlane.GROUP_MEMBER:
      return 'group_member';
  }
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
