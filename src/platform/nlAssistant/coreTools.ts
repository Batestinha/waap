import { z } from 'zod';
import { parseCommand } from '../../adminBot/router/commandParser';
import { resolveCommandRoute, sameCommandRoute, type CommandRouteIdentity } from '../../adminBot/router/commandRoute';
import { memberInvocationPolicyLines } from './invocationPolicy';
import type { AssistantTool, AssistantToolContext } from './tools';
import {
  ASSISTANT_RESPONSE_DISPATCHED_FIELD,
  emptyJsonSchema,
  emptyObjectSchema,
  jsonSchemaForZodObject
} from './tools';
import { throwIfAborted } from './cancellation';
import type { AssistantReplyMediaSource } from './replyMedia';
import type { AssistantConfig } from './config';
import { createAssistantWebSearchTool, type AssistantWebSearchFn } from './webSearch';
import {
  ASSISTANT_ACTIVITY_RECENT_TOOL,
  ASSISTANT_ACTIVITY_TEXT_MAX_CHARACTERS,
  truncateActivityText,
  type AssistantOwnMessage,
  type AssistantSelfActivityReader,
  type AssistantUndeliveredMessage
} from './selfActivity';
import type { BotSendOrigin } from '../delivery/sendOrigin';
import type { AssistantSendCause } from './context';

const ACTIVITY_DEFAULT_HOURS = 72;
const ACTIVITY_DEFAULT_LIMIT = 12;
const ACTIVITY_UNDELIVERED_LIMIT = 10;
import type { PluginCommandExecutionInput } from '../pluginRuntime/runtime/pluginCommandExecution';

const queryInputSchema = z.object({
  query: z.string().max(1000).optional()
}).strict();

export const commandExecuteInputSchema = z.object({
  body: z.string().min(1).max(2000).regex(/^\/[A-Za-z][A-Za-z0-9_-]*(?:\s+.*)?$/),
  targetId: z.string().min(1).max(160).optional()
}).strict();

const linesOutputSchema = z.object({
  lines: z.array(z.string().min(1).max(1000)).max(80)
}).strict();

const commandExecuteOutputSchema = z.object({
  commandBody: z.string(),
  outcome: z.enum(['executed', 'blocked', 'denied', 'needs_input', 'failed', 'unhandled']),
  handled: z.boolean(),
  responseText: z.string().optional(),
  selection: z.object({ question: z.string().optional(), choices: z.array(z.object({
    id: z.string(), label: z.string(), scopeId: z.string()
  })) }).optional(),
  [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: z.boolean().optional()
}).strict();

export interface AssistantWebSearchToolOptions {
  maxResults: number;
  maxSearchesPerRun: number;
  search?: AssistantWebSearchFn | undefined;
}

export interface CreateCoreAssistantToolsOptions {
  helpTools?: AssistantTool[] | undefined;
  webSearch?: AssistantWebSearchToolOptions | undefined;
  /** Enables assistant.activity.recent: what this bot account sent in the current chat. */
  selfActivity?: AssistantSelfActivityReader | undefined;
  /** Enables assistant.stickers.favorites: the bot account's favourite stickers, for a sticker reply. */
  replyMedia?: AssistantReplyMediaSource | undefined;
}

export function coreAssistantWebSearchOptions(config: Pick<AssistantConfig, 'web'>): Pick<CreateCoreAssistantToolsOptions, 'webSearch'> {
  return config.web.enabled
    ? { webSearch: { maxResults: config.web.maxResults, maxSearchesPerRun: config.web.maxSearchesPerRun } }
    : {};
}

export function createCoreAssistantTools(options: CreateCoreAssistantToolsOptions = {}): AssistantTool[] {
  const helpTools = options.helpTools ?? [];
  return [
    ...(helpTools.length === 0 ? [pluginsDescribeTool(), commandsExplainTool()] : []),
    scopeStatusTool(),
    capabilitiesInspectTool(),
    messageInspectTool(),
    commandExecuteTool(),
    ...helpTools,
    ...(options.webSearch ? [createAssistantWebSearchTool(options.webSearch)] : []),
    ...(options.selfActivity ? [activityRecentTool(options.selfActivity)] : []),
    ...(options.replyMedia?.favoriteStickers ? [favoriteStickersTool(options.replyMedia)] : [])
  ];
}

export const ASSISTANT_STICKER_FAVORITES_TOOL = 'assistant.stickers.favorites';

function favoriteStickersTool(source: AssistantReplyMediaSource): AssistantTool<Record<string, never>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: ASSISTANT_STICKER_FAVORITES_TOOL,
      description: 'List the stickers in this bot account\'s WhatsApp favourites: one line per sticker with its favoriteId and the emojis it is tagged with. Read it before sending a sticker or a sticker pack.',
      inputSchema: emptyJsonSchema,
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: emptyObjectSchema,
    outputSchema: linesOutputSchema,
    async run(ctx) {
      throwIfAborted(ctx.signal);
      const stickers = await source.favoriteStickers!();
      throwIfAborted(ctx.signal);
      if (!stickers.length) return { content: { lines: ['There are no favourite stickers.'] } };
      return { content: { lines: stickers.map((sticker) =>
        `${sticker.id} ${sticker.emojis.join(' ') || '(no emoji tag)'}${sticker.animated ? ' animated' : ''}`) } };
    }
  };
}

