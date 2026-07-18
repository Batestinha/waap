import type { z } from 'zod';
import type { MessageCatalog } from '../i18n';
import { isSemver, isSemverRange } from './semver';
import { reservedCoreCommandNamespace } from '../commands/reservedCommands';
import {
  PLUGIN_SERVICE_ACCESS,
  PLUGIN_SERVICE_ID_PATTERN,
  PLUGIN_SERVICE_METHOD_PATTERN,
  pluginServiceMethodKey,
  type PluginServiceDeclaration
} from './pluginServices';

export type PluginKind = 'managed_group';

export const PLUGIN_EVENT_SUBSCRIPTIONS = [
  'message',
  'participant.change',
  'group.scope.covered',
  'poll.vote',
  'plugin.job',
  'group.dismantled'
] as const;

export type PluginEventSubscription = (typeof PLUGIN_EVENT_SUBSCRIPTIONS)[number];

export interface PluginDependency {
  pluginId: string;
  versionRange: string;
  optional?: boolean | undefined;
}

export interface PluginPackageMetadata {
  name: string;
  description: string;
  entrypoint: string;
  checksumSha256?: string | undefined;
  sourceUri?: string | undefined;
}

export interface PluginAssistantWorkflow {
  intent: string;
  description: string;
  commands: string[];
}

export interface PluginAssistantMetadata {
  summary: string;
  useCases?: string[] | undefined;
  prerequisites?: string[] | undefined;
  limitations?: string[] | undefined;
  workflows?: PluginAssistantWorkflow[] | undefined;
}

export const PLUGIN_CANCELLATION_MODES = ['core-flow', 'core-owned', 'plugin-handler', 'not-cancellable'] as const;
export const PLUGIN_CANCELLATION_SCOPES = ['actor-chat', 'actor-scope', 'chat', 'scope'] as const;

export type PluginCancellationMode = (typeof PLUGIN_CANCELLATION_MODES)[number];
export type PluginCancellationScope = (typeof PLUGIN_CANCELLATION_SCOPES)[number];

export interface PluginCancellationWorkflow {
  id: string;
  description: string;
  mode: PluginCancellationMode;
  scope: PluginCancellationScope;
  commands?: string[] | undefined;
  cancellableStates?: string[] | undefined;
  terminalStates?: string[] | undefined;
  effects?: string[] | undefined;
  auditAction?: string | undefined;
  notCancellableReason?: string | undefined;
}

export interface PluginCancellationManifest {
  workflows: PluginCancellationWorkflow[];
}

export interface PluginDatabaseManifest {
  name: string;
  engine: 'sqlite';
  scope: 'botProfile';
  migrations: string;
}

export interface PluginManifest {
  pluginId: string;
  kind: PluginKind;
  version: string;
  coreApiRange: string;
  messageNamespace: string;
  descriptionKey: string;
  defaultMessages: MessageCatalog;
  commands: string[];
  eventSubscriptions?: PluginEventSubscription[] | undefined;
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  configSchema: z.ZodTypeAny;
  dangerousActions: string[];
  backgroundJobs: string[];
  cancellation: PluginCancellationManifest;
  services?: PluginServiceDeclaration[] | undefined;
  dependencies?: PluginDependency[] | undefined;
  databases?: PluginDatabaseManifest[] | undefined;
  package?: PluginPackageMetadata | undefined;
  dataVersion?: string | undefined;
  assistant?: PluginAssistantMetadata | undefined;
}

export function validatePluginManifest(manifest: PluginManifest): PluginManifest {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(manifest.pluginId)) {
    throw new Error(`Invalid pluginId: ${manifest.pluginId}`);
  }
  if (!isSemver(manifest.version)) {
    throw new Error(`Invalid plugin version for ${manifest.pluginId}: ${manifest.version}`);
  }
  if (!isSemverRange(manifest.coreApiRange)) {
    throw new Error(`Invalid coreApiRange for ${manifest.pluginId}: ${manifest.coreApiRange}`);
  }
  if (manifest.kind !== 'managed_group') {
    throw new Error(`Invalid plugin kind: ${manifest.kind}`);
  }
  const eventSubscriptions = manifest.eventSubscriptions ?? [];
  for (const subscription of eventSubscriptions) {
    if (!isPluginEventSubscription(subscription)) {
      throw new Error(`Invalid event subscription for ${manifest.pluginId}: ${String(subscription)}`);
    }
  }
  if (manifest.commands.length === 0 && eventSubscriptions.length === 0 && (manifest.services ?? []).length === 0) {
    throw new Error(`Plugin ${manifest.pluginId} must declare at least one command, event subscription, or service.`);
  }
  for (const command of manifest.commands) {
    const reserved = reservedCoreCommandNamespace(command);
    if (reserved) {
      throw new Error(`Plugin ${manifest.pluginId} cannot declare reserved core command /${reserved}.`);
    }
  }
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/.test(manifest.messageNamespace)) {
    throw new Error(`Invalid plugin message namespace: ${manifest.messageNamespace}`);
  }
  if (!manifest.defaultMessages[manifest.descriptionKey]) {
    throw new Error(`Plugin ${manifest.pluginId} must provide default message ${manifest.descriptionKey}.`);
  }
  for (const dependency of manifest.dependencies ?? []) {
    if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(dependency.pluginId)) {
      throw new Error(`Invalid dependency pluginId for ${manifest.pluginId}: ${dependency.pluginId}`);
    }
    if (!isSemverRange(dependency.versionRange)) {
      throw new Error(`Invalid dependency range for ${manifest.pluginId}: ${dependency.pluginId}@${dependency.versionRange}`);
    }
  }
  validateServiceDeclarations(manifest);
  const databaseNames = new Set<string>();
  for (const database of manifest.databases ?? []) {
    if (!/^[a-z][a-z0-9_-]*$/.test(database.name)) {
      throw new Error(`Invalid database name for ${manifest.pluginId}: ${database.name}`);
    }
    if (databaseNames.has(database.name)) {
      throw new Error(`Duplicate database name for ${manifest.pluginId}: ${database.name}`);
    }
    databaseNames.add(database.name);
    if (database.engine !== 'sqlite') {
      throw new Error(`Invalid database engine for ${manifest.pluginId}: ${database.engine}`);
    }
    if (database.scope !== 'botProfile') {
      throw new Error(`Invalid database scope for ${manifest.pluginId}: ${database.scope}`);
    }
    if (!database.migrations.trim() || database.migrations.startsWith('/') || database.migrations.includes('..')) {
      throw new Error(`Invalid database migrations path for ${manifest.pluginId}: ${database.migrations}`);
    }
  }
  validateCancellationManifest(manifest);
  if (manifest.assistant) {
    if (!manifest.assistant.summary.trim()) {
      throw new Error(`Plugin ${manifest.pluginId} assistant summary must not be empty.`);
    }
    for (const workflow of manifest.assistant.workflows ?? []) {
      if (!workflow.intent.trim()) {
        throw new Error(`Plugin ${manifest.pluginId} assistant workflow intent must not be empty.`);
      }
      if (!workflow.description.trim()) {
        throw new Error(`Plugin ${manifest.pluginId} assistant workflow description must not be empty.`);
      }
      if (workflow.commands.length === 0) {
        throw new Error(`Plugin ${manifest.pluginId} assistant workflow ${workflow.intent} must declare at least one command.`);
      }
      for (const command of workflow.commands) {
        if (!manifest.commands.includes(command)) {
          throw new Error(`Plugin ${manifest.pluginId} assistant workflow ${workflow.intent} references undeclared command ${command}.`);
        }
      }
    }
  }
  return manifest;
}

