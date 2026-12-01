import { ManagementMode, ScopeKind } from '@prisma/client';
import { z } from 'zod';
import type { CommandContext, CommandRouter } from '../router/commandRouter';
import type { CommandTargetSpec } from '../router/commandMetadata';
import type { TranslateFn } from '../../platform/i18n';
import type {
  CommunityInheritancePolicyMutationResult,
  CommunityInheritancePolicyResult,
  CommunityInheritancePolicySummary,
  GroupInspectionSummary,
  GroupManager,
  GroupScopeSummary,
  GroupStateMutationResult
} from '../../platform/governance/groups/groupManager';

const MAX_GROUP_INSPECTION_LINES = 80;
const MAX_GROUP_SCOPE_INLINE = 20;

const groupChatIdSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

const GROUP_FLAG_TARGET: CommandTargetSpec = {
  kind: 'group',
  flag: ['group', 'chat-id'],
  fallback: 'current_group'
};
const GROUP_AT_POSITION_0: CommandTargetSpec = { ...GROUP_FLAG_TARGET, position: 0 };
const GROUP_AT_POSITION_1: CommandTargetSpec = { ...GROUP_FLAG_TARGET, position: 1 };

export function registerGroupCommands(router: CommandRouter, groups: GroupManager): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'either_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    auditAction: 'group.admin',
    mutation: 'none' as const
  };
  const inspectAdmin = {
    ...admin,
    interaction: 'private_same_chat' as const,
    permission: 'permission.inspect'
  };
  const mutationAdmin = {
    ...admin,
    permission: 'group.scope.manage',
    mutation: 'durable' as const,
    dangerous: true
  };

  router.register('gm', 'list', {
    ...inspectAdmin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 5,
      usage: '/gm list [status|scopeId]',
      descriptionKey: 'core.help.description.groupList'
    }
  }, async ({ command, t }) => {
    const result = await groups.listGroups(command.args[0]);
    if (!result.ok) {
      return {
        handled: true,
        text: t('core.group.unknownListFilter', {
          filter: result.filter,
          statuses: result.statuses.join('|')
        }), messageSlot: { key: 'core.group.unknownListFilter' }
      };
    }
    return {
      handled: true,
      text: formatGroupRows(result.groups, t('core.group.noKnownGroups'), t)
    };
  });

  router.register('gm', 'discover', {
    ...admin,
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 10,
      usage: '/gm discover',
      descriptionKey: 'core.help.description.groupDiscover'
    }
  }, async ({ transport, t }) => {
    const discovered = await groups.discover(transport);
    return {
      handled: true,
      text: discovered.length > 0 ? discovered.map((group) => `${group.displayName} (${group.chatId})`).join('\n') : t('core.group.noDiscovered')
    };
  });

  router.register('gm', 'add-group', {
    ...admin,
    interaction: 'either_same_chat',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 20,
      usage: '/gm add-group [chatId]',
      descriptionKey: 'core.help.description.groupAdd'
    }
  }, async ({ command, message, transport, t }) => {
    const target = resolveTargetGroupChatId(command.args[0], message.context, message.chatId);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.addFromGroup') : t('core.group.invalidGroupChatId')
      };
    }
    const scopeId = await groups.addCurrentGroup(message.senderWid, target.chatId);
    await groups.syncGroupCommunityMetadata(target.chatId, transport);
    await groups.syncCurrentGroupMembers(target.chatId, transport);
    return { handled: true, text: t('core.group.enrolled', { scopeId }), messageSlot: { key: 'core.group.enrolled' } };
  });

  router.register('gm', 'new-scope', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 30,
      usage: '/gm new-scope KIND Name',
      descriptionKey: 'core.help.description.groupNewScope'
    }
  }, async ({ message, command, t }) => {
    // MEMBER_COLLECTION: a group bundle whose people are its members (what the retired community kind meant).
    const requested = command.args[0];
    const memberCollection = requested === 'MEMBER_COLLECTION';
    const kind = (memberCollection ? ScopeKind.GROUP_BUNDLE : requested) as ScopeKind | undefined;
    const name = command.args.slice(1).join(' ');
    if (!kind || !Object.values(ScopeKind).includes(kind) || !name) {
      return { handled: true, text: t('core.group.usageNewScope', { kinds: [...Object.values(ScopeKind), 'MEMBER_COLLECTION'].join('|') }), messageSlot: { key: 'core.group.usageNewScope' } };
    }
    const scopeId = await groups.newScope(message.senderWid, kind, name, { memberCollection });
    return { handled: true, text: t('core.group.scopeCreated', { scopeId }), messageSlot: { key: 'core.group.scopeCreated' } };
  });

  router.register('gm', 'attach', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 40,
      usage: '/gm attach scopeId [chatId]',
      descriptionKey: 'core.help.description.groupAttach'
    }
  }, async ({ command, message, scopeId, transport, t }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const target = resolveTargetGroupChatId(command.args[1], message.context, message.chatId);
    if (!targetScopeId) {
      return { handled: true, text: t('core.group.usageAttach'), messageSlot: { key: 'core.group.usageAttach' } };
    }
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.usageAttach') : t('core.group.invalidGroupChatId')
      };
    }
    await groups.attach(targetScopeId, target.chatId);
    await groups.syncGroupCommunityMetadata(target.chatId, transport);
    await groups.syncCurrentGroupMembers(target.chatId, transport);
    return { handled: true, text: t('core.group.attached', { chatId: target.chatId, scopeId: targetScopeId }), messageSlot: { key: 'core.group.attached' } };
  });

  router.register('gm', 'detach', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 50,
      usage: '/gm detach scopeId [chatId]',
      descriptionKey: 'core.help.description.groupDetach'
    }
  }, async ({ command, message, scopeId, t }) => {
    const targetScopeId = command.args[0] ?? scopeId;
    const chatId = command.args[1] ?? message.chatId;
    if (!targetScopeId) {
      return { handled: true, text: t('core.group.usageDetach'), messageSlot: { key: 'core.group.usageDetach' } };
    }
    const count = await groups.detach(targetScopeId, chatId);
    return { handled: true, text: t('core.group.detached', { count }), messageSlot: { key: 'core.group.detached' } };
  });

  router.register('gm', 'mode', {
    ...admin,
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 60,
      usage: '/gm mode MODE [chatId|--group chatId]',
      descriptionKey: 'core.help.description.groupMode'
    },
    targets: [GROUP_AT_POSITION_1]
  }, async (context) => {
    const { t } = context;
    const mode = groupModeArg(context);
    if (!mode || !Object.values(ManagementMode).includes(mode)) {
      return { handled: true, text: t('core.group.usageMode', { modes: Object.values(ManagementMode).join('|') }), messageSlot: { key: 'core.group.usageMode' } };
    }
    const target = targetGroupChatId(context, 1);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.usageMode', { modes: Object.values(ManagementMode).join('|') }) : t('core.group.invalidGroupChatId')
      };
    }
    await groups.setMode(target.chatId, mode);
    return { handled: true, text: t('core.group.modeSet', { mode }), messageSlot: { key: 'core.group.modeSet' } };
  });

  router.register('gm', 'status', {
    ...inspectAdmin,
    interaction: 'either_same_chat',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 65,
      usage: '/gm status [chatId]',
      descriptionKey: 'core.help.description.groupStatus'
    }
  }, async ({ command, message, t }) => {
    const target = resolveTargetGroupChatId(command.args[0], message.context, message.chatId);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.usageStatus') : t('core.group.invalidGroupChatId')
      };
    }
    const group = await groups.getGroupStatus(target.chatId);
    return {
      handled: true,
      text: group ? formatGroupStatus(group) : t('core.group.notFound', { chatId: target.chatId })
    };
  });

  router.register('gm', 'health', {
    ...admin,
    mutation: 'cache',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 70,
      usage: '/gm health [chatId|--group chatId]',
      descriptionKey: 'core.help.description.groupHealth'
    },
    targets: [GROUP_AT_POSITION_0]
  }, async (context) => {
    const target = targetGroupChatId(context, 0);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? context.t('core.group.usageHealth') : context.t('core.group.invalidGroupChatId')
      };
    }
    return {
      handled: true,
      text: await groups.health(target.chatId, context.transport)
    };
  });

  router.register('gm', 'leave', {
    ...admin,
    interaction: 'either_same_chat',
    mutation: 'durable',
    dangerous: true,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 80,
      usage: '/gm leave [chatId]',
      descriptionKey: 'core.help.description.groupLeave'
    }
  }, async ({ command, message, t }) => {
    const target = resolveTargetGroupChatId(command.args[0], message.context, message.chatId);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.leaveFromGroup') : t('core.group.invalidGroupChatId')
      };
    }
    await groups.markLeft(target.chatId);
    return { handled: true, text: t('core.group.markedLeft'), messageSlot: { key: 'core.group.markedLeft' } };
  });

  router.register('gm', 'restore', {
    ...mutationAdmin,
    interaction: 'private_same_chat',
    auditAction: 'group.restored',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 82,
      usage: '/gm restore chatId',
      descriptionKey: 'core.help.description.groupRestore'
    }
  }, async ({ command, message, t }) => {
    const chatId = command.args[0];
    if (!chatId) {
      return { handled: true, text: t('core.group.usageRestore'), messageSlot: { key: 'core.group.usageRestore' } };
    }
    const target = parseExplicitGroupChatId(chatId);
    if (!target.ok) {
      return { handled: true, text: t('core.group.invalidGroupChatId'), messageSlot: { key: 'core.group.invalidGroupChatId' } };
    }
    const result = await groups.restoreGroup(target.chatId, message.senderWid);
    return { handled: true, text: formatGroupStateMutation(result, 'restore', t) };
  });

  router.register('gm', 'ignore', {
    ...mutationAdmin,
    interaction: 'either_same_chat',
    auditAction: 'group.ignored',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 84,
      usage: '/gm ignore [chatId]',
      descriptionKey: 'core.help.description.groupIgnore'
    }
  }, async ({ command, message, t }) => {
    const target = resolveTargetGroupChatId(command.args[0], message.context, message.chatId);
    if (!target.ok) {
      return {
        handled: true,
        text: target.reason === 'group-required' ? t('core.group.usageIgnore') : t('core.group.invalidGroupChatId')
      };
    }
    const result = await groups.ignoreGroup(target.chatId, message.senderWid);
    return { handled: true, text: formatGroupStateMutation(result, 'ignore', t) };
  });

  router.register('gm', 'unignore', {
    ...mutationAdmin,
    interaction: 'private_same_chat',
    auditAction: 'group.unignored',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 86,
      usage: '/gm unignore chatId',
      descriptionKey: 'core.help.description.groupUnignore'
    }
  }, async ({ command, message, t }) => {
    const chatId = command.args[0];
    if (!chatId) {
      return { handled: true, text: t('core.group.usageUnignore'), messageSlot: { key: 'core.group.usageUnignore' } };
    }
    const target = parseExplicitGroupChatId(chatId);
    if (!target.ok) {
      return { handled: true, text: t('core.group.invalidGroupChatId'), messageSlot: { key: 'core.group.invalidGroupChatId' } };
    }
    const result = await groups.unignoreGroup(target.chatId, message.senderWid);
    return { handled: true, text: formatGroupStateMutation(result, 'unignore', t) };
  });

  router.register('gm', 'ignored', {
    ...inspectAdmin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 90,
      usage: '/gm ignored',
      descriptionKey: 'core.help.description.groupIgnored'
    }
  }, async ({ t }) => {
    const ignoredGroups = await groups.listIgnoredGroups();
    return {
      handled: true,
      text: formatIgnoredRows(ignoredGroups, t)
    };
  });

  router.register('gm', 'community-policy', {
    ...inspectAdmin,
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 92,
      usage: '/gm community-policy chatId',
      descriptionKey: 'core.help.description.groupCommunityPolicy'
    }
  }, async ({ command, t }) => {
    const chatId = command.args[0];
    if (!chatId) {
      return { handled: true, text: t('core.group.usageCommunityPolicy'), messageSlot: { key: 'core.group.usageCommunityPolicy' } };
    }
    const target = parseExplicitGroupChatId(chatId);
    if (!target.ok) {
      return { handled: true, text: t('core.group.invalidGroupChatId'), messageSlot: { key: 'core.group.invalidGroupChatId' } };
    }
    return {
      handled: true,
      text: formatCommunityPolicyResult(await groups.getCommunityInheritancePolicy(target.chatId), t)
    };
  });

  router.register('gm', 'community-inherit', {
    ...mutationAdmin,
    interaction: 'private_same_chat',
    auditAction: 'group.community.inheritance.set',
    help: {
      familyKey: 'core.help.family.groupManagement',
      familyOrder: 50,
      order: 94,
      usage: '/gm community-inherit chatId on|off',
      descriptionKey: 'core.help.description.groupCommunityInherit'
    }
  }, async ({ command, message, transport, t }) => {
    const chatId = command.args[0];
    const enabled = parseOnOff(command.args[1]);
    if (!chatId || enabled === undefined) {
      return { handled: true, text: t('core.group.usageCommunityInherit'), messageSlot: { key: 'core.group.usageCommunityInherit' } };
    }
    const target = parseExplicitGroupChatId(chatId);
    if (!target.ok) {
      return { handled: true, text: t('core.group.invalidGroupChatId'), messageSlot: { key: 'core.group.invalidGroupChatId' } };
    }
    return {
      handled: true,
      text: formatCommunityPolicyMutation(
        await groups.setCommunityInheritanceEnabled(target.chatId, enabled, message.senderWid, transport),
        t
      )
    };
  });

}