function pluginsDescribeTool(): AssistantTool<z.infer<typeof queryInputSchema>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: 'assistant.plugins.describe',
      description: 'Describe installed and enabled plugins, their assistant workflows, permissions, capabilities, and safe config summaries.',
      inputSchema: queryJsonSchema(),
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: queryInputSchema,
    outputSchema: linesOutputSchema,
    run(ctx) {
      throwIfAborted(ctx.signal);
      if (ctx.context.plane === 'managed_group') {
        const lines = ctx.context.plugins.map((plugin) => {
          const active = plugin.enabled && plugin.config.flags.enabled !== false;
          const status = active ? 'available here' : 'not enabled here';
          return `${featureName(plugin)}: ${status}. ${memberFeatureSummary(plugin.description)}`;
        });
        return {
          content: {
            lines: [
              ...memberInvocationPolicyLines(ctx.context),
              ...(lines.length > 0 ? lines : ['No assistant-visible features are available here.'])
            ]
          }
        };
      }
      const lines = ctx.context.plugins.flatMap((plugin) => [
        `${plugin.pluginId}: ${plugin.enabled ? 'enabled' : 'disabled'} - ${plugin.description}`,
        ...(plugin.assistant?.summary ? [`  ${plugin.assistant.summary}`] : []),
        ...(plugin.assistant?.workflows ?? []).map((workflow) =>
          `  workflow ${workflow.intent}: ${workflow.description} (${workflow.commands.join(', ')})`
        ),
        plugin.config.summary.length > 0 ? `  config: ${plugin.config.summary.join('; ')}` : '  config: no assistant-readable settings'
      ]);
      return { content: { lines: lines.length > 0 ? lines : ['No plugins are visible in this assistant context.'] } };
    }
  };
}

function commandsExplainTool(): AssistantTool<z.infer<typeof queryInputSchema>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: 'assistant.commands.explain',
      description: 'Explain commands currently available to the caller after plane, plugin-enabled, permission, and capability filtering.',
      inputSchema: queryJsonSchema(),
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: queryInputSchema,
    outputSchema: linesOutputSchema,
    run(ctx) {
      throwIfAborted(ctx.signal);
      if (ctx.context.plane === 'managed_group') {
        const lines = ctx.context.commands.map((command) => {
          const risk = command.dangerous || command.mutation !== 'none'
            ? 'may require admin confirmation'
            : 'read-only';
          return `${command.usage}: ${risk}.`;
        });
        return { content: { lines: lines.length > 0 ? lines : ['No assistant commands are available here for this request.'] } };
      }
      const lines = ctx.context.commands.map((command) => [
        command.usage,
        command.pluginId ? `plugin=${command.pluginId}` : undefined,
        command.permission ? `permission=${command.permission}` : undefined,
        `mutation=${command.mutation}`,
        command.dangerous ? 'dangerous=true' : undefined,
        command.assistant?.summary,
        command.assistant?.intentTags?.length ? `tags=${command.assistant.intentTags.join(',')}` : undefined,
        command.help?.usage ? `usage=${command.help.usage}` : undefined,
        command.help?.descriptionKey ? `descriptionKey=${command.help.descriptionKey}` : undefined
      ].filter(Boolean).join(' | '));
      return { content: { lines: lines.length > 0 ? lines : ['No commands are available to this caller in the current context.'] } };
    }
  };
}

