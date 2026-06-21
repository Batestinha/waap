import type { RegisteredCommand } from '../../adminBot/router/commandRouter';
import type { PluginManifest } from '../pluginRuntime/manifest';
import type {
  PluginGroupCapabilities,
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../pluginRuntime/runtime/pluginRuntimeContext';
import type { AssistantConfig } from './config';

export interface AssistantContext {
  scope: {
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE' | 'UNKNOWN';
  };
  caller: {
    actorWid: string;
    permission: PluginPermissionExplanation;
  };
  assistant: {
    config: Pick<
      AssistantConfig,
      'enabled' | 'respondToMentions' | 'advisoryOnly' | 'requireConfirmation' | 'allowCommandExecution'
    >;
    model: AssistantConfig['model'];
  };
  botCapabilities?: PluginGroupCapabilities | undefined;
  plugins: AssistantPluginSummary[];
  commands: AssistantCommandSummary[];
}

export interface AssistantPluginSummary {
  pluginId: string;
  description: string;
  enabled: boolean;
  commands: string[];
  dangerousActions: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  config: {
    flags: Record<string, boolean | number | string>;
    summary: string[];
  };
}

export interface AssistantCommandSummary {
  usage: string;
  pluginId?: string | undefined;
  permission?: string | undefined;
  dangerous: boolean;
  mutation: 'none' | 'cache' | 'durable';
  requiredBotCapabilities: string[];
}

export type AssistantPluginConfigSummary = AssistantPluginSummary['config'];

export type AssistantPluginConfigSummarizer = (input: {
  manifest: PluginManifest;
  pluginId: string;
  config: Record<string, unknown>;
}) => AssistantPluginConfigSummary | Promise<AssistantPluginConfigSummary>;

export async function buildAssistantContext(input: {
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  actorWid: string;
  assistantConfig: AssistantConfig;
  permission: PluginPermissionExplanation;
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilities?: PluginGroupCapabilities | undefined;
  commandInventory?: AssistantCommandSummary[] | undefined;
  summarizePluginConfig?: AssistantPluginConfigSummarizer | undefined;
}): Promise<AssistantContext> {
  const manifests = input.catalog?.listManifests() ?? [];
  return {
    scope: {
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      managementMode: input.managementMode ?? 'UNKNOWN'
    },
    caller: {
      actorWid: input.actorWid,
      permission: input.permission
    },
    assistant: {
      config: {
        enabled: input.assistantConfig.enabled,
        respondToMentions: input.assistantConfig.respondToMentions,
        advisoryOnly: input.assistantConfig.advisoryOnly,
        requireConfirmation: input.assistantConfig.requireConfirmation,
        allowCommandExecution: input.assistantConfig.allowCommandExecution
      },
      model: input.assistantConfig.model
    },
    ...(input.botCapabilities ? { botCapabilities: input.botCapabilities } : {}),
    plugins: await Promise.all(manifests.map((manifest) =>
      summarizePlugin(manifest, input.scopeId, input.catalog, input.summarizePluginConfig)
    )),
    commands: input.commandInventory ?? commandInventoryFromManifests(manifests)
  };
}

export function commandInventoryFromRouter(commands: RegisteredCommand[]): AssistantCommandSummary[] {
  return commands.map((command) => ({
    usage: formatRegisteredCommand(command),
    ...(command.metadata.pluginId ? { pluginId: command.metadata.pluginId } : {}),
    ...(command.metadata.permission ? { permission: command.metadata.permission } : {}),
    dangerous: Boolean(command.metadata.dangerous),
    mutation: command.metadata.mutation,
    requiredBotCapabilities: [...(command.metadata.requiredBotCapabilities ?? [])]
  }));
}

export function commandInventoryFromManifests(manifests: PluginManifest[]): AssistantCommandSummary[] {
  return manifests.flatMap((manifest) =>
    manifest.commands.map((usage) => {
      const permission = manifest.requiredPermissions[0];
      return {
        usage,
        pluginId: manifest.pluginId,
        ...(permission ? { permission } : {}),
        dangerous: false,
        mutation: 'durable' as const,
        requiredBotCapabilities: [...manifest.requiredBotCapabilities]
      };
    })
  );
}

export function knownCommandUsages(context: AssistantContext): Set<string> {
  return new Set(context.commands.map((command) => normalizeCommandUsage(command.usage)));
}

export function normalizeCommandUsage(command: string): string {
  return command.trim().split(/\s+/).slice(0, 2).join(' ').toLowerCase();
}

async function summarizePlugin(
  manifest: PluginManifest,
  scopeId: string,
  catalog?: PluginRuntimeCatalog | undefined,
  summarizeConfig?: AssistantPluginConfigSummarizer | undefined
): Promise<AssistantPluginSummary> {
  const enabled = catalog ? await safeBoolean(() => catalog.enabledFor(manifest.pluginId, scopeId)) : false;
  const config = catalog ? await safeRecord(() => catalog.configFor(manifest.pluginId, scopeId)) : {};
  const summary = summarizeConfig
    ? await summarizeConfig({ manifest, pluginId: manifest.pluginId, config })
    : summarizeUnknownPluginConfig(config);
  return {
    pluginId: manifest.pluginId,
    description: manifest.defaultMessages[manifest.descriptionKey] ?? manifest.descriptionKey,
    enabled,
    commands: [...manifest.commands],
    dangerousActions: [...manifest.dangerousActions],
    requiredPermissions: [...manifest.requiredPermissions],
    requiredBotCapabilities: [...manifest.requiredBotCapabilities],
    config: summary
  };
}

export function summarizeUnknownPluginConfig(
  config: Record<string, unknown>
): AssistantPluginConfigSummary {
  return {
    flags: {},
    summary: Object.keys(redactConfig(config)).sort().map((key) => `${key}=configured`)
  };
}

function formatRegisteredCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

async function safeBoolean(read: () => Promise<boolean>): Promise<boolean> {
  try {
    return await read();
  } catch {
    return false;
  }
}

async function safeRecord(read: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await read();
  } catch {
    return {};
  }
}

function redactConfig(config: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const key of Object.keys(config)) {
    redacted[key] = isSensitiveKey(key) ? '[redacted]' : config[key];
  }
  return redacted;
}

function isSensitiveKey(key: string): boolean {
  return /secret|token|key|password|credential/i.test(key);
}