export function isPluginEventSubscription(value: unknown): value is PluginEventSubscription {
  return typeof value === 'string' && (PLUGIN_EVENT_SUBSCRIPTIONS as readonly string[]).includes(value);
}

function validateCancellationManifest(manifest: PluginManifest): void {
  if (!manifest.cancellation || !Array.isArray(manifest.cancellation.workflows)) {
    throw new Error(`Plugin ${manifest.pluginId} must declare cancellation workflows.`);
  }
  const workflowIds = new Set<string>();
  for (const workflow of manifest.cancellation.workflows) {
    if (!/^[a-z][a-z0-9_-]*$/.test(workflow.id)) {
      throw new Error(`Invalid cancellation workflow id for ${manifest.pluginId}: ${workflow.id}`);
    }
    if (workflowIds.has(workflow.id)) {
      throw new Error(`Duplicate cancellation workflow id for ${manifest.pluginId}: ${workflow.id}`);
    }
    workflowIds.add(workflow.id);
    if (!workflow.description.trim()) {
      throw new Error(`Plugin ${manifest.pluginId} cancellation workflow ${workflow.id} must include a description.`);
    }
    if (!(PLUGIN_CANCELLATION_MODES as readonly string[]).includes(workflow.mode)) {
      throw new Error(`Invalid cancellation mode for ${manifest.pluginId}: ${workflow.mode}`);
    }
    if (!(PLUGIN_CANCELLATION_SCOPES as readonly string[]).includes(workflow.scope)) {
      throw new Error(`Invalid cancellation scope for ${manifest.pluginId}: ${workflow.scope}`);
    }
    if (workflow.mode === 'not-cancellable' && !workflow.notCancellableReason?.trim()) {
      throw new Error(`Plugin ${manifest.pluginId} cancellation workflow ${workflow.id} must explain why it is not cancellable.`);
    }
    for (const command of workflow.commands ?? []) {
      if (!manifest.commands.includes(command)) {
        throw new Error(`Plugin ${manifest.pluginId} cancellation workflow ${workflow.id} references undeclared command ${command}.`);
      }
    }
  }
}

function validateServiceDeclarations(manifest: PluginManifest): void {
  const serviceIds = new Set<string>();
  const methodKeys = new Set<string>();
  for (const service of manifest.services ?? []) {
    if (!PLUGIN_SERVICE_ID_PATTERN.test(service.serviceId)) {
      throw new Error(`Invalid serviceId for ${manifest.pluginId}: ${service.serviceId}`);
    }
    if (serviceIds.has(service.serviceId)) {
      throw new Error(`Duplicate serviceId for ${manifest.pluginId}: ${service.serviceId}`);
    }
    serviceIds.add(service.serviceId);
    if (service.methods.length === 0) {
      throw new Error(`Plugin service ${service.serviceId} must declare at least one method.`);
    }
    for (const method of service.methods) {
      if (!PLUGIN_SERVICE_METHOD_PATTERN.test(method.name)) {
        throw new Error(`Invalid service method for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
      }
      if (!(PLUGIN_SERVICE_ACCESS as readonly string[]).includes(method.access)) {
        throw new Error(`Invalid service method access for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
      }
      const methodKey = pluginServiceMethodKey(service.serviceId, method.name);
      if (methodKeys.has(methodKey)) {
        throw new Error(`Duplicate service method for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
      }
      methodKeys.add(methodKey);
      if (method.timeoutMs !== undefined && (!Number.isInteger(method.timeoutMs) || method.timeoutMs < 1)) {
        throw new Error(`Invalid service method timeout for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
      }
    }
  }
}