function scopeStatusTool(): AssistantTool<Record<string, never>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: 'assistant.scope.status',
      description: 'Inspect the current assistant plane, scope, group, management mode, caller permission, and assistant configuration.',
      inputSchema: emptyJsonSchema,
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: emptyObjectSchema,
    outputSchema: linesOutputSchema,
    run(ctx) {
      throwIfAborted(ctx.signal);
      if (ctx.context.plane === 'managed_group') {
        const management = memberManagementMode(ctx.context.scope.managementMode);
        return {
          content: {
            lines: [
              ctx.context.scope.groupWid ? 'This WhatsApp group is connected to the assistant.' : 'This chat is connected to the assistant.',
              management,
              ctx.context.caller.permission.allowed
                ? 'You can ask for assistant guidance here.'
                : 'You may not have access to every assistant action here.',
              ...memberInvocationPolicyLines(ctx.context),
              ctx.context.assistant.config.allowCommandExecution
                ? 'Some admin actions may require confirmation before anything changes.'
                : 'I can answer questions, but command execution is not available here.'
            ]
          }
        };
      }
      return {
        content: {
          lines: [
            `plane=${ctx.context.plane}`,
            `scope=${ctx.context.scope.scopeId}`,
            ctx.context.scope.groupWid ? `group=${ctx.context.scope.groupWid}` : 'group=unavailable',
            `managementMode=${ctx.context.scope.managementMode}`,
            `caller=${ctx.context.caller.actorWid}`,
            `callerPermission=${ctx.context.caller.permission.allowed ? 'allowed' : 'denied'} ${ctx.context.caller.permission.reasons.join('; ')}`,
            `assistant.enabled=${ctx.context.assistant.config.enabled}`,
            `assistant.allowCommandExecution=${ctx.context.assistant.config.allowCommandExecution}`
          ]
        }
      };
    }
  };
}

function capabilitiesInspectTool(): AssistantTool<Record<string, never>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: 'assistant.capabilities.inspect',
      description: 'Inspect current WhatsApp group capabilities known to the platform.',
      inputSchema: emptyJsonSchema,
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: emptyObjectSchema,
    outputSchema: linesOutputSchema,
    run(ctx) {
      throwIfAborted(ctx.signal);
      const capabilities = ctx.context.botCapabilities;
      if (!capabilities) {
        return { content: { lines: [ctx.context.plane === 'managed_group' ? 'I cannot tell which group permissions I have right now.' : 'Bot capabilities are unavailable for this request.'] } };
      }
      if (ctx.context.plane === 'managed_group') {
        return {
          content: {
            lines: [
              capabilities.botIsAdmin ? 'I am an admin in this group.' : 'I am not an admin in this group.',
              capabilities.canSend ? 'I can send messages here.' : 'I cannot send messages here right now.',
              capabilities.canDeleteMessages ? 'I can delete messages when a configured rule allows it.' : 'I cannot delete messages here right now.',
              capabilities.canRemoveMembers ? 'I can remove members only through approved admin flows.' : 'I cannot remove members here right now.',
              capabilities.canManageInvite ? 'I can manage invite links when a configured rule allows it.' : 'I cannot manage invite links here right now.'
            ]
          }
        };
      }
      return {
        content: {
          lines: Object.entries(capabilities).map(([key, value]) => `${key}=${value}`)
        }
      };
    }
  };
}

