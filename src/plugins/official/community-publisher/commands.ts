import { PermissionEffect } from '@prisma/client';
import type { CommandMetadata, CommandTargetSpec } from '../../../adminBot/router/commandMetadata';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { ScheduledEventInput } from '../../../platform/transport/transportTypes';
import { formatUserLabel } from '../../../platform/identity/userLabel';
import {
  parseBoolean,
  requireOfficialCommandRuntime,
  requireScopeId
} from '../shared';
import { parseGroupWid, parsePublisherConfig, type PublisherConfig } from './config';
import {
  COMMUNITY_PUBLISHER_PLUGIN_ID,
  COMMUNITY_PUBLISHER_PERMISSIONS,
  permissionForCapability,
  type CommunityPublisherCapability
} from './manifest';
import {
  parseCapabilityList,
  parseEventArgs,
  parseTextArgs
} from './parser';
import {
  createPublisherPollFlowDefinition,
  isPublisherPollDraftSnapshot,
  PUBLISHER_POLL_CONFIRM_PURPOSE,
  publisherPollDraftWasConfirmed,
  publishPollDraft
} from './pollFlow';
import { savePublisherPollDraft } from './pollStore';
import { buildPublisherActions, withAttribution } from './publishing';

const SCOPE_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};

export function registerCommunityPublisherCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;
  registerPollDraftCompletionHandler(context, runtime);

  router.register('pub', 'status', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.configure, {
    mutation: 'none',
    auditAction: 'community-publisher.status',
    usage: '/pub status',
    descriptionKey: 'official.community-publisher.help.pub'
  }), async (ctx) => {
    const config = parsePublisherConfig(await runtime.configFor(requireScopeId(ctx)));
    return { handled: true, text: formatStatus(config) };
  });

  router.register('pub', 'config', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.configure, {
    auditAction: 'community-publisher.config',
    usage: '/pub config enabled=on announcementGroup=<chatId>',
    descriptionKey: 'official.community-publisher.help.pub'
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const args = effectiveArgs(ctx);
    if (args.length === 0) {
      return { handled: true, text: formatStatus(parsePublisherConfig(await runtime.configFor(scopeId))) };
    }
    const patch = configPatch(args);
    if (!patch) {
      return { handled: true, text: ctx.t('official.community-publisher.usagePubConfig') };
    }
    await runtime.setConfig(scopeId, patch);
    return { handled: true, text: ctx.t('official.community-publisher.updated') };
  });

  router.register('pub', 'allow', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.delegate, {
    auditAction: 'community-publisher.delegate.allowed',
    dangerous: true,
    usage: '/pub allow @user poll|event|text|all',
    descriptionKey: 'official.community-publisher.help.pub'
  }), async (ctx) => {
    const parsed = delegateArgs(ctx);
    if (!parsed.targetWid || !parsed.capabilities) {
      return { handled: true, text: ctx.t('official.community-publisher.usagePubAllow') };
    }
    const scopeId = requireScopeId(ctx);
    for (const capability of parsed.capabilities) {
      const result = await context.permissions.setOverride({
        actorWid: ctx.message.senderWid,
        targetWid: parsed.targetWid,
        action: permissionForCapability(capability),
        effect: PermissionEffect.ALLOW,
        scopeId,
        reason: 'community publisher delegation'
      });
      if (!result.ok) {
        return { handled: true, text: `Unable to grant ${capability}: ${result.reason}` };
      }
    }
    return {
      handled: true,
      text: ctx.t('official.community-publisher.delegateUpdated')
    };
  });

  router.register('pub', 'revoke', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.delegate, {
    auditAction: 'community-publisher.delegate.revoked',
    dangerous: true,
    usage: '/pub revoke @user poll|event|text|all',
    descriptionKey: 'official.community-publisher.help.pub'
  }), async (ctx) => {
    const parsed = delegateArgs(ctx);
    if (!parsed.targetWid || !parsed.capabilities) {
      return { handled: true, text: ctx.t('official.community-publisher.usagePubRevoke') };
    }
    const scopeId = requireScopeId(ctx);
    for (const capability of parsed.capabilities) {
      const result = await context.permissions.clearOverride({
        actorWid: ctx.message.senderWid,
        targetWid: parsed.targetWid,
        action: permissionForCapability(capability),
        scopeId
      });
      if (!result.ok) {
        return { handled: true, text: `Unable to revoke ${capability}: ${result.reason}` };
      }
    }
    return {
      handled: true,
      text: ctx.t('official.community-publisher.delegateRevoked')
    };
  });

  router.register('pub', 'list', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.delegate, {
    mutation: 'none',
    auditAction: 'community-publisher.delegate.list',
    usage: '/pub list',
    descriptionKey: 'official.community-publisher.help.pub'
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const overrides = (await context.permissions.listOverrides({ kind: 'query', value: scopeId }))
      .filter((override) => override.effect === PermissionEffect.ALLOW)
      .filter((override) => override.scopeId === scopeId)
      .filter((override) => override.permissionAction.startsWith('community-publisher.publish.'));
    if (overrides.length === 0) {
      return { handled: true, text: ctx.t('official.community-publisher.noDelegates') };
    }
    return {
      handled: true,
      text: overrides
        .map((override) => `${formatUserLabel(override.principalWid, override.principalDisplayName)} ${capabilityFromPermission(override.permissionAction)}`)
        .join('\n')
    };
  });

  router.register('poll', '*', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll, {
    mutation: 'durable',
    dangerous: true,
    auditAction: 'community-publisher.poll.draft',
    usage: '/poll ["Community title"]',
    descriptionKey: 'official.community-publisher.help.poll'
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const ready = await publisherReady(ctx, context, parsePublisherConfig(await runtime.configFor(scopeId, ctx.message.senderWid)));
    if (!ready.ok) {
      return { handled: true, text: ready.text };
    }

    const flowSessionId = await context.flowEngine.startFlow({
      definition: createPublisherPollFlowDefinition(),
      message: ctx.message,
      scopeId,
      conversationChatId: ctx.message.senderWid,
      conversationContext: 'private'
    });
    await savePublisherPollDraft(runtime.dataStore, {
      flowSessionId,
      scopeId,
      actorWid: ctx.message.senderWid,
      actorLabel: actorLabelFor(ctx),
      sourceChatId: ctx.message.chatId,
      sourceMessageId: ctx.message.id,
      createdAt: new Date().toISOString()
    });

    return ctx.message.context === 'group'
      ? { handled: true, text: ctx.t('official.community-publisher.pollDraftStartedGroup') }
      : { handled: true, response: { kind: 'none' } };
  });

  router.register('publish', 'event', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.publishEvent, {
    mutation: 'durable',
    dangerous: true,
    auditAction: 'community-publisher.publish.event',
    usage: '/publish event "Title" starts=2026-07-01T18:00:00+01:00 timezone=Europe/Lisbon',
    descriptionKey: 'official.community-publisher.help.publish'
  }), async (ctx) => {
    const ready = await publisherReady(ctx, context, parsePublisherConfig(await runtime.configFor(requireScopeId(ctx), ctx.message.senderWid)));
    if (!ready.ok) {
      return { handled: true, text: ready.text };
    }
    const parsed = parseEventArgs(effectiveArgs(ctx), ready.config.defaultTimezone);
    if (!parsed.ok) {
      return { handled: true, text: ctx.t('official.community-publisher.usageEvent') };
    }
    if (!eventFitsLimits(parsed.value, ready.config)) {
      return { handled: true, text: ctx.t('official.community-publisher.eventTooLong') };
    }
    return publishResult(ctx, ready.config, ready.announcementGroupWid, {
      kind: 'event',
      event: parsed.value
    });
  });

  router.register('publish', 'text', publisherCommand(COMMUNITY_PUBLISHER_PERMISSIONS.publishText, {
    mutation: 'durable',
    dangerous: true,
    auditAction: 'community-publisher.publish.text',
    usage: '/publish text Message...',
    descriptionKey: 'official.community-publisher.help.publish'
  }), async (ctx) => {
    const ready = await publisherReady(ctx, context, parsePublisherConfig(await runtime.configFor(requireScopeId(ctx), ctx.message.senderWid)));
    if (!ready.ok) {
      return { handled: true, text: ready.text };
    }
    const parsed = parseTextArgs(effectiveArgs(ctx));
    if (!parsed.ok) {
      return { handled: true, text: ctx.t('official.community-publisher.usageText') };
    }
    const attributedText = withAttribution(parsed.value, actorLabelFor(ctx), ready.config.attribution);
    if (characterLength(attributedText) > ready.config.limits.maxTextLength) {
      return { handled: true, text: ctx.t('official.community-publisher.textTooLong') };
    }
    return publishResult(ctx, ready.config, ready.announcementGroupWid, {
      kind: 'text',
      text: parsed.value
    });
  });
}