type TargetGroupChatId =
  | { ok: true; chatId: string }
  | { ok: false; reason: 'group-required' | 'invalid-chat-id' };

function resolveTargetGroupChatId(
  explicitChatId: string | undefined,
  context: 'private' | 'group',
  currentChatId: string
): TargetGroupChatId {
  if (!explicitChatId) {
    return context === 'group'
      ? { ok: true, chatId: currentChatId }
      : { ok: false, reason: 'group-required' };
  }

  const parsed = groupChatIdSchema.safeParse(explicitChatId);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid-chat-id' };
  }
  return { ok: true, chatId: parsed.data };
}

function targetGroupChatId(context: CommandContext, fallbackArgIndex: number): TargetGroupChatId {
  const explicit = context.targets?.group?.id ?? context.command.args[fallbackArgIndex];
  return resolveTargetGroupChatId(explicit, context.message.context, context.message.chatId);
}

function groupModeArg(context: CommandContext): ManagementMode | undefined {
  return (context.remainingArgs?.[0] ?? context.command.args[0]) as ManagementMode | undefined;
}

function parseExplicitGroupChatId(chatId: string): TargetGroupChatId {
  const parsed = groupChatIdSchema.safeParse(chatId);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid-chat-id' };
  }
  return { ok: true, chatId: parsed.data };
}