function messageInspectTool(): AssistantTool<Record<string, never>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: 'assistant.message.inspect',
      description: 'Inspect safe metadata about the current WhatsApp message, including media presence and MIME type, without exposing raw media.',
      inputSchema: emptyJsonSchema,
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: emptyObjectSchema,
    outputSchema: linesOutputSchema,
    run(ctx) {
      throwIfAborted(ctx.signal);
      const message = ctx.context.message;
      if (!message) {
        return { content: { lines: ['Current message metadata is unavailable.'] } };
      }
      if (ctx.context.plane === 'managed_group') {
        return {
          content: {
            lines: [
              message.context === 'group' ? 'This is a group message.' : 'This is a private message.',
              message.hasMedia ? `It includes media${message.mediaMimeType ? ` (${message.mediaMimeType})` : ''}.` : 'It does not include media.',
              message.mentionsBot ? 'It mentions me.' : 'It does not mention me directly.',
              message.isQuoteReplyToBot ? 'It replies to one of my messages.' : 'It is not a reply to one of my messages.',
              `Links found: ${message.linkHostnames.join(', ') || 'none'}.`
            ]
          }
        };
      }
      return {
        content: {
          lines: [
            `context=${message.context}`,
            `type=${message.type}`,
            `hasMedia=${message.hasMedia}`,
            message.mediaMimeType ? `mediaMimeType=${message.mediaMimeType}` : 'mediaMimeType=unavailable',
            `mentionsBot=${message.mentionsBot}`,
            `isQuoteReplyToBot=${message.isQuoteReplyToBot}`,
            `linkHostnames=${message.linkHostnames.join(',') || 'none'}`
          ]
        }
      };
    }
  };
}

