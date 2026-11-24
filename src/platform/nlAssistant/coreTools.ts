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
import type { AssistantConfig } from './config';
import { createAssistantWebSearchTool, type AssistantWebSearchFn } from './webSearch';

const queryInputSchema = z.object({
  query: z.string().max(1000).optional()
}).strict();

const commandExecuteInputSchema = z.object({
  body: z.string().min(1).max(2000).regex(/^\/[A-Za-z][A-Za-z0-9_-]*(?:\s+.*)?$/)
}).strict();

const linesOutputSchema = z.object({
  lines: z.array(z.string().min(1).max(1000)).max(80)
}).strict();

const commandExecuteOutputSchema = z.object({
  commandBody: z.string(),
  outcome: z.enum(['executed', 'blocked', 'unhandled']),
  handled: z.boolean(),
  responseText: z.string().optional(),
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
    ...(options.webSearch ? [createAssistantWebSearchTool(options.webSearch)] : [])
  ];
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
          return `${featureName(plugin.pluginId, plugin.description)}: ${status}. ${memberFeatureSummary(plugin.description)}`;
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
      description: 'Execute one inventory-visible bot command through the normal command parser, guard, access-plane checks, response dispatch, plugin action, rate-limit, and audit path. Commands outside the filtered inventory or blocked command families are rejected.',
      inputSchema: jsonSchemaForZodObject({
        body: {
          type: 'string',
          minLength: 1,
          maxLength: 2000,
          pattern: '^/[A-Za-z][A-Za-z0-9_-]*(?:\\s+.*)?$'
        }
      }, ['body']),
      outputSchema: jsonSchemaForZodObject({
        commandBody: { type: 'string' },
        outcome: { type: 'string', enum: ['executed', 'blocked', 'unhandled'] },
        handled: { type: 'boolean' },
        responseText: { type: 'string' },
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
      const rejection = commandExecutionRejection(ctx, input.body);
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
      if (!ctx.executeCommand) {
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
      const result = await ctx.executeCommand({
        body: input.body,
        message: executionMessage(ctx, input.body),
        actor: ctx.actor,
        scopeId: ctx.scopeId,
        dispatchResponse: !ctx.workflowOperationId,
        ...(ctx.signal ? { signal: ctx.signal } : {})
      });
      throwIfAborted(ctx.signal);
      return {
        content: {
          commandBody: result.commandBody,
          outcome: result.handled ? 'executed' as const : 'unhandled' as const,
          handled: result.handled,
          ...(result.responseText ? {
            responseText: result.responseText,
            [ASSISTANT_RESPONSE_DISPATCHED_FIELD]: !ctx.workflowOperationId
          } : {})
        }
      };
    }
  };
}

function featureName(pluginId: string, description: string): string {
  switch (pluginId) {
    case 'official.nl-assistant':
      return 'AI Assistant';
    case 'official.onboarding':
      return 'Onboarding & Updates';
    case 'official.community-permanent-member-tag':
      return 'Sticky Member Tags';
    case 'official.community-admin':
      return 'Group Administration Assistant';
    case 'official.address-book-sync':
      return 'Address book sync';
    case 'official.piwigo-gallery':
      return 'Gallery uploads';
    case 'official.community-events':
      return 'Community events';
    case 'official.send-group-history':
      return 'Archive Courier';
    default:
      return memberFeatureSummary(description).replace(/\.$/, '') || 'Feature';
  }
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
  if (parsed.namespace === 'assistant' && parsed.subcommand !== 'status') {
    return { reason: 'assistant self-configuration and recursive assistant commands are not executable' };
  }
  if (['pm', 'om', 'so'].includes(parsed.namespace)) {
    return { reason: 'permission, owner, and subowner administration commands are not assistant-executable' };
  }
  if (parsed.namespace === 'plugin' && (!parsed.subcommand || !['list', 'registry', 'status', 'verify', 'test'].includes(parsed.subcommand))) {
    return { reason: 'plugin lifecycle, trust, and configuration mutations are not assistant-executable' };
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

function executionMessage(ctx: AssistantToolContext, command: string) {
  return {
    ...ctx.message,
    ...(ctx.workflowOperationId ? { id: ctx.workflowOperationId } : {}),
    id: `${ctx.message.id}:assistant-tool-command:${Date.now()}`,
    body: command,
    type: 'chat',
    hasMedia: false,
    links: [],
    mentionedWids: parseCommand(command)?.mentions ?? []
  };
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
