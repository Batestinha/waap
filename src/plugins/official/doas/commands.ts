import type { CommandMetadata, CommandTargetSpec } from '../../../adminBot/router/commandMetadata';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { requireOfficialCommandRuntime, requireScopeId } from '../shared';
import { isDestructiveBotTargetAction, planDoasActions, type DoasActionName, type DoasExecutionTarget, type DoasPlanRejection } from './actionPlanner';
import { parseDoasConfig, type DoasConfig } from './config';
import { DOAS_PERMISSIONS, DOAS_PLUGIN_ID } from './manifest';
import { resolveDoasFanoutTargets, type DoasFanoutMode } from './targetResolver';

const CHAT_TARGET: CommandTargetSpec = {
  kind: 'group',
  name: 'chat',
  flag: 'chat'
};

const SCOPE_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};

const DOAS_ACTIONS = [
  'lock',
  'unlock',
  'delete',
  'approve',
  'reject',
  'add',
  'remove',
  'promote',
  'demote',
  'subject',
  'description',
  'info-lock',
  'info-unlock',
  'revoke-invite',
  'unlink-community',
  'leave',
  'decommission-group',
  'decommission-community',
  'decommission-community-children'
] as const satisfies readonly DoasActionName[];

const MEMBERSHIP_ACTIONS = new Set<DoasActionName>(['approve', 'reject', 'add', 'remove']);
const ADMIN_ACTIONS = new Set<DoasActionName>(['promote', 'demote']);
const PROFILE_ACTIONS = new Set<DoasActionName>(['subject', 'description', 'info-lock', 'info-unlock']);
const COMMUNITY_ACTIONS = new Set<DoasActionName>(['unlink-community', 'decommission-community', 'decommission-community-children']);
const ADMIN_LIFECYCLE_ACTIONS = new Set<DoasActionName>(['leave', 'decommission-group']);

interface ParsedDoasArgs {
  args: string[];
  confirmed: boolean;
  fanout?: DoasFanoutMode | undefined;
  invalidFanout?: string | undefined;
}

type TargetResolution =
  | { ok: true; targets: DoasExecutionTarget[]; fanout: boolean }
  | { ok: false; reason: 'fanout-disabled' | 'fanout-permission-denied' | 'fanout-no-targets' | 'fanout-too-many'; count?: number | undefined; limit?: number | undefined };

export function registerDoasCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('doas', 'status', doasCommand(DOAS_PERMISSIONS.inspect, {
    mutation: 'none',
    auditAction: 'doas.status',
    dangerous: false
  }), async (ctx) => {
    if (ctx.message.context === 'group' && ctx.targets?.chat?.source === 'flag') {
      return { handled: true, text: ctx.t('official.doas.groupChatFlagPrivateOnly') };
    }
    const scopeId = requireScopeId(ctx);
    const config = parseDoasConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
    const target = primaryTarget(ctx);
    const capabilities = target && context.botCapabilitiesFor
      ? await context.botCapabilitiesFor(target.groupWid)
      : undefined;
    return {
      handled: true,
      text: ctx.t('official.doas.status', {
        enabled: String(config.enabled),
        confirmHighRisk: String(config.requireConfirmForHighRisk),
        fanout: String(config.fanout.enabled),
        maxFanout: String(config.fanout.maxTargets),
        target: target?.label ?? target?.groupWid ?? 'none',
        botAdmin: capabilities ? String(capabilities.botIsAdmin) : 'unknown'
      })
    };
  });

  for (const actionName of DOAS_ACTIONS) {
    router.register('doas', actionName, doasCommand(permissionForAction(actionName), {
      auditAction: `doas.${actionName}`,
      dangerous: true
    }), async (ctx) => {
      if (ctx.message.context === 'group' && ctx.targets?.chat?.source === 'flag') {
        return { handled: true, text: ctx.t('official.doas.groupChatFlagPrivateOnly') };
      }

      const scopeId = requireScopeId(ctx);
      const config = parseDoasConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
      if (!config.enabled) {
        return { handled: true, text: ctx.t('official.doas.disabled') };
      }

      const parsed = parseDoasArgs(effectiveArgs(ctx));
      if (parsed.invalidFanout) {
        return { handled: true, text: ctx.t('official.doas.usage') };
      }
      const primary = primaryTarget(ctx);
      if (!primary) {
        return { handled: true, text: ctx.t('official.doas.groupTargetRequired') };
      }

      const targetResolution = await resolveTargets({
        context,
        commandContext: ctx,
        config,
        primary,
        requestedFanout: parsed.fanout,
        scopeId
      });
      if (!targetResolution.ok) {
        return { handled: true, text: targetResolutionText(ctx, targetResolution) };
      }

      const actionInput = actionInputFor(ctx, actionName, parsed.args);
      const plan = planDoasActions({
        actionName,
        targets: targetResolution.targets,
        config,
        confirmed: parsed.confirmed,
        fanout: targetResolution.fanout,
        ...(await botProtectionInput(context, actionName)),
        ...(await parentCommunityInput(context, scopeId, actionName)),
        ...actionInput
      });
      if (!plan.ok) {
        return { handled: true, text: rejectionText(ctx, plan.reason) };
      }

      return {
        handled: true,
        text: ctx.t('official.doas.planned', {
          action: actionName,
          count: String(plan.targetCount)
        }),
        pluginActions: plan.actions
      };
    });
  }
}