function commandExecuteTool(): AssistantTool<z.infer<typeof commandExecuteInputSchema>, z.infer<typeof commandExecuteOutputSchema>> {
  return {
    descriptor: {
      name: 'command.execute',
      description: 'Run one registered bot command through the regular command router with the requester’s identity and permissions. Use the ordinary command syntax and confirm changes through the task proposal.',
      inputSchema: jsonSchemaForZodObject({
        body: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          pattern: '^/[A-Za-z][A-Za-z0-9_-]*(?:\\s+.*)?$'
        },
        targetId: { type: 'string', description: 'A target ID offered by command preparation after the requester selects it.' }
      }, ['body']),
      outputSchema: jsonSchemaForZodObject({
        commandBody: { type: 'string' },
        outcome: { type: 'string', enum: ['executed', 'blocked', 'denied', 'needs_input', 'failed', 'unhandled'] },
        handled: { type: 'boolean' },
        responseText: { type: 'string' },
        selection: { type: 'object' },
        [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: { type: 'boolean' }
      }, ['commandBody', 'outcome', 'handled']),
      mutation: 'durable',
      dangerous: true,
      approval: 'never'
    },
    inputSchema: commandExecuteInputSchema,
    outputSchema: commandExecuteOutputSchema,
    requiresApproval(ctx) {
      throwIfAborted(ctx.signal);
      return false;
    },
    async run(ctx, input) {
      throwIfAborted(ctx.signal);
      const rejection = ctx.preflightCommand ? undefined : commandExecutionRejection(ctx, input.body);
      if (rejection) {
        return {
          content: {
            commandBody: input.body,
            outcome: 'blocked' as const,
            handled: false,
            responseText: `Command execution blocked: ${rejection.reason}`
          },
          pluginActions: [commandBlockedAuditAction(ctx, rejection)]
        };
      }
      if (!ctx.assistantConfig.allowCommandExecution || !ctx.context.caller.permission.allowed || !ctx.executeCommand) {
        const unavailable = { reason: 'command execution is unavailable in this runtime' };
        return {
          content: {
            commandBody: input.body,
            outcome: 'blocked' as const,
            handled: false,
            responseText: 'Command execution is unavailable in this runtime.'
          },
          pluginActions: [commandBlockedAuditAction(ctx, unavailable)]
        };
      }
      const result = await ctx.executeCommand(commandInputForAssistant(ctx, input.body, input.targetId));
      throwIfAborted(ctx.signal);
      return {
        content: {
          commandBody: result.commandBody,
          outcome: result.outcome ?? (result.handled ? 'executed' as const : 'unhandled' as const),
          handled: result.handled,
          ...(result.selection ? { selection: result.selection } : {}),
          ...(result.responseText ? {
            responseText: result.responseText,
            [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: true
          } : {})
        }
      };
    }
  };
}

/** The name the plugin declares for people; the assistant has no list of its own. */
function featureName(plugin: { pluginId: string; name?: string | undefined; description: string }): string {
  if (plugin.pluginId === 'official.nl-assistant') return 'AI Assistant';
  return plugin.name?.trim() || memberFeatureSummary(plugin.description).replace(/\.$/, '') || 'Feature';
}

function memberFeatureSummary(description: string): string {
  return description
    .replace(/\bplugin\b/gi, 'feature')
    .replace(/\bscope(?:d)?\b/gi, 'group')
    .replace(/\bruntime\b/gi, 'bot')
    .replace(/\s+/g, ' ')
    .trim();
}

function memberManagementMode(mode: AssistantToolContext['context']['scope']['managementMode']): string {
  switch (mode) {
    case 'MANAGE':
      return 'The bot can perform approved management actions in this group.';
    case 'ASSIST':
      return 'The bot can help admins, but some direct management actions are limited.';
    case 'OBSERVE':
      return 'The bot is watching and advising only; it will not make direct group changes.';
    case 'UNKNOWN':
      return 'I cannot tell how much direct group management is enabled right now.';
  }
}

interface CommandExecutionRejection {
  reason: string;
  route?: CommandRouteIdentity | undefined;
}

export function commandExecutionRejection(ctx: AssistantToolContext, command: string): CommandExecutionRejection | undefined {
  const parsed = parseCommand(command);
  if (!parsed) {
    return { reason: 'command does not parse' };
  }
  const registered = ctx.commandInventory ? resolveCommandRoute(ctx.commandInventory(), parsed) : undefined;
  if (!registered) {
    return { reason: 'command is not registered in the runtime command inventory' };
  }
  if (!ctx.context.commands.some((candidate) => sameCommandRoute(candidate.route, registered))) {
    return {
      reason: 'command is not available in the filtered assistant command inventory',
      route: registered
    };
  }
  return undefined;
}

function commandBlockedAuditAction(
  ctx: AssistantToolContext,
  rejection: CommandExecutionRejection
) {
  return {
    type: 'audit.record' as const,
    action: 'assistant.command.blocked',
    targetJson: {
      scopeId: ctx.scopeId,
      ...(rejection.route ? {
        namespace: rejection.route.namespace,
        subcommand: rejection.route.subcommand
      } : {})
    },
    metadataJson: {
      reason: rejection.reason
    }
  };
}

export function commandInputForAssistant(ctx: AssistantToolContext, body: string, privateTargetId?: string): PluginCommandExecutionInput {
  return {
    body,
    message: ctx.message,
    actor: ctx.actor,
    scopeId: ctx.scopeId,
    privateTargetId,
    dispatchResponse: true,
    signal: ctx.signal,
    operationId: ctx.workflowOperationId,
    approvedBinding: ctx.approvedCommandBinding
  };
}

const activityInputSchema = z.object({
  hours: z.number().int().min(1).max(168).optional(),
  limit: z.number().int().min(1).max(20).optional()
}).strict();

function activityRecentTool(
  reader: AssistantSelfActivityReader
): AssistantTool<z.infer<typeof activityInputSchema>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: ASSISTANT_ACTIVITY_RECENT_TOOL,
      description: 'List what this bot account sent in the current chat recently, including automatic posts from its features, and messages for this chat that are still waiting or failed to send. Read-only. Covers only the current chat.',
      inputSchema: jsonSchemaForZodObject({
        hours: { type: 'integer', minimum: 1, maximum: 168 },
        limit: { type: 'integer', minimum: 1, maximum: 20 }
      }),
      outputSchema: linesJsonSchema(),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: activityInputSchema,
    outputSchema: linesOutputSchema,
    async run(ctx, input) {
      throwIfAborted(ctx.signal);
      const hours = input.hours ?? ACTIVITY_DEFAULT_HOURS;
      const now = new Date();
      const since = new Date(now.getTime() - hours * 3_600_000);
      const chatId = ctx.message.chatId;
      const includeMemberText = ctx.chatSurface === 'private' || Boolean(ctx.assistantConfig?.ambientContext?.enabled);
      const [sent, undelivered] = await Promise.all([
        reader.ownMessages({ chatId, limit: input.limit ?? ACTIVITY_DEFAULT_LIMIT, since, causes: { includeMemberText } }),
        reader.undeliveredMessages({ chatId, since, limit: ACTIVITY_UNDELIVERED_LIMIT })
      ]);
      throwIfAborted(ctx.signal);
      const admin = ctx.context.plane === 'platform_admin';
      const label = (origin: BotSendOrigin | undefined) => activityOriginLabel(origin, ctx.context.plugins, admin);
      const lines: string[] = [];
      if (sent.length === 0 && undelivered.length === 0) {
        lines.push(`I found no messages of mine in this chat in the last ${hours} hours.`);
      }
      if (sent.length > 0) {
        lines.push(`Messages I sent in this chat in the last ${hours} hours, oldest first:`);
        lines.push(...sent.map((message) => [
          activityTime(message.timestamp, now),
          label(message.origin),
          describeOwnMessage(message),
          ...(message.cause ? [describeSendCause(message.cause)] : [])
        ].join(' · ')));
      }
      if (undelivered.length > 0) {
        lines.push('Messages for this chat that were not delivered, newest first:');
        lines.push(...undelivered.map((message) => [
          activityTime(message.queuedAt, now),
          label(message.origin),
          undeliveredStatus(message),
          `${message.kind}: ${message.text || '(no text)'}`,
          ...(admin && message.lastError ? [`error: ${message.lastError}`] : [])
        ].join(' · ')));
      }
      lines.push('This covers only messages kept in this chat\u2019s history.');
      return { content: { lines: lines.map((line) => truncateActivityText(line, 1000)) } };
    }
  };
}