function parseOnOff(input: string | undefined): boolean | undefined {
  switch (input?.toLowerCase()) {
    case 'on':
    case 'true':
    case 'enabled':
      return true;
    case 'off':
    case 'false':
    case 'disabled':
      return false;
    default:
      return undefined;
  }
}

function formatGroupRows(groups: GroupInspectionSummary[], emptyText: string, t: TranslateFn): string {
  if (groups.length === 0) {
    return emptyText;
  }
  const rows = groups.map(formatGroupRow);
  if (rows.length <= MAX_GROUP_INSPECTION_LINES) {
    return rows.join('\n');
  }
  return [
    ...rows.slice(0, MAX_GROUP_INSPECTION_LINES),
    t('core.group.outputTruncated', { limit: MAX_GROUP_INSPECTION_LINES })
  ].join('\n');
}

function formatIgnoredRows(groups: GroupInspectionSummary[], t: TranslateFn): string {
  if (groups.length === 0) {
    return t('core.group.noIgnored');
  }
  const rows = groups.map((group) => `${formatGroupRow(group)} ignoredReason=not stored`);
  if (rows.length <= MAX_GROUP_INSPECTION_LINES) {
    return rows.join('\n');
  }
  return [
    ...rows.slice(0, MAX_GROUP_INSPECTION_LINES),
    t('core.group.outputTruncated', { limit: MAX_GROUP_INSPECTION_LINES })
  ].join('\n');
}

