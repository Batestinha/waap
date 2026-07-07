import { randomUUID } from 'node:crypto';
import type { ManagementMode } from '@prisma/client';
import type { AuditLogger } from '../../audit/auditLog';
import type { BotJobQueue } from '../../jobs/queue';
import { enqueueJob, enqueuePluginJob } from '../../jobs/queue';
import { serializeScheduledEvent, type OutboxService } from '../../outbox/outboxService';
import type { GroupCapabilities, TransportAdapter } from '../../transport/transportTypes';
import { decommissionManagedGroup, type DecommissionManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { PluginManifest } from '../manifest';
import {
  isDangerousPluginActionType,
  isKnownPluginAction,
  type PluginAction
} from './pluginActionTypes';

export interface PluginActionExecutorDeps {
  transport: TransportAdapter;
  queue: BotJobQueue;
  audit: AuditLogger;
  outbox?: OutboxService | undefined;
  afterGroupDecommission?: ((result: DecommissionManagedGroupResult) => Promise<void>) | undefined;
}

export interface ExecutePluginActionInput {
  pluginId: string;
  manifest: PluginManifest;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: ManagementMode | undefined;
  action: PluginAction;
}

type ActionAuditStatus = 'executed' | 'rejected' | 'failed';

export class PluginActionExecutor {
  constructor(private readonly deps: PluginActionExecutorDeps) {}

  async execute(input: ExecutePluginActionInput): Promise<void> {
    if (!isKnownPluginAction(input.action)) {
      await this.audit(input, 'rejected', 'Unknown plugin action type');
      return;
    }

    const mode = input.managementMode ?? 'MANAGE';
    if (!this.allowedByMode(input, mode)) {
      await this.audit(input, 'rejected', `Action ${input.action.type} is not allowed in ${mode} mode`);
      return;
    }

    if (isDangerousPluginActionType(input.action.type)) {
      if (!input.manifest.dangerousActions.includes(input.action.type)) {
        await this.audit(input, 'rejected', `Dangerous action ${input.action.type} is not declared in plugin manifest`);
        return;
      }

      const capabilityCheck = await this.checkCapabilities(input);
      if (!capabilityCheck.ok) {
        await this.audit(input, 'rejected', capabilityCheck.reason);
        return;
      }
    }

    if (this.isGroupMessageSend(input.action)) {
      const capabilityCheck = await this.checkMessageSendCapabilities(input.action.chatId);
      if (!capabilityCheck.ok) {
        await this.audit(input, 'rejected', capabilityCheck.reason);
        return;
      }
    }

    try {
      await this.executeKnownAction(input);
      await this.audit(input, 'executed');
    } catch (error) {
      await this.audit(input, 'failed', error instanceof Error ? error.message : String(error));
    }
  }

  async executeMany(input: Omit<ExecutePluginActionInput, 'action'> & { actions: PluginAction[] }): Promise<void> {
    for (const action of input.actions) {
      await this.execute({ ...input, action });
    }
  }

  private allowedByMode(input: ExecutePluginActionInput, mode: ManagementMode): boolean {
    const actionType = input.action.type;
    if (mode === 'OBSERVE') {
      if (input.pluginId === 'official.nl-assistant' && actionType === 'message.sendText') {
        return true;
      }
      return actionType === 'audit.record' || actionType === 'plugin.enqueueJob';
    }
    if (mode === 'ASSIST') {
      return actionType === 'audit.record' ||
        actionType === 'plugin.enqueueJob' ||
        actionType === 'message.sendText' ||
        actionType === 'message.sendPoll' ||
        actionType === 'message.sendScheduledEvent' ||
        actionType === 'message.sendDocument' ||
        actionType === 'message.sendMedia';
    }
    return true;
  }

  private async checkMessageSendCapabilities(chatId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!chatId.endsWith('@g.us')) {
      return { ok: true };
    }
    const capabilities = await this.deps.transport.getGroupCapabilities(chatId);
    if (!capabilities.botIsMember) {
      return { ok: false, reason: 'Bot is not a group member' };
    }
    if (!capabilities.canSend) {
      return { ok: false, reason: 'Bot capability missing: canSend' };
    }
    return { ok: true };
  }

  private async checkCapabilities(input: ExecutePluginActionInput): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (input.action.type === 'community.unlinkGroup') {
      const capabilities = await this.deps.transport.getGroupCapabilities(input.action.parentCommunityWid);
      if (!capabilities.botIsAdmin) {
        return { ok: false, reason: 'Bot is not a community admin' };
      }
      return { ok: true };
    }

    const groupWid = this.actionGroupWid(input.action) ?? input.groupWid;
    if (!groupWid) {
      return { ok: false, reason: `Action ${input.action.type} requires group context` };
    }
    if (this.isGroupDecommissionAction(input.action.type)) {
      return { ok: true };
    }
    const capabilities = await this.deps.transport.getGroupCapabilities(groupWid);
    if (!capabilities.botIsAdmin) {
      return { ok: false, reason: 'Bot is not a group admin' };
    }
    const missingCapability = this.missingCapability(input.action.type, capabilities);
    return missingCapability
      ? { ok: false, reason: `Bot capability missing: ${missingCapability}` }
      : { ok: true };
  }

  private missingCapability(actionType: PluginAction['type'], capabilities: GroupCapabilities): string | undefined {
    switch (actionType) {
      case 'message.delete':
      case 'message.pin':
      case 'message.unpin':
        return capabilities.canDeleteMessages ? undefined : 'canDeleteMessages';
      case 'group.addParticipant':
        return capabilities.canAddMembers ? undefined : 'canAddMembers';
      case 'group.removeParticipant':
        return capabilities.canRemoveMembers ? undefined : 'canRemoveMembers';
      case 'group.promoteParticipant':
      case 'group.demoteParticipant':
        return capabilities.canPromoteDemote ? undefined : 'canPromoteDemote';
      case 'group.lockInfo':
      case 'group.unlockInfo':
        return capabilities.canChangeInfo ? undefined : 'canChangeInfo';
      case 'group.setSubject':
        return capabilities.canChangeInfo && capabilities.canSetSubject ? undefined : 'canSetSubject';
      case 'group.setDescription':
        return capabilities.canChangeInfo && capabilities.canSetDescription ? undefined : 'canSetDescription';
      case 'group.revokeInvite':
        return capabilities.canManageInvite ? undefined : 'canManageInvite';
      case 'group.approveMembershipRequest':
      case 'group.rejectMembershipRequest':
        return capabilities.canApproveMembers ? undefined : 'canApproveMembers';
      default:
        return undefined;
    }
  }

  private isGroupDecommissionAction(actionType: PluginAction['type']): boolean {
    return actionType === 'group.decommission' ||
      actionType === 'community.decommission' ||
      actionType === 'community.decommissionWithChildren';
  }

  private async executeKnownAction(input: ExecutePluginActionInput): Promise<void> {
    const action = input.action;
    switch (action.type) {
      case 'message.sendText':
        if (this.deps.outbox) {
          await this.deps.outbox.enqueue({
            dedupeKey: `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            payload: { kind: 'text', text: action.text }
          });
          await enqueueJob(this.deps.queue, 'outbox.send', { limit: 25 });
        } else {
          await this.deps.transport.sendText(action.chatId, action.text, {
            ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {})
          });
        }
        return;
      case 'message.sendPoll':
        if (this.deps.outbox) {
          await this.deps.outbox.enqueue({
            dedupeKey: `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            payload: {
              kind: 'poll',
              question: action.question,
              options: action.options,
              ...(action.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: action.allowMultipleAnswers } : {})
            }
          });
          await enqueueJob(this.deps.queue, 'outbox.send', { limit: 25 });
        } else {
          await this.deps.transport.sendPoll(action.chatId, action.question, action.options, {
            ...(action.allowMultipleAnswers !== undefined ? { allowMultipleAnswers: action.allowMultipleAnswers } : {})
          });
        }
        return;
      case 'message.sendScheduledEvent':
        if (this.deps.outbox) {
          await this.deps.outbox.enqueue({
            dedupeKey: `plugin:${input.pluginId}:${input.scopeId}:${randomUUID()}`,
            chatId: action.chatId,
            payload: { kind: 'scheduled-event', event: serializeScheduledEvent(action.event) }
          });
          await enqueueJob(this.deps.queue, 'outbox.send', { limit: 25 });
        } else {
          await this.deps.transport.sendScheduledEvent(action.chatId, action.event);
        }
        return;
      case 'message.sendDocument':
        await this.deps.transport.sendDocument(action.chatId, action.file, {
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {})
        });
        return;
      case 'message.sendMedia':
        await this.deps.transport.sendMedia(action.chatId, action.file, {
          ...(action.caption ? { caption: action.caption } : {}),
          ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
          ...(action.waitUntilMsgSent !== undefined ? { waitUntilMsgSent: action.waitUntilMsgSent } : {})
        });
        return;
      case 'message.delete':
        await this.deps.transport.deleteMessage(action.messageId);
        return;
      case 'message.pin':
        await this.deps.transport.pinMessage(action.messageId, action.durationSeconds);
        return;
      case 'message.unpin':
        await this.deps.transport.unpinMessage(action.messageId);
        return;
      case 'group.addParticipant':
        await this.deps.transport.addParticipant(action.groupWid, action.userWid);
        return;
      case 'group.removeParticipant':
        await this.deps.transport.removeParticipant(action.groupWid, action.userWid);
        return;
      case 'group.promoteParticipant':
        await this.deps.transport.promoteParticipant(action.groupWid, action.userWid);
        return;
      case 'group.demoteParticipant':
        await this.deps.transport.demoteParticipant(action.groupWid, action.userWid);
        return;
      case 'group.lockMessages':
        await this.deps.transport.setGroupMessagesAdminsOnly(action.groupWid, true);
        return;
      case 'group.unlockMessages':
        await this.deps.transport.setGroupMessagesAdminsOnly(action.groupWid, false);
        return;
      case 'group.lockInfo':
        await this.deps.transport.setGroupInfoAdminsOnly(action.groupWid, true);
        return;
      case 'group.unlockInfo':
        await this.deps.transport.setGroupInfoAdminsOnly(action.groupWid, false);
        return;
      case 'group.revokeInvite':
        await this.deps.transport.revokeGroupInvite(action.groupWid);
        return;
      case 'group.setSubject':
        await this.deps.transport.setGroupSubject(action.groupWid, action.subject);
        return;
      case 'group.setDescription':
        await this.deps.transport.setGroupDescription(action.groupWid, action.description);
        return;
      case 'group.approveMembershipRequest':
        await this.deps.transport.approveMembershipRequest(action.groupWid, action.userWid);
        return;
      case 'group.rejectMembershipRequest':
        await this.deps.transport.rejectMembershipRequest(action.groupWid, action.userWid);
        return;
      case 'community.unlinkGroup':
        await this.deps.transport.unlinkCommunityGroup(action.groupWid, action.parentCommunityWid);
        return;
      case 'group.leave':
        await this.deps.transport.leaveGroup(action.groupWid);
        return;
      case 'group.decommission':
      case 'community.decommission':
        await this.executeGroupDecommission({ chatId: action.groupWid });
        return;
      case 'community.decommissionWithChildren':
        await this.executeGroupDecommission({ chatId: action.groupWid, decommissionChildren: true });
        return;
      case 'plugin.enqueueJob':
        if (action.pluginId !== input.pluginId) {
          throw new Error('Plugins cannot enqueue jobs for other plugins');
        }
        if (!input.manifest.backgroundJobs.includes(action.jobName)) {
          throw new Error(`Plugin job is not declared in manifest: ${action.jobName}`);
        }
        await enqueuePluginJob(this.deps.queue, {
          pluginId: action.pluginId,
          jobName: action.jobName,
          scopeId: action.scopeId ?? input.scopeId,
          groupId: input.groupId,
          groupWid: input.groupWid,
          runAt: action.runAt,
          payload: action.payload,
          ...(action.dedupeKey ? { dedupeKey: action.dedupeKey } : {})
        });
        return;
      case 'audit.record':
        await this.deps.audit.record({
          scopeId: input.scopeId,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          action: action.action,
          ...(action.targetJson !== undefined ? { targetJson: action.targetJson } : {}),
          ...(action.metadataJson !== undefined ? { metadataJson: action.metadataJson } : {})
        });
        return;
    }
  }

  private async executeGroupDecommission(input: { chatId: string; decommissionChildren?: boolean | undefined }): Promise<void> {
    const result = await decommissionManagedGroup({
      transport: this.deps.transport,
      chatId: input.chatId,
      ...(input.decommissionChildren !== undefined ? { decommissionChildren: input.decommissionChildren } : {})
    });
    await this.deps.afterGroupDecommission?.(result);
  }

  private actionGroupWid(action: PluginAction): string | undefined {
    return 'groupWid' in action ? action.groupWid : undefined;
  }

  private isGroupMessageSend(action: PluginAction): action is Extract<
    PluginAction,
    { type: 'message.sendText' | 'message.sendPoll' | 'message.sendScheduledEvent' | 'message.sendDocument' | 'message.sendMedia' }
  > {
    return (
      action.type === 'message.sendText' ||
      action.type === 'message.sendPoll' ||
      action.type === 'message.sendScheduledEvent' ||
      action.type === 'message.sendDocument' ||
      action.type === 'message.sendMedia'
    ) && action.chatId.endsWith('@g.us');
  }

  private async audit(
    input: ExecutePluginActionInput,
    status: ActionAuditStatus,
    reason?: string | undefined
  ): Promise<void> {
    await this.deps.audit.record({
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      action: `plugin.action.${status}`,
      targetJson: {
        pluginId: input.pluginId,
        actionType: isKnownPluginAction(input.action) ? input.action.type : 'unknown',
        action: this.auditAction(input.action)
      },
      ...(reason ? { metadataJson: { reason } } : {})
    });
  }

  private auditAction(action: PluginAction): unknown {
    if (action.type !== 'message.sendDocument' && action.type !== 'message.sendMedia') {
      return action;
    }
    return {
      type: action.type,
      chatId: action.chatId,
      ...(action.type === 'message.sendMedia' && action.caption ? { caption: action.caption } : {}),
      ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {}),
      file: {
        filename: action.file.filename,
        mimeType: action.file.mimeType,
        ...(action.file.buffer ? { sizeBytes: action.file.buffer.length } : {}),
        hasPath: Boolean(action.file.path)
      }
    };
  }
}
