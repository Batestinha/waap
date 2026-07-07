import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { DoasConfig } from './config';

export type DoasActionName =
  | 'lock'
  | 'unlock'
  | 'delete'
  | 'approve'
  | 'reject'
  | 'add'
  | 'remove'
  | 'promote'
  | 'demote'
  | 'subject'
  | 'description'
  | 'info-lock'
  | 'info-unlock'
  | 'revoke-invite'
  | 'unlink-community'
  | 'leave'
  | 'decommission-group'
  | 'decommission-community'
  | 'decommission-community-children';

export interface DoasExecutionTarget {
  groupWid: string;
  groupId?: string | undefined;
  label?: string | undefined;
}

export interface DoasPlanInput {
  actionName: DoasActionName;
  targets: DoasExecutionTarget[];
  config: DoasConfig;
  confirmed: boolean;
  fanout: boolean;
  userWid?: string | undefined;
  text?: string | undefined;
  messageId?: string | undefined;
  botWid?: string | undefined;
  parentCommunityWid?: string | undefined;
}

export type DoasPlanResult =
  | { ok: true; actions: PluginAction[]; actionName: DoasActionName; targetCount: number }
  | { ok: false; reason: DoasPlanRejection };

export type DoasPlanRejection =
  | 'confirm-required'
  | 'group-target-required'
  | 'user-required'
  | 'text-required'
  | 'delete-reply-required'
  | 'fanout-unsupported'
  | 'bot-target-protected'
  | 'linked-parent-required';

const HIGH_RISK_ACTIONS = new Set<DoasActionName>([
  'remove',
  'promote',
  'demote',
  'revoke-invite',
  'unlink-community',
  'leave',
  'decommission-group',
  'decommission-community',
  'decommission-community-children'
]);

const FANOUT_UNSUPPORTED_ACTIONS = new Set<DoasActionName>([
  'delete',
  'approve',
  'reject',
  'decommission-community',
  'decommission-community-children'
]);

const DESTRUCTIVE_BOT_TARGET_ACTIONS = new Set<DoasActionName>([
  'reject',
  'remove',
  'demote'
]);

export function isDestructiveBotTargetAction(actionName: DoasActionName): boolean {
  return DESTRUCTIVE_BOT_TARGET_ACTIONS.has(actionName);
}

export function planDoasActions(input: DoasPlanInput): DoasPlanResult {
  if (input.targets.length === 0 && input.actionName !== 'delete') {
    return { ok: false, reason: 'group-target-required' };
  }
  if (input.fanout && FANOUT_UNSUPPORTED_ACTIONS.has(input.actionName)) {
    return { ok: false, reason: 'fanout-unsupported' };
  }
  if (requiresConfirmation(input) && !input.confirmed) {
    return { ok: false, reason: 'confirm-required' };
  }

  switch (input.actionName) {
    case 'delete':
      return input.messageId
        ? { ok: true, actionName: input.actionName, targetCount: 1, actions: [{ type: 'message.delete', messageId: input.messageId, reason: input.text || 'doas delete' }] }
        : { ok: false, reason: 'delete-reply-required' };
    case 'approve':
    case 'reject':
    case 'add':
    case 'remove':
    case 'promote':
    case 'demote':
      if (!input.userWid) {
        return { ok: false, reason: 'user-required' };
      }
      if (isProtectedBotTarget(input)) {
        return { ok: false, reason: 'bot-target-protected' };
      }
      return planGroupActions(input, (target) => membershipAction(input, target, input.userWid!));
    case 'subject':
    case 'description':
      if (!input.text) {
        return { ok: false, reason: 'text-required' };
      }
      return planGroupActions(input, (target) => profileTextAction(input, target, input.text!));
    case 'unlink-community':
      if (!input.parentCommunityWid) {
        return { ok: false, reason: 'linked-parent-required' };
      }
      return planGroupActions(input, (target) => communityUnlinkAction(input, target, input.parentCommunityWid!));
    case 'decommission-community':
    case 'decommission-community-children':
      return planGroupActions(input, (target) => communityDecommissionAction(input, target));
    default:
      return planGroupActions(input, (target) => groupAction(input, target));
  }
}