function doasCommand(permission: string, input: {
  mutation?: CommandMetadata['mutation'] | undefined;
  auditAction: string;
  dangerous?: boolean | undefined;
}): CommandMetadata {
  const mutation = input.mutation ?? 'durable';
  return {
    plane: 'group_operation',
    interaction: 'either_same_chat',
    pluginId: DOAS_PLUGIN_ID,
    permission,
    requiresManagedGroup: true,
    privateManagedTarget: {
      mode: 'infer_group_or_community',
      explicitTargetName: 'chat',
      collapseCommunities: true
    },
    targets: [CHAT_TARGET, SCOPE_TARGET],
    mutation,
    auditAction: input.auditAction,
    ...(input.dangerous !== undefined ? { dangerous: input.dangerous } : {}),
    assistant: {
      intentTags: ['doas', input.auditAction.replace(/^doas\./, '')],
      executable: true,
      requiresConfirmation: mutation !== 'none' || Boolean(input.dangerous)
    },
    help: {
      familyKey: 'official.doas.help.family',
      descriptionKey: 'official.doas.help.command',
      usage: '/doas status|lock|unlock|delete|approve|reject|add|remove|promote|demote|subject|description|info-lock|info-unlock|revoke-invite|unlink-community|leave|decommission-group|decommission-community|decommission-community-children'
    }
  };
}

function permissionForAction(actionName: DoasActionName): string {
  if (ADMIN_ACTIONS.has(actionName)) {
    return DOAS_PERMISSIONS.admin;
  }
  if (MEMBERSHIP_ACTIONS.has(actionName)) {
    return DOAS_PERMISSIONS.membership;
  }
  if (PROFILE_ACTIONS.has(actionName)) {
    return DOAS_PERMISSIONS.profile;
  }
  if (COMMUNITY_ACTIONS.has(actionName)) {
    return DOAS_PERMISSIONS.admin;
  }
  if (ADMIN_LIFECYCLE_ACTIONS.has(actionName)) {
    return DOAS_PERMISSIONS.admin;
  }
  return DOAS_PERMISSIONS.moderate;
}

async function resolveTargets(input: {
  context: PluginCommandContext;
  commandContext: CommandContext;
  config: DoasConfig;
  primary: DoasExecutionTarget;
  requestedFanout?: DoasFanoutMode | undefined;
  scopeId: string;
}): Promise<TargetResolution> {
  const fanoutMode = input.requestedFanout ?? (
    input.config.fanout.enabled && !input.config.fanout.requireExplicitFlag ? 'children' : undefined
  );
  if (!fanoutMode) {
    return { ok: true, targets: [input.primary], fanout: false };
  }
  if (!input.config.fanout.enabled) {
    return { ok: false, reason: 'fanout-disabled' };
  }

  const fanoutPermission = await input.context.explainPermission?.({
    actorWid: input.commandContext.message.senderWid,
    action: DOAS_PERMISSIONS.communityFanout,
    scopeId: input.scopeId,
    pluginId: DOAS_PLUGIN_ID,
    ...(input.commandContext.groupId ? { groupId: input.commandContext.groupId } : {})
  });
  if (!fanoutPermission?.allowed) {
    return { ok: false, reason: 'fanout-permission-denied' };
  }

  const targets = await resolveDoasFanoutTargets({
    rootGroupWid: input.primary.groupWid,
    mode: fanoutMode,
    includeParentByDefault: input.config.fanout.includeParentByDefault
  });
  if (targets.length === 0) {
    return { ok: false, reason: 'fanout-no-targets' };
  }
  if (targets.length > input.config.fanout.maxTargets) {
    return {
      ok: false,
      reason: 'fanout-too-many',
      count: targets.length,
      limit: input.config.fanout.maxTargets
    };
  }
  return { ok: true, targets, fanout: true };
}

