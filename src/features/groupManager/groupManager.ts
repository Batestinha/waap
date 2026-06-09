import { EnrollmentStatus, ManagementMode, ScopeKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { KnownGroup, TransportAdapter } from '../../wa/transportTypes';
import { IdentityRepository } from '../ownerManager/identityRepository';
import { IdentityAccessService } from '../../authz/accessPlanes';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';

export class GroupManager {
  private readonly identities: IdentityRepository;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.access = new IdentityAccessService(db);
  }

  async discover(transport: TransportAdapter): Promise<KnownGroup[]> {
    const groups = await transport.getKnownGroups();
    for (const group of groups) {
      await this.db.groupRegistry.upsert({
        where: { chatId: group.chatId },
        create: {
          chatId: group.chatId,
          displayName: group.displayName,
          enrollmentStatus: EnrollmentStatus.DISCOVERED
        },
        update: {
          displayName: group.displayName
        }
      });
    }
    return groups;
  }

  async addCurrentGroup(actorWid: string, chatId: string, displayName = 'Current group'): Promise<string> {
    const actor = await this.identities.ensureIdentity(actorWid);
    const group = await this.db.groupRegistry.upsert({
      where: { chatId },
      create: {
        chatId,
        displayName,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      update: { enrollmentStatus: EnrollmentStatus.ENROLLED }
    });
    const scope = await this.db.scope.create({
      data: {
        kind: ScopeKind.SINGLE_GROUP,
        name: displayName,
        createdByIdentityId: actor.id,
        groups: {
          create: { groupId: group.id }
        }
      }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: scope.id,
      groupId: group.id,
      action: 'group.enrolled',
      targetJson: { chatId }
    });
    return scope.id;
  }

  async newScope(actorWid: string, kind: ScopeKind, name: string): Promise<string> {
    const actor = await this.identities.ensureIdentity(actorWid);
    const scope = await this.db.scope.create({
      data: { kind, name, createdByIdentityId: actor.id }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: scope.id,
      action: 'scope.created',
      targetJson: { kind, name }
    });
    return scope.id;
  }

  async attach(scopeId: string, chatId: string): Promise<void> {
    const group = await this.db.groupRegistry.upsert({
      where: { chatId },
      create: { chatId, displayName: chatId, enrollmentStatus: EnrollmentStatus.ENROLLED },
      update: { enrollmentStatus: EnrollmentStatus.ENROLLED }
    });
    await this.db.scopeGroup.upsert({
      where: { scopeId_groupId: { scopeId, groupId: group.id } },
      create: { scopeId, groupId: group.id },
      update: {}
    });
  }

  async detach(scopeId: string, chatId: string): Promise<number> {
    const group = await this.db.groupRegistry.findUnique({ where: { chatId } });
    if (!group) {
      return 0;
    }
    const deleted = await this.db.scopeGroup.deleteMany({ where: { scopeId, groupId: group.id } });
    return deleted.count;
  }

  async setMode(chatId: string, mode: ManagementMode): Promise<void> {
    await this.db.groupRegistry.upsert({
      where: { chatId },
      create: {
        chatId,
        displayName: chatId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        managementMode: mode
      },
      update: { managementMode: mode }
    });
  }

  async health(chatId: string, transport: TransportAdapter): Promise<string> {
    const capabilities = await transport.getGroupCapabilities(chatId);
    await this.syncCurrentGroupMembers(chatId, transport);
    const group = await this.db.groupRegistry.findUnique({ where: { chatId } });
    if (group) {
      await this.db.groupCapabilitySnapshot.create({
        data: { groupId: group.id, ...capabilities }
      });
    }
    return Object.entries(capabilities)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
  }

  async markLeft(chatId: string): Promise<void> {
    await this.db.groupRegistry.updateMany({
      where: { chatId },
      data: { enrollmentStatus: EnrollmentStatus.LEFT }
    });
  }

  async syncCurrentGroupMembers(chatId: string, transport: TransportAdapter): Promise<number> {
    const participants = await transport.getGroupParticipants(chatId);
    for (const participant of participants) {
      await this.access.rememberManagedGroupParticipant({
        wid: participant.wid,
        displayName: participant.displayName,
        chatId,
        isAdmin: participant.isAdmin,
        isSuperAdmin: participant.isSuperAdmin
      });
    }
    return participants.length;
  }
}