function registerPollDraftCompletionHandler(
  context: PluginCommandContext,
  runtime: ReturnType<typeof requireOfficialCommandRuntime>
): void {
  if (
    typeof context.flowEngine.registerPromptHandler !== 'function' ||
    typeof context.flowEngine.getSessionSnapshot !== 'function'
  ) {
    return;
  }

  context.flowEngine.registerPromptHandler(PUBLISHER_POLL_CONFIRM_PURPOSE, async (lock, activeTransport) => {
    if (!lock.flowSessionId) {
      return false;
    }
    const snapshot = await context.flowEngine.getSessionSnapshot(lock.flowSessionId);
    if (!isPublisherPollDraftSnapshot(snapshot)) {
      return false;
    }
    if (!publisherPollDraftWasConfirmed(lock)) {
      await activeTransport.sendText(snapshot.chatId, 'Poll draft cancelled.');
      return true;
    }

    const result = await publishPollDraft({ runtime, snapshot, pollTransport: activeTransport });
    await activeTransport.sendText(snapshot.chatId, result.text);
    return true;
  });
}

function publisherCommand(permission: string, input: {
  mutation?: CommandMetadata['mutation'] | undefined;
  auditAction: string;
  dangerous?: boolean | undefined;
  usage: string;
  descriptionKey: string;
  assistant?: CommandMetadata['assistant'] | undefined;
}): CommandMetadata {
  return {
    plane: 'group_operation',
    interaction: 'either_same_chat',
    pluginId: COMMUNITY_PUBLISHER_PLUGIN_ID,
    permission,
    requiresManagedGroup: true,
    privateManagedTarget: {
      mode: 'infer_group_or_community',
      explicitArgPosition: 0,
      collapseCommunities: true
    },
    targets: [SCOPE_TARGET],
    mutation: input.mutation ?? 'durable',
    auditAction: input.auditAction,
    ...(input.dangerous !== undefined ? { dangerous: input.dangerous } : {}),
    assistant: input.assistant ?? assistantMetadata(input.usage, input.mutation ?? 'durable', Boolean(input.dangerous)),
    help: {
      familyKey: 'official.community-publisher.help.family',
      descriptionKey: input.descriptionKey,
      usage: input.usage
    }
  };
}