function parseDoasArgs(args: string[]): ParsedDoasArgs {
  const parsed: ParsedDoasArgs = {
    args: [],
    confirmed: false
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--confirm') {
      parsed.confirmed = true;
      continue;
    }
    if (arg.startsWith('--fanout=')) {
      const mode = parseFanoutMode(arg.slice('--fanout='.length));
      if (!mode) {
        parsed.invalidFanout = arg;
      } else {
        parsed.fanout = mode;
      }
      continue;
    }
    if (arg === '--fanout') {
      const mode = parseFanoutMode(args[index + 1]);
      if (!mode) {
        parsed.invalidFanout = args[index + 1] ?? arg;
      } else {
        parsed.fanout = mode;
        index += 1;
      }
      continue;
    }
    parsed.args.push(arg);
  }
  return parsed;
}

function parseFanoutMode(value: string | undefined): DoasFanoutMode | undefined {
  return value === 'children' || value === 'all' ? value : undefined;
}

function actionInputFor(
  ctx: CommandContext,
  actionName: DoasActionName,
  args: string[]
): { userWid?: string | undefined; text?: string | undefined; messageId?: string | undefined } {
  if (actionName === 'delete') {
    const text = args.join(' ').trim();
    return {
      ...(ctx.message.quotedMsgId ? { messageId: ctx.message.quotedMsgId } : {}),
      ...(text ? { text } : {})
    };
  }
  if (MEMBERSHIP_ACTIONS.has(actionName) || ADMIN_ACTIONS.has(actionName)) {
    const parsedUser = parseUserArg(ctx, args);
    const text = args.slice(parsedUser.consumedArgs).join(' ').trim();
    return {
      ...(parsedUser.userWid ? { userWid: parsedUser.userWid } : {}),
      ...(text ? { text } : {})
    };
  }
  const text = args.join(' ').trim();
  return {
    ...(text ? { text } : {})
  };
}

function parseUserArg(ctx: CommandContext, args: string[]): { userWid?: string | undefined; consumedArgs: number } {
  const mention = ctx.command.mentions[0];
  if (mention) {
    return {
      userWid: mention,
      consumedArgs: args[0]?.startsWith('@') ? 1 : 0
    };
  }
  return args[0]
    ? { userWid: args[0], consumedArgs: 1 }
    : { consumedArgs: 0 };
}

function primaryTarget(ctx: CommandContext): DoasExecutionTarget | undefined {
  const groupWid = ctx.groupWid ?? (ctx.message.context === 'group' ? ctx.message.chatId : undefined);
  if (!groupWid) {
    return undefined;
  }
  return {
    groupWid,
    ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
    label: ctx.targets?.chat?.raw ?? groupWid
  };
}

function effectiveArgs(ctx: CommandContext): string[] {
  return ctx.remainingArgs ?? ctx.command.args;
}

function rejectionText(ctx: CommandContext, reason: DoasPlanRejection): string {
  switch (reason) {
    case 'confirm-required':
      return ctx.t('official.doas.confirmRequired');
    case 'delete-reply-required':
      return ctx.t('official.doas.deleteReplyRequired');
    case 'user-required':
      return ctx.t('official.doas.userRequired');
    case 'text-required':
      return ctx.t('official.doas.textRequired');
    case 'group-target-required':
      return ctx.t('official.doas.groupTargetRequired');
    case 'fanout-unsupported':
      return ctx.t('official.doas.fanoutUnsupported');
    case 'bot-target-protected':
      return ctx.t('official.doas.botTargetProtected');
    case 'linked-parent-required':
      return ctx.t('official.doas.linkedParentRequired');
  }
}

async function parentCommunityInput(
  context: PluginCommandContext,
  scopeId: string,
  actionName: DoasActionName
): Promise<{ parentCommunityWid?: string | undefined }> {
  if (actionName !== 'unlink-community') {
    return {};
  }
  const parentCommunityWid = await context.communityGroupWidForScope?.(scopeId);
  return parentCommunityWid ? { parentCommunityWid } : {};
}

async function botProtectionInput(
  context: PluginCommandContext,
  actionName: DoasActionName
): Promise<{ botWid?: string | undefined }> {
  if (!isDestructiveBotTargetAction(actionName)) {
    return {};
  }
  const botWid = await context.getCurrentBotWid?.().catch(() => undefined);
  return botWid ? { botWid } : {};
}

function targetResolutionText(ctx: CommandContext, resolution: Exclude<TargetResolution, { ok: true }>): string {
  switch (resolution.reason) {
    case 'fanout-disabled':
      return ctx.t('official.doas.fanoutDisabled');
    case 'fanout-permission-denied':
      return ctx.t('official.doas.fanoutPermissionDenied');
    case 'fanout-no-targets':
      return ctx.t('official.doas.fanoutNoTargets');
    case 'fanout-too-many':
      return ctx.t('official.doas.fanoutTooMany', {
        count: String(resolution.count ?? 0),
        limit: String(resolution.limit ?? 0)
      });
  }
}
