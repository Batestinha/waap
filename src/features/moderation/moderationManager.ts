import { ModerationActionStatus, Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { PolicyEngine } from '../../authz/policyEngine';
import { IdentityRepository } from '../ownerManager/identityRepository';
import type { TransportAdapter } from '../../wa/transportTypes';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';

const DANGEROUS_ACTION_COOLDOWN_MS = 10_000;
const RATE_LIMIT_RETENTION_MS = 60 * 60 * 1000;

export class ModerationManager {
  private readonly identities: IdentityRepository;
  private readonly policy: PolicyEngine;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
    this.policy = new PolicyEngine(db);
  }

  async warn(input: {
    actorWid: string;
    targetWid: string;
    scopeId: string;
    chatId: string;
    reason: string;
  }): Promise<string> {
    await this.assertAllowed(input.actorWid, input.targetWid, input.scopeId, 'mod.warn');
    const { actor, target, groupId } = await this.identitiesForAction(input.actorWid, input.targetWid, input.chatId);
    const data: Prisma.ModerationActionUncheckedCreateInput = {
      scopeId: input.scopeId,
      actorIdentityId: actor.id,
      targetIdentityId: target.id,
      action: 'warn',
      reason: input.reason,
      status: ModerationActionStatus.APPLIED,
      ...(groupId ? { groupId } : {})
    };
    const action = await this.db.moderationAction.create({
      data
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      groupId,
      action: 'mod.warn',
      targetJson: { targetWid: input.targetWid, moderationActionId: action.id },
      metadataJson: { reason: input.reason }
    });
    return action.id;
  }

  async remove(input: {
    actorWid: string;
    targetWid: string;
    scopeId: string;
    chatId: string;
    reason: string;
    confirmed: boolean;
    transport: TransportAdapter;
  }): Promise<string> {
    this.assertConfirmed(input.confirmed);
    await this.assertCooldown(input.actorWid, 'remove', input.scopeId);
    const capabilities = await input.transport.getGroupCapabilities(input.chatId);
    await this.assertAllowed(input.actorWid, input.targetWid, input.scopeId, 'mod.remove_member', 'canRemoveMembers', capabilities.canRemoveMembers);
    const { actor, target, groupId } = await this.identitiesForAction(input.actorWid, input.targetWid, input.chatId);
    const data: Prisma.ModerationActionUncheckedCreateInput = {
      scopeId: input.scopeId,
      actorIdentityId: actor.id,
      targetIdentityId: target.id,
      action: 'remove_member',
      reason: input.reason,
      status: ModerationActionStatus.CONFIRMED,
      ...(groupId ? { groupId } : {})
    };
    const action = await this.db.moderationAction.create({
      data
    });
    await input.transport.removeParticipant(input.chatId, input.targetWid);
    await this.db.moderationAction.update({
      where: { id: action.id },
      data: { status: ModerationActionStatus.APPLIED }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      groupId,
      action: 'mod.remove_member',
      targetJson: { targetWid: input.targetWid, moderationActionId: action.id }
    });
    return action.id;
  }

  async setMessagesLock(input: {
    actorWid: string;
    scopeId: string;
    chatId: string;
    enabled: boolean;
    confirmed: boolean;
    transport: TransportAdapter;
  }): Promise<void> {
    this.assertConfirmed(input.confirmed);
    await this.assertCooldown(input.actorWid, input.enabled ? 'lock_group' : 'unlock_group', input.scopeId);
    const actionName = input.enabled ? 'mod.lock_group' : 'mod.unlock_group';
    const capabilities = await input.transport.getGroupCapabilities(input.chatId);
    await this.assertAllowed(input.actorWid, undefined, input.scopeId, actionName, 'canChangeInfo', capabilities.canChangeInfo);
    await input.transport.setGroupMessagesAdminsOnly(input.chatId, input.enabled);
    await this.audit.record({
      scopeId: input.scopeId,
      action: actionName,
      targetJson: { chatId: input.chatId, enabled: input.enabled }
    });
  }

  async setInfoLock(input: {
    actorWid: string;
    scopeId: string;
    chatId: string;
    enabled: boolean;
    confirmed: boolean;
    transport: TransportAdapter;
  }): Promise<void> {
    this.assertConfirmed(input.confirmed);
    await this.assertCooldown(input.actorWid, input.enabled ? 'lock_group_info' : 'unlock_group_info', input.scopeId);
    const capabilities = await input.transport.getGroupCapabilities(input.chatId);
    await this.assertAllowed(input.actorWid, undefined, input.scopeId, 'mod.lock_group', 'canChangeInfo', capabilities.canChangeInfo);
    await input.transport.setGroupInfoAdminsOnly(input.chatId, input.enabled);
  }

  async revokeInvite(input: {
    actorWid: string;
    scopeId: string;
    chatId: string;
    confirmed: boolean;
    transport: TransportAdapter;
  }): Promise<string | null> {
    this.assertConfirmed(input.confirmed);
    await this.assertCooldown(input.actorWid, 'revoke_invite', input.scopeId);
    const capabilities = await input.transport.getGroupCapabilities(input.chatId);
    await this.assertAllowed(input.actorWid, undefined, input.scopeId, 'mod.revoke_invite', 'canChangeInfo', capabilities.canChangeInfo);
    const code = await input.transport.revokeGroupInvite(input.chatId);
    await this.audit.record({
      scopeId: input.scopeId,
      action: 'mod.revoke_invite',
      targetJson: { chatId: input.chatId }
    });
    return code;
  }

  private async assertAllowed(
    actorWid: string,
    targetWid: string | undefined,
    scopeId: string,
    action: string,
    requiredBotCapability?: string,
    botCapabilityOk?: boolean
  ): Promise<void> {
    const decision = await this.policy.explain({
      actorWid,
      action,
      scopeId,
      ...(targetWid ? { targetWid } : {}),
      ...(requiredBotCapability ? { requiredBotCapability } : {}),
      ...(botCapabilityOk === undefined ? {} : { botCapabilityOk })
    });
    if (!decision.allowed) {
      throw new Error(decision.reasons.join(' '));
    }
  }

  private assertConfirmed(confirmed: boolean): void {
    if (!confirmed) {
      throw new Error('Dangerous moderation action requires typing CONFIRM.');
    }
  }

  private async assertCooldown(actorWid: string, action: string, scopeId?: string | undefined): Promise<void> {
    const now = Date.now();
    const scopeKey = scopeId ?? '';
    const lastAttemptAt = new Date(now);
    const cutoff = new Date(now - DANGEROUS_ACTION_COOLDOWN_MS);
    await this.db.actionRateLimit.deleteMany({
      where: {
        lastAttemptAt: { lt: new Date(now - RATE_LIMIT_RETENTION_MS) }
      }
    });
    try {
      await this.db.actionRateLimit.create({
        data: {
          actorWid,
          action,
          ...(scopeId ? { scopeId } : {}),
          scopeKey,
          lastAttemptAt
        }
      });
      return;
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        throw error;
      }
    }

    const updated = await this.db.actionRateLimit.updateMany({
      where: {
        actorWid,
        action,
        scopeKey,
        lastAttemptAt: { lte: cutoff }
      },
      data: {
        ...(scopeId ? { scopeId } : {}),
        lastAttemptAt
      }
    });
    if (updated.count !== 1) {
      throw new Error('Dangerous action rate limit is active. Try again shortly.');
    }
  }

  private async identitiesForAction(actorWid: string, targetWid: string, chatId: string) {
    const [actor, target, group] = await Promise.all([
      this.identities.ensureIdentity(actorWid),
      this.identities.ensureIdentity(targetWid),
      this.db.groupRegistry.findUnique({ where: { chatId } })
    ]);
    return {
      actor,
      target,
      groupId: group?.id
    };
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