function formatGroupRow(group: GroupInspectionSummary): string {
  return [
    `${group.displayName} (${group.chatId})`,
    `status=${group.enrollmentStatus}`,
    `managed=${group.enrollmentStatus === 'ENROLLED' ? 'yes' : 'no'}`,
    `ignored=${group.enrollmentStatus === 'IGNORED' ? 'yes' : 'no'}`,
    `mode=${group.managementMode}`,
    `community=${formatCommunityInline(group)}`,
    `scopes=${formatScopesInline(group.scopes)}`,
    `updated=${group.updatedAt.toISOString()}`
  ].join(' ');
}

function formatGroupStatus(group: GroupInspectionSummary): string {
  return [
    `chatId=${group.chatId}`,
    `name=${group.displayName}`,
    `status=${group.enrollmentStatus}`,
    `managed=${group.enrollmentStatus === 'ENROLLED' ? 'yes' : 'no'}`,
    `ignored=${group.enrollmentStatus === 'IGNORED' ? 'yes' : 'no'}`,
    `mode=${group.managementMode}`,
    `community=${formatCommunityInline(group)}`,
    `scopes=${formatScopesInline(group.scopes)}`,
    `createdAt=${group.createdAt.toISOString()}`,
    `updatedAt=${group.updatedAt.toISOString()}`,
    `botLastKnown=${group.latestCapability ? `member=${group.latestCapability.botIsMember} admin=${group.latestCapability.botIsAdmin} checkedAt=${group.latestCapability.checkedAt.toISOString()}` : 'unknown'}`
  ].join('\n');
}