function assistantMetadata(
  usage: string,
  mutation: CommandMetadata['mutation'],
  dangerous: boolean
): CommandMetadata['assistant'] {
  if (usage === '/poll ["Community title"]') {
    return {
      summary: 'Starts a private guided poll draft for the configured announcement group; it does not publish a complete poll from the first command.',
      intentTags: ['publish', 'poll', 'announcement'],
      argumentHints: ['No poll details are required in the command; the flow asks follow-up questions privately.'],
      examples: ['/poll'],
      executable: true,
      requiresConfirmation: true
    };
  }
  return {
    intentTags: usage.replace(/^\//, '').split(/\s+/).filter(Boolean).slice(0, 3),
    executable: true,
    requiresConfirmation: mutation !== 'none' || dangerous
  };
}

function configPatch(args: string[]): Record<string, unknown> | undefined {
  const patch: Record<string, unknown> = {};
  for (const arg of args) {
    const separator = arg.indexOf('=');
    if (separator <= 0) {
      return undefined;
    }
    const key = arg.slice(0, separator);
    const value = arg.slice(separator + 1);
    switch (key) {
      case 'enabled':
      case 'allowMentions': {
        const parsed = parseBoolean(value);
        if (parsed === undefined) {
          return undefined;
        }
        patch[key] = parsed;
        break;
      }
      case 'announcementGroup':
      case 'announcementGroupWid': {
        const parsed = parseGroupWid(value);
        if (!parsed) {
          return undefined;
        }
        patch.announcementGroupWid = parsed;
        break;
      }
      case 'attribution':
        if (value !== 'prefix' && value !== 'footer') {
          return undefined;
        }
        patch.attribution = value;
        break;
      case 'defaultTimezone':
        patch.defaultTimezone = value;
        break;
      default:
        return undefined;
    }
  }
  return patch;
}

function delegateArgs(ctx: CommandContext): {
  targetWid?: string | undefined;
  capabilities?: CommunityPublisherCapability[] | undefined;
} {
  const args = effectiveArgs(ctx);
  const mentioned = ctx.command.mentions[0];
  if (mentioned) {
    const mentionIndex = args.findIndex((arg) => arg === mentioned || arg.startsWith('@'));
    const capabilityArgs = mentionIndex >= 0
      ? args.filter((_, index) => index !== mentionIndex)
      : args;
    return {
      targetWid: mentioned,
      capabilities: parseCapabilityList(capabilityArgs)
    };
  }
  const targetWid = args[0];
  return {
    ...(targetWid ? { targetWid } : {}),
    capabilities: parseCapabilityList(args.slice(1))
  };
}

async function publisherReady(
  ctx: CommandContext,
  commandContext: PluginCommandContext,
  config: PublisherConfig
): Promise<
  | { ok: true; config: PublisherConfig; announcementGroupWid: string }
  | { ok: false; text: string }
> {
  if (!config.enabled) {
    return { ok: false, text: ctx.t('official.community-publisher.notEnabled') };
  }
  if (!config.announcementGroupWid) {
    return { ok: false, text: ctx.t('official.community-publisher.missingAnnouncementGroup') };
  }
  const capabilities = commandContext.botCapabilitiesFor
    ? await commandContext.botCapabilitiesFor(config.announcementGroupWid).catch(() => undefined)
    : undefined;
  if (capabilities && (!capabilities.botIsMember || !capabilities.canSend)) {
    return { ok: false, text: ctx.t('official.community-publisher.botCannotSend') };
  }
  return { ok: true, config, announcementGroupWid: config.announcementGroupWid };
}

function publishResult(
  ctx: CommandContext,
  config: PublisherConfig,
  announcementGroupWid: string,
  content: Parameters<typeof buildPublisherActions>[0]['content']
): { handled: true; text: string; pluginActions: PluginAction[] } {
  return {
    handled: true,
    text: ctx.t('official.community-publisher.publishRequested'),
    pluginActions: buildPublisherActions({
      announcementGroupWid,
      actorWid: ctx.message.senderWid,
      actorLabel: actorLabelFor(ctx),
      sourceChatId: ctx.message.chatId,
      sourceMessageId: ctx.message.id,
      scopeId: requireScopeId(ctx),
      attribution: config.attribution,
      content
    })
  };
}

function eventFitsLimits(event: ScheduledEventInput, config: PublisherConfig): boolean {
  return characterLength(event.title) <= config.limits.maxEventTitleLength &&
    characterLength(event.description ?? '') <= config.limits.maxDescriptionLength &&
    characterLength(event.location ?? '') <= config.limits.maxLocationLength;
}

function actorLabelFor(ctx: CommandContext): string {
  return ctx.message.senderDisplayName?.trim() || ctx.message.senderWid;
}

function formatStatus(config: PublisherConfig): string {
  return [
    `enabled=${config.enabled}`,
    `announcementGroupWid=${config.announcementGroupWid ?? 'unset'}`,
    `allowMentions=${config.allowMentions}`,
    `attribution=${config.attribution}`,
    `defaultTimezone=${config.defaultTimezone}`,
    `limits.maxPollOptions=${config.limits.maxPollOptions}`,
    `limits.maxQuestionLength=${config.limits.maxQuestionLength}`,
    `limits.maxTextLength=${config.limits.maxTextLength}`,
    `limits.maxEventTitleLength=${config.limits.maxEventTitleLength}`
  ].join('\n');
}

function effectiveArgs(ctx: CommandContext): string[] {
  return ctx.remainingArgs ?? ctx.command.args;
}

function capabilityFromPermission(permission: string): string {
  return permission.replace(/^community-publisher\.publish\./, '');
}

function characterLength(value: string): number {
  return Array.from(value).length;
}