function isProtectedBotTarget(input: DoasPlanInput): boolean {
  return Boolean(
    input.botWid &&
    input.userWid === input.botWid &&
    isDestructiveBotTargetAction(input.actionName)
  );
}

function requiresConfirmation(input: DoasPlanInput): boolean {
  return Boolean(input.config.requireConfirmForHighRisk) &&
    (input.fanout || input.targets.length > 1 || HIGH_RISK_ACTIONS.has(input.actionName));
}

function planGroupActions(
  input: DoasPlanInput,
  buildAction: (target: DoasExecutionTarget) => PluginAction
): Extract<DoasPlanResult, { ok: true }> {
  return {
    ok: true,
    actionName: input.actionName,
    targetCount: input.targets.length,
    actions: input.targets.map(buildAction)
  };
}

function groupAction(input: DoasPlanInput, target: DoasExecutionTarget): PluginAction {
  const reason = input.text || `doas ${input.actionName}`;
  switch (input.actionName) {
    case 'lock':
      return { type: 'group.lockMessages', groupWid: target.groupWid, reason };
    case 'unlock':
      return { type: 'group.unlockMessages', groupWid: target.groupWid, reason };
    case 'info-lock':
      return { type: 'group.lockInfo', groupWid: target.groupWid, reason };
    case 'info-unlock':
      return { type: 'group.unlockInfo', groupWid: target.groupWid, reason };
    case 'revoke-invite':
      return { type: 'group.revokeInvite', groupWid: target.groupWid, reason };
    case 'leave':
      return { type: 'group.leave', groupWid: target.groupWid, reason };
    case 'decommission-group':
      return { type: 'group.decommission', groupWid: target.groupWid, reason };
    default:
      throw new Error(`Unsupported doas group action: ${input.actionName}`);
  }
}

function communityUnlinkAction(
  input: DoasPlanInput,
  target: DoasExecutionTarget,
  parentCommunityWid: string
): PluginAction {
  return {
    type: 'community.unlinkGroup',
    groupWid: target.groupWid,
    parentCommunityWid,
    reason: input.text || 'doas unlink-community'
  };
}

function communityDecommissionAction(input: DoasPlanInput, target: DoasExecutionTarget): PluginAction {
  const reason = input.text || `doas ${input.actionName}`;
  switch (input.actionName) {
    case 'decommission-community':
      return { type: 'community.decommission', groupWid: target.groupWid, reason };
    case 'decommission-community-children':
      return { type: 'community.decommissionWithChildren', groupWid: target.groupWid, reason };
    default:
      throw new Error(`Unsupported doas community decommission action: ${input.actionName}`);
  }
}

function membershipAction(input: DoasPlanInput, target: DoasExecutionTarget, userWid: string): PluginAction {
  const reason = input.text || `doas ${input.actionName}`;
  switch (input.actionName) {
    case 'approve':
      return { type: 'group.approveMembershipRequest', groupWid: target.groupWid, userWid, reason };
    case 'reject':
      return { type: 'group.rejectMembershipRequest', groupWid: target.groupWid, userWid, reason };
    case 'add':
      return { type: 'group.addParticipant', groupWid: target.groupWid, userWid, reason };
    case 'remove':
      return { type: 'group.removeParticipant', groupWid: target.groupWid, userWid, reason };
    case 'promote':
      return { type: 'group.promoteParticipant', groupWid: target.groupWid, userWid, reason };
    case 'demote':
      return { type: 'group.demoteParticipant', groupWid: target.groupWid, userWid, reason };
    default:
      throw new Error(`Unsupported doas membership action: ${input.actionName}`);
  }
}

function profileTextAction(input: DoasPlanInput, target: DoasExecutionTarget, text: string): PluginAction {
  switch (input.actionName) {
    case 'subject':
      return { type: 'group.setSubject', groupWid: target.groupWid, subject: text, reason: 'doas subject' };
    case 'description':
      return { type: 'group.setDescription', groupWid: target.groupWid, description: text, reason: 'doas description' };
    default:
      throw new Error(`Unsupported doas profile text action: ${input.actionName}`);
  }
}