function activityOriginLabel(
  origin: BotSendOrigin | undefined,
  plugins: AssistantToolContext['context']['plugins'],
  admin: boolean
): string {
  if (!origin) {
    return 'me';
  }
  if (origin.kind === 'assistant') {
    return 'me (assistant reply)';
  }
  if (origin.kind === 'operator') {
    return admin ? 'an operator, through me' : 'me';
  }
  const name = plugins.find((plugin) => plugin.pluginId === origin.pluginId)?.name;
  const feature = name ? `my ${name} feature` : 'one of my features';
  return admin && origin.pluginId ? `${feature} (${origin.pluginId})` : feature;
}

function describeOwnMessage(message: AssistantOwnMessage): string {
  const kind = message.type === 'chat' ? '' : `[${message.type.replace(/_/g, ' ')}] `;
  const text = truncateActivityText(message.text, ASSISTANT_ACTIVITY_TEXT_MAX_CHARACTERS);
  return text ? `${kind}${text}` : `${kind || '[message] '}(no text)`;
}

function describeSendCause(cause: AssistantSendCause): string {
  if (cause.kind === 'scheduled') {
    return 'sent automatically on a schedule';
  }
  if (!cause.inThisChat) {
    return 'in answer to a message that is not in this chat\u2019s history';
  }
  const who = cause.fromMe ? 'my own message' : cause.authorDisplayName ? `${cause.authorDisplayName}\u2019s message` : 'a member\u2019s message';
  const what = cause.text ? `: \u201c${cause.text}\u201d` : cause.command ? '' : ` (${cause.type})`;
  return `in answer to ${cause.command ? 'a command, ' : ''}${who}${what}`;
}

function undeliveredStatus(message: AssistantUndeliveredMessage): string {
  switch (message.status) {
    case 'failed':
      return 'sending failed';
    case 'retrying':
      return `still trying to send (${message.attempts} attempts)`;
    case 'waiting':
      return 'waiting to be sent';
  }
}

function activityTime(timestamp: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - timestamp.getTime()) / 60_000));
  const ago = minutes < 60 ? `${minutes} min ago`
    : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago`
      : `${Math.round(minutes / 1440)} days ago`;
  return `${timestamp.toISOString().slice(0, 16).replace('T', ' ')} UTC (${ago})`;
}

function queryJsonSchema(): Record<string, unknown> {
  return jsonSchemaForZodObject({
    query: { type: 'string', maxLength: 1000 }
  });
}

function linesJsonSchema(): Record<string, unknown> {
  return jsonSchemaForZodObject({
    lines: {
      type: 'array',
      maxItems: 80,
      items: { type: 'string', minLength: 1, maxLength: 1000 }
    }
  }, ['lines']);
}