function formatGroupStateMutation(
  result: GroupStateMutationResult,
  command: 'restore' | 'ignore' | 'unignore',
  t: TranslateFn
): string {
  if (result.kind === 'not-found') {
    return t('core.group.notFound', { chatId: result.chatId });
  }
  if (result.kind === 'rejected') {
    switch (result.reason) {
      case 'ignored-requires-unignore':
        return t('core.group.restoreIgnoredRequiresUnignore', { chatId: result.group.chatId });
      case 'left-requires-restore':
        return t('core.group.ignoreLeftRequiresRestore', { chatId: result.group.chatId });
    }
  }
  if (result.kind === 'noop') {
    switch (result.reason) {
      case 'already-active':
        return t('core.group.restoreAlreadyActive', {
          chatId: result.group.chatId,
          status: result.group.enrollmentStatus
        });
      case 'already-ignored':
        return t('core.group.ignoreAlreadyIgnored', { chatId: result.group.chatId });
      case 'not-ignored':
        return t('core.group.unignoreNotIgnored', {
          chatId: result.group.chatId,
          status: result.group.enrollmentStatus
        });
    }
  }

  const values = {
    chatId: result.group.chatId,
    previousStatus: result.previousStatus,
    newStatus: result.group.enrollmentStatus,
    mode: result.group.managementMode,
    scopes: formatScopesInline(result.group.scopes)
  };
  switch (command) {
    case 'restore':
      return t('core.group.restored', values);
    case 'ignore':
      return t('core.group.ignored', values);
    case 'unignore':
      return t('core.group.unignored', values);
  }
}

function formatCommunityPolicyResult(result: CommunityInheritancePolicyResult, t: TranslateFn): string {
  if (result.kind === 'not-found') {
    return t('core.group.notFound', { chatId: result.chatId });
  }
  return formatCommunityPolicy(result.policy);
}

function formatCommunityPolicyMutation(
  result: CommunityInheritancePolicyMutationResult,
  t: TranslateFn
): string {
  switch (result.kind) {
    case 'not-found':
      return t('core.group.notFound', { chatId: result.chatId });
    case 'updated':
      return t('core.group.communityPolicyUpdated', {
        policy: formatCommunityPolicy(result.policy)
      });
  }
}

function formatCommunityPolicy(policy: CommunityInheritancePolicySummary): string {
  const scopes = policy.inheritedScopes.length
    ? policy.inheritedScopes.map((scope) => `${scope.name}(${scope.id})`).join(',')
    : 'none';
  return [
    `community=${policy.communityName}(${policy.communityChatId})`,
    `inheritance=${policy.enabled ? 'on' : 'off'}`,
    `scopes=${scopes}`,
    policy.updatedAt ? `updated=${policy.updatedAt.toISOString()}` : undefined
  ].filter(Boolean).join(' ');
}

function formatScopesInline(scopes: GroupScopeSummary[]): string {
  if (scopes.length === 0) {
    return 'none';
  }
  const visible = scopes.slice(0, MAX_GROUP_SCOPE_INLINE).map((scope) => {
    const parent = scope.parentScopeId ? ` parent=${scope.parentName ?? scope.parentScopeId}(${scope.parentScopeId})` : '';
    return `${scope.name}(${scope.id}, kind=${scope.kind}${parent})`;
  });
  const hiddenCount = scopes.length - visible.length;
  return hiddenCount > 0 ? `${visible.join(', ')} +${hiddenCount} more` : visible.join(', ');
}

function formatCommunityInline(group: GroupInspectionSummary): string {
  const metadata = group.communityMetadata;
  if (!metadata || metadata.metadataSource === 'not-found') {
    return 'unknown';
  }
  return [
    metadata.linkedParentChatId ? `parent=${metadata.linkedParentChatId}` : 'parent=none',
    metadata.isCommunity !== undefined ? `isCommunity=${metadata.isCommunity}` : undefined,
    metadata.isCommunityAnnounce !== undefined ? `announce=${metadata.isCommunityAnnounce}` : undefined,
    `source=${metadata.metadataSource}`,
    `observed=${metadata.observedAt.toISOString()}`
  ].filter(Boolean).join(',');
}
