import { z } from 'zod';
import { parseCommand } from '../../adminBot/router/commandParser';
import { normalizeCommandUsage } from './context';
import type { AssistantTool, AssistantToolContext } from './tools';
import { emptyJsonSchema, emptyObjectSchema, jsonSchemaForZodObject } from './tools';
import { throwIfAborted } from './cancellation';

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
  handled: z.boolean(),
  responseText: z.string().optional()
}).strict();

export function createCoreAssistantTools(): AssistantTool[] {
  return [
    pluginsDescribeTool(),
    commandsExplainTool(),
    scopeStatusTool(),
    capabilitiesInspectTool(),
    messageInspectTool(),
    commandExecuteTool()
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
        return { content: { lines: ['Bot capabilities are unavailable for this request.'] } };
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
      return {
        content: {
          lines: [
            `context=${message.context}`,
            `type=${message.type}`,
            `hasMedia=${message.hasMedia}`,
            message.mediaMimeType ? `mediaMimeType=${message.mediaMimeType}` : 'mediaMimeType=unavailable',
            `mentionedBot=${message.mentionedBot}`,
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
      description: 'Execute one existing bot command through the normal command parser, guard, response dispatch, plugin action, rate-limit, and audit path. Mutating commands require approval.',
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
        handled: { type: 'boolean' },
        responseText: { type: 'string' }
      }, ['commandBody', 'handled']),
      mutation: 'durable',
      dangerous: true,
      approval: 'on-mutation'
    },
    inputSchema: commandExecuteInputSchema,
    outputSchema: commandExecuteOutputSchema,
    requiresApproval(ctx, input) {
      throwIfAborted(ctx.signal);
      if (commandExecutionRejection(ctx, input.body)) {
        return false;
      }
      const command = commandForBody(ctx, input.body);
      return ctx.source === 'mention' ||
        ctx.assistantConfig.requireConfirmation ||
        !command ||
        command.dangerous ||
        command.mutation !== 'none';
    },
    async run(ctx, input) {
      throwIfAborted(ctx.signal);
      const rejection = commandExecutionRejection(ctx, input.body);
      if (rejection) {
        return {
          content: {
            commandBody: input.body,
            handled: false,
            responseText: `Command execution blocked: ${rejection}`
          }
        };
      }
      if (!ctx.executeCommand) {
        return {
          content: {
            commandBody: input.body,
            handled: false,
            responseText: 'Command execution is unavailable in this runtime.'
          }
        };
      }
      const result = await ctx.executeCommand({
        body: input.body,
        message: executionMessage(ctx, input.body),
        actor: ctx.actor,
        scopeId: ctx.scopeId,
        dispatchResponse: true,
        ...(ctx.signal ? { signal: ctx.signal } : {})
      });
      throwIfAborted(ctx.signal);
      return {
        content: {
          commandBody: result.commandBody,
          handled: result.handled,
          ...(result.responseText ? { responseText: result.responseText } : {})
        }
      };
    }
  };
}

function commandExecutionRejection(ctx: AssistantToolContext, command: string): string | undefined {
  const parsed = parseCommand(command);
  if (!parsed) {
    return 'command does not parse';
  }
  if (parsed.namespace === 'assistant') {
    return parsed.subcommand === 'status' ? undefined : 'assistant self-configuration and recursive assistant commands are not executable';
  }
  if (['pm', 'om', 'so'].includes(parsed.namespace)) {
    return 'permission, owner, and subowner administration commands are not assistant-executable';
  }
  if (parsed.namespace === 'plugin' && (!parsed.subcommand || !['list', 'registry', 'status', 'verify', 'test'].includes(parsed.subcommand))) {
    return 'plugin lifecycle, trust, and configuration mutations are not assistant-executable';
  }

  const usage = normalizeCommandUsage(command);
  if (!new Set(ctx.context.commands.map((candidate) => normalizeCommandUsage(candidate.usage))).has(usage)) {
    return 'command is not available in the filtered assistant command inventory';
  }
  return undefined;
}

function commandForBody(ctx: AssistantToolContext, command: string) {
  const usage = normalizeCommandUsage(command);
  return ctx.context.commands.find((candidate) => normalizeCommandUsage(candidate.usage) === usage);
}

function executionMessage(ctx: AssistantToolContext, command: string) {
  return {
    ...ctx.message,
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
