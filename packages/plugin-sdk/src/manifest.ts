import { validateWorkspaceOwners, type WorkspaceCapability } from './workspace-capabilities';
import { z } from 'zod';
import { validatePluginConsoleOperations, type PluginConsoleOperationDeclaration } from './console-operations';
import { validatePluginConfigurationMetadata, type PluginConfigurationMetadata } from './configuration';
import { validatePluginAiTasks, type PluginAiTask } from './ai';
import { validateMemberSubscriptions } from './member-subscriptions';
import { unitClockMetadataSchema, type UnitClockMetadata } from './clock';

/** A plugin's request for queue priority (PluginManifest.queuePriority). */
export const pluginQueuePriorityDeclarationSchema = z.object({ reason: z.string().trim().min(1).max(300) }).strict();
export type PluginQueuePriorityDeclaration = z.infer<typeof pluginQueuePriorityDeclarationSchema>;
import { workflowActionDeclarationSchema, type WorkflowActionDeclaration } from './workflows';
import type { MessageCatalog } from './i18n';
import { isSemver, isSemverRange } from './semver';
import { reservedCoreCommandNamespace } from './reserved-commands';
import {
  PLUGIN_SERVICE_ACCESS,
  PLUGIN_SERVICE_ID_PATTERN,
  PLUGIN_SERVICE_METHOD_PATTERN,
  pluginServiceMethodKey,
  type PluginServiceDeclaration
} from './services';
import {
  PLUGIN_EXTERNAL_ACTION_ACCESS,
  PLUGIN_EXTERNAL_ACTION_ID_PATTERN,
  PLUGIN_EXTERNAL_ACTION_BINDINGS,
  type PluginExternalActionDeclaration
} from './external-actions';
export type CurrentManagedGroupMembershipMode = 'current_group' | 'effective_unit';
import {
  PLUGIN_OWNED_DATA_RESOURCES,
  type PluginOwnedDataDeclaration
} from './owned-data';

import { validateExecution, type ExecutionDeclaration } from './execution';
export type PluginKind = 'managed_group' | 'bot';

export const PLUGIN_EVENT_SUBSCRIPTIONS = [
  'message',
  'private.message',
  /** Core API 0.3.78: private messages in the person's Bot Profile contexts whose profile enables the plugin. */
  'private.profile.message',
  'participant.change',
  'group.unit.covered',
  'group.topology',
  'delivery.authorize',
  'participant.promotion.authorize',
  'poll.vote',
  'plugin.job',
  'group.dismantled',
  'unit.transferred'
] as const;

export type PluginEventSubscription = (typeof PLUGIN_EVENT_SUBSCRIPTIONS)[number];

/** `host.<area>.v<n>`, e.g. host.chat-archive.access.v1. */
export const PLUGIN_HOST_CONTRACT_PATTERN = /^host\.[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*\.v[0-9]+$/;

export interface PluginHostContractDeclaration {
  contract: string;
  serviceId?: string | undefined;
  /** When several loaded plugins declare a contract, the highest priority wins; a tie fails closed. Default 0. */
  priority?: number | undefined;
}

export const PLUGIN_BACKGROUND_JOB_AVAILABILITY = ['enabled', 'installed'] as const;

export type PluginBackgroundJobAvailability = (typeof PLUGIN_BACKGROUND_JOB_AVAILABILITY)[number];

export interface PluginFeatureSettings {
  id: string;
  provider: string;
  consumer: string;
  settingsOwner: string;
  controlIds: string[];
  /** An optional feature must declare the default of its first (switch) control. */
  defaultEnabled?: boolean | undefined;
  /** A matching feature declaration in both plugins exposes the owner's controls in both menus. */
  shared?: boolean | undefined;
}

export interface PluginDependency {
  pluginId: string;
  versionRange: string;
  optional?: boolean | undefined;
  feature?: PluginFeatureSettings | undefined;
}

/** A feature available when a compatible peer plugin is present. */
export interface PluginIntegration {
  pluginId: string;
  versionRange: string;
  description: string;
  feature?: PluginFeatureSettings | undefined;
}

export function pluginRelationshipProblem(
  pluginId: string,
  { dependencies, integrations }: Pick<PluginManifest, 'dependencies' | 'integrations'>
): string | undefined {
  if (integrations === undefined) return undefined;
  if (!Array.isArray(dependencies)) return 'Declare dependencies explicitly, using [] when there are none.';
  if (!Array.isArray(integrations)) return 'Declare integrations as an array.';
  if (dependencies.some(row => row.optional)) return 'Declare optional peer features in integrations.';
  const targets = new Set<string>();
  const features = new Set<string>();
  for (const row of [...dependencies, ...integrations]) {
    if (row.pluginId === pluginId) return 'A plugin cannot declare itself as a dependency or integration.';
    const feature = row.feature;
    if (feature) {
      if (!/^[a-z][a-z0-9.-]+$/.test(feature.id) || features.has(feature.id)
        || ![feature.provider, feature.consumer].includes(pluginId)
        || ![feature.provider, feature.consumer].includes(row.pluginId)
        || ![feature.provider, feature.consumer].includes(feature.settingsOwner)
        || (!feature.shared && feature.settingsOwner !== feature.consumer)
        || !feature.controlIds.every(id => id.startsWith(`plugin.${feature.settingsOwner}.`))) {
        return `Invalid or duplicate feature ${feature.id}.`;
      }
      if ('description' in row && (typeof feature.defaultEnabled !== 'boolean' || !feature.controlIds.length)) {
        return `Declare a switch and default for optional feature ${feature.id}.`;
      }
      features.add(feature.id);
    } else {
      if (targets.has(row.pluginId)) return `Declare the relationship with ${row.pluginId} only once.`;
      targets.add(row.pluginId);
    }
  }
  for (const row of integrations) {
    if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(row.pluginId) || !isSemverRange(row.versionRange)) {
      return `Invalid integration target or version range for ${row.pluginId}.`;
    }
    if (typeof row.description !== 'string' || !row.description.trim() || row.description.length > 280) {
      return `Describe what the integration with ${row.pluginId} enables in 1–280 characters.`;
    }
  }
  return undefined;
}

/** Who wrote a plugin. waap shows it next to the plugin's title wherever plugins are listed. */
export interface PluginAuthor {
  name: string;
  /** Optional https:// page for the author, such as a profile or homepage. */
  url?: string | undefined;
}

/** The title and author every plugin declares about itself. */
export interface PluginIdentity {
  /** The title people see, such as "Community Events". Never the plugin ID. */
  name: string;
  author: PluginAuthor;
}

export const PLUGIN_TITLE_MAX_LENGTH = 80;
export const PLUGIN_AUTHOR_NAME_MAX_LENGTH = 80;

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textProblem(value: unknown, label: string, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return `${label} is required`;
  if (value !== value.trim()) return `${label} must not start or end with whitespace`;
  if (value.length > maxLength) return `${label} must be at most ${maxLength} characters`;
  return undefined;
}

/**
 * Checks a plugin's declared title and author. Returns the first problem with
 * the field it concerns, or undefined when the declaration is valid.
 */
export function pluginIdentityProblem(
  pluginId: string,
  identity: { name?: unknown; author?: unknown }
): { field: 'name' | 'author'; message: string } | undefined {
  const titleProblem = textProblem(identity.name, 'Plugin title (name)', PLUGIN_TITLE_MAX_LENGTH);
  if (titleProblem) return { field: 'name', message: titleProblem };
  const name = identity.name as string;
  if (name === pluginId || PLUGIN_ID_PATTERN.test(name)) {
    return { field: 'name', message: 'Plugin title (name) must be a human-readable title, not a plugin ID' };
  }
  const author = identity.author;
  if (!isPlainObject(author)) return { field: 'author', message: 'Plugin author is required' };
  const unknownKey = Object.keys(author).find(key => key !== 'name' && key !== 'url');
  if (unknownKey) return { field: 'author', message: `Unknown plugin author field: ${unknownKey}` };
  const authorProblem = textProblem(author.name, 'Plugin author name', PLUGIN_AUTHOR_NAME_MAX_LENGTH);
  if (authorProblem) return { field: 'author', message: authorProblem };
  if (author.url !== undefined) {
    let parsed: URL | undefined;
    try { parsed = typeof author.url === 'string' ? new URL(author.url) : undefined; } catch { parsed = undefined; }
    if (!parsed || parsed.protocol !== 'https:') return { field: 'author', message: 'Plugin author url must be an https:// URL' };
  }
  return undefined;
}

export function validatePluginIdentity(pluginId: string, identity: { name?: unknown; author?: unknown }): PluginIdentity {
  const problem = pluginIdentityProblem(pluginId, identity);
  if (problem) throw new Error(`Plugin ${pluginId}: ${problem.message}.`);
  return identity as PluginIdentity;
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
  descriptionKey?: string | undefined;
  commands: string[];
}

export interface PluginAssistantMetadata {
  summary: string;
  summaryKey?: string | undefined;
  useCases?: string[] | undefined;
  prerequisites?: string[] | undefined;
  limitations?: string[] | undefined;
  workflows?: PluginAssistantWorkflow[] | undefined;
}

export type HelpInvocationMode = 'private_only' | 'group_only' | 'either';
export type HelpAccessPlane = 'bot_admin' | 'group_admin' | 'group_member';
export type HelpPrincipal = 'bot_admin' | 'bound_owner' | 'active_subowner';

export interface HelpAvailabilityMetadata {
  invocation?: HelpInvocationMode | undefined;
  requiredAccessPlane?: HelpAccessPlane | undefined;
  requiredPrincipal?: HelpPrincipal | HelpPrincipal[] | undefined;
  permission?: string | undefined;
  requiresCurrentManagedGroupMembership?: boolean | undefined;
  currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
  allowCurrentManagedGroupMember?: boolean | undefined;
  allowCurrentManagedGroupMemberConfigPath?: string | undefined;
  requiredConfigBooleanPath?: string | undefined;
  requiredBotCapabilities?: string[] | undefined;
}

export interface PluginHelpConfigBooleanInstruction {
  configPath: string;
  trueKey: string;
  falseKey: string;
}

export interface PluginHelpTopic {
  topicId: string;
  titleKey: string;
  summaryKey: string;
  order?: number | undefined;
  commands?: string[] | undefined;
  instructionKeys?: string[] | undefined;
  exampleKeys?: string[] | undefined;
  configBooleanInstructions?: PluginHelpConfigBooleanInstruction[] | undefined;
  keywords?: string[] | undefined;
  availability?: HelpAvailabilityMetadata | undefined;
}

export interface PluginHelpMetadata {
  featureId: string;
  titleKey: string;
  summaryKey: string;
  order?: number | undefined;
  aliases?: string[] | undefined;
  topics?: PluginHelpTopic[] | undefined;
}

export const PLUGIN_CANCELLATION_MODES = ['core-flow', 'core-owned', 'plugin-handler', 'not-cancellable'] as const;
export const PLUGIN_CANCELLATION_BINDINGS = ['actor-chat', 'actor-unit', 'chat', 'unit'] as const;

export type PluginCancellationMode = (typeof PLUGIN_CANCELLATION_MODES)[number];
export type PluginCancellationBinding = (typeof PLUGIN_CANCELLATION_BINDINGS)[number];

export interface PluginCancellationWorkflow {
  id: string;
  description: string;
  mode: PluginCancellationMode;
  binding: PluginCancellationBinding;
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
  binding: 'account';
  migrations: string;
  /**
   * Migration filenames that normal runtime startup must verify but never
   * apply. A coordinated, offline operator tool owns these transitions.
   */
  operatorMigrations?: string[] | undefined;
}

/** A unit-assignable role owned by one plugin. Its grants cannot exceed that plugin's permissions. */
export interface PluginRoleDeclaration {
  key: string;
  labelKey: string;
  descriptionKey: string;
  permissions: string[];
  /** Core API 0.3.47: holders of this role count as administrators of the unit (e.g. on the Access page). */
  administrator?: boolean | undefined;
  /** Only people may receive this delegated role. */
  humanOnly?: boolean | undefined;
}

/** Permission grants from a plugin role must stay inside that plugin's namespace. */
export function pluginOwnsRolePermission(pluginId: string, action: string): boolean {
  if (pluginId.startsWith('official.')) {
    return action.startsWith(`plugin.${pluginId.slice('official.'.length)}.`);
  }
  return !pluginId.startsWith('plugin.') && !action.startsWith('plugin.') && action.startsWith(`${pluginId}.`);
}

export interface PluginOperationPermission {
  /** Stable operation ID. Multiple entry points can use this same policy. */
  id: string;
  action: string;
  title: string;
  description: string;
  titleKey?: string | undefined;
  descriptionKey?: string | undefined;
  allowUnitMembersConfigPath?: string | undefined;
  requiresUnitMembership?: boolean | undefined;
  defaultAccess: 'unit-member' | 'bot-admin' | 'resource-visibility' | 'explicit';
}

export interface PluginManifest {
  operationCatalogVersion?: 1 | undefined;
  operationPermissions?: PluginOperationPermission[] | undefined;
  memberSubscriptions?: import('./member-subscriptions').MemberSubscription[] | undefined;
  workspaceCapabilities?: WorkspaceCapability[] | undefined;
  consoleOperations?: PluginConsoleOperationDeclaration[] | undefined;
  configuration?: PluginConfigurationMetadata | undefined;
  aiTasks?: PluginAiTask[] | undefined;
  unitClock?: UnitClockMetadata | undefined;
  /**
   * Core API 0.3.79: asks for queue priority. Work this plugin starts (hooks, jobs, actions, outbox messages) then skips
   * the account's pace: it never waits for it, though it still counts against it and WhatsApp's rate-limit pause still
   * holds it. Nothing changes until an operator grants it to the plugin on an account (off by default). Meant for work
   * a person is waiting on right now, such as a sign-in code. `reason` tells the operator why (shown next to the switch).
   */
  queuePriority?: PluginQueuePriorityDeclaration | undefined;
  pluginId: string;
  /**
   * The plugin's title, such as "Community Events". Plugins bundled into waap
   * must declare it with author. Packaged plugins declare both in wa-plugin.json;
   * when they repeat them here, the two must match.
   */
  name?: string | undefined;
  author?: PluginAuthor | undefined;
  kind: PluginKind;
  execution?: ExecutionDeclaration | undefined;
  version: string;
  /** Build-time SDK from the lockfile, independent of the supported Core API range. */
  sdkVersion?: string | undefined;
  coreApiRange: string;
  messageNamespace: string;
  descriptionKey: string;
  defaultMessages: MessageCatalog;
  commands: string[];
  eventSubscriptions?: PluginEventSubscription[] | undefined;
  requiredPermissions: string[];
  roles?: PluginRoleDeclaration[] | undefined;
  requiredBotCapabilities: string[];
  configSchema: z.ZodTypeAny;
  /** Optional tolerant reader; writes always use configSchema. */
  runtimeConfigSchema?: z.ZodTypeAny | undefined;
  dangerousActions: string[];
  backgroundJobs: string[];
  backgroundJobAvailability?: PluginBackgroundJobAvailability | undefined;
  cancellation: PluginCancellationManifest;
  externalActions?: PluginExternalActionDeclaration[] | undefined;
  services?: PluginServiceDeclaration[] | undefined;
  /**
   * Core API 0.3.47: host contracts this plugin fulfils, so the host finds it by contract rather than by plugin id
   * (neutral host). `serviceId` names the plugin's own service that answers the contract, when it has one.
   */
  hostContracts?: PluginHostContractDeclaration[] | undefined;
  workflowActions?: WorkflowActionDeclaration[] | undefined;
  dependencies?: PluginDependency[] | undefined;
  integrations?: PluginIntegration[] | undefined;
  databases?: PluginDatabaseManifest[] | undefined;
  crewCollection?: boolean | undefined;
  /**
   * Core API 0.3.97: a mention of any bot of the crew serving a group is a request to the crew, and one crew bot
   * handles it. The plugin's message events then carry `mentionsCrew` and `crewMentionIdentityIds`; work on a message
   * that quotes a crew bot's own message stays with that bot while it can take it. A plugin that opts in acts on (or
   * records an outcome for) every crew-addressed message it is given: one that returns nothing counts as a routing
   * failure in the host's diagnostics.
   */
  crewMentions?: boolean | undefined;
  ownedData?: PluginOwnedDataDeclaration[] | undefined;
  package?: PluginPackageMetadata | undefined;
  dataVersion?: string | undefined;
  assistant?: PluginAssistantMetadata | undefined;
  help?: PluginHelpMetadata | undefined;
}

export function validatePluginManifest(manifest: PluginManifest): PluginManifest {
  if (manifest.queuePriority !== undefined) pluginQueuePriorityDeclarationSchema.parse(manifest.queuePriority);
  validateWorkspaceOwners([manifest]);
  validateMemberSubscriptions(manifest);
  validatePluginAiTasks(manifest.aiTasks, manifest.messageNamespace, manifest.coreApiRange);
  for (const task of manifest.aiTasks ?? []) {
    if (!manifest.defaultMessages[task.descriptionKey]) throw new Error('Missing AI task description: ' + task.descriptionKey);
  }
  validatePluginConsoleOperations(manifest);
  validatePluginConfigurationMetadata(manifest);
  if (manifest.unitClock) unitClockMetadataSchema.parse(manifest.unitClock);
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(manifest.pluginId)) {
    throw new Error(`Invalid pluginId: ${manifest.pluginId}`);
  }
  if (manifest.name !== undefined || manifest.author !== undefined) {
    validatePluginIdentity(manifest.pluginId, manifest);
  }
  if (!isSemver(manifest.version)) {
    throw new Error(`Invalid plugin version for ${manifest.pluginId}: ${manifest.version}`);
  }
  if (!isSemverRange(manifest.coreApiRange)) {
    throw new Error(`Invalid coreApiRange for ${manifest.pluginId}: ${manifest.coreApiRange}`);
  }
  if (manifest.execution && manifest.kind !== 'bot') throw new Error('Execution requires kind bot.');
  validateExecution(manifest);
  const eventSubscriptions = manifest.eventSubscriptions ?? [];
  for (const subscription of eventSubscriptions) {
    if (!isPluginEventSubscription(subscription)) {
      throw new Error(`Invalid event subscription for ${manifest.pluginId}: ${String(subscription)}`);
    }
  }
  const backgroundJobAvailability = manifest.backgroundJobAvailability ?? 'enabled';
  if (!(PLUGIN_BACKGROUND_JOB_AVAILABILITY as readonly string[]).includes(backgroundJobAvailability)) {
    throw new Error(`Invalid background job availability for ${manifest.pluginId}: ${String(backgroundJobAvailability)}`);
  }
  if (backgroundJobAvailability === 'installed') {
    if (manifest.backgroundJobs.length === 0) {
      throw new Error(`Plugin ${manifest.pluginId} cannot make background jobs installed-available without declaring jobs.`);
    }
    if (!eventSubscriptions.includes('plugin.job')) {
      throw new Error(`Plugin ${manifest.pluginId} cannot make background jobs installed-available without subscribing to plugin.job.`);
    }
  }
  if (
    !manifest.execution && manifest.commands.length === 0 &&
    eventSubscriptions.length === 0 &&
    (manifest.services ?? []).length === 0 &&
    (manifest.externalActions ?? []).length === 0 &&
    (manifest.consoleOperations ?? []).length === 0
  ) {
    throw new Error(`Plugin ${manifest.pluginId} must declare at least one command, event subscription, service, or external action.`);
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
  const roleKeys = new Set<string>();
  for (const role of manifest.roles ?? []) {
    if (!/^[a-z][a-z0-9-]*$/.test(role.key) || roleKeys.has(role.key)) {
      throw new Error(`Invalid or duplicate role key for ${manifest.pluginId}: ${role.key}`);
    }
    roleKeys.add(role.key);
    for (const key of [role.labelKey, role.descriptionKey]) {
      if (!manifest.defaultMessages[key]?.trim()) {
        throw new Error(`Plugin ${manifest.pluginId} role ${role.key} must provide default message ${key}.`);
      }
    }
    if (role.permissions.length === 0 || new Set(role.permissions).size !== role.permissions.length ||
        role.permissions.some((permission) => !manifest.requiredPermissions.includes(permission) || !pluginOwnsRolePermission(manifest.pluginId, permission))) {
      throw new Error(`Plugin ${manifest.pluginId} role ${role.key} grants an undeclared or duplicate permission.`);
    }
  }
  validateHelpMetadata(manifest);
  for (const dependency of manifest.dependencies ?? []) {
    if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(dependency.pluginId)) {
      throw new Error(`Invalid dependency pluginId for ${manifest.pluginId}: ${dependency.pluginId}`);
    }
    if (!isSemverRange(dependency.versionRange)) {
      throw new Error(`Invalid dependency range for ${manifest.pluginId}: ${dependency.pluginId}@${dependency.versionRange}`);
    }
  }
  const relationshipProblem = pluginRelationshipProblem(manifest.pluginId, manifest);
  if (relationshipProblem) throw new Error(relationshipProblem);
  validateServiceDeclarations(manifest);
  validateExternalActionDeclarations(manifest);
  const workflowIds = new Set<string>();
  for (const declaration of manifest.workflowActions ?? []) {
    const action = workflowActionDeclarationSchema.parse(declaration);
    if (!action.actionId.startsWith(`${manifest.pluginId}.`) || workflowIds.has(action.actionId)) {
      throw new Error(`Invalid or duplicate workflow action ${action.actionId}`);
    }
    workflowIds.add(action.actionId);
    const service = manifest.services?.find((candidate) => candidate.serviceId === action.serviceId);
    if (action.nativeOperation && (action.serviceId !== 'host.flow-native.v1' || action.sources.some(s => s !== 'flow_completion') || !action.requiredPermissions.length))
      throw new Error('Native workflow operations require a scoped permission and a flow owner.');
    for (const [role, methodName] of Object.entries(action.methods)) {
      if (action.nativeOperation) continue;
      const method = service?.methods.find((candidate) => candidate.name === methodName);
      if (!method || method.access !== (role === 'execute' ? 'mutation' : 'read')) {
        throw new Error(`Workflow action ${action.actionId} requires a declared ${role} service method`);
      }
    }
    for (const key of [action.titleKey, action.descriptionKey]) {
      if (!manifest.defaultMessages[key]) throw new Error(`Workflow action ${action.actionId} has no message ${key}`);
    }
  }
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
    if (database.binding !== 'account') {
      throw new Error(`Invalid database binding for ${manifest.pluginId}: ${database.binding}`);
    }
    if (!database.migrations.trim() || database.migrations.startsWith('/') || database.migrations.includes('..')) {
      throw new Error(`Invalid database migrations path for ${manifest.pluginId}: ${database.migrations}`);
    }
  }
  const ownedDataResources = new Set<string>();
  for (const declaration of manifest.ownedData ?? []) {
    if (!(PLUGIN_OWNED_DATA_RESOURCES as readonly string[]).includes(declaration.resource)) {
      throw new Error(`Invalid owned data resource for ${manifest.pluginId}: ${String(declaration.resource)}`);
    }
    if (ownedDataResources.has(declaration.resource)) {
      throw new Error(`Duplicate owned data resource for ${manifest.pluginId}: ${declaration.resource}`);
    }
    ownedDataResources.add(declaration.resource);
  }
  validateCancellationManifest(manifest);
  if (manifest.assistant) {
    if (!manifest.assistant.summary.trim()) {
      throw new Error(`Plugin ${manifest.pluginId} assistant summary must not be empty.`);
    }
    if (
      manifest.assistant.summaryKey
      && !manifest.defaultMessages[manifest.assistant.summaryKey]
    ) {
      throw new Error(
        `Plugin ${manifest.pluginId} assistant summary references missing message ${manifest.assistant.summaryKey}.`
      );
    }
    for (const workflow of manifest.assistant.workflows ?? []) {
      if (!workflow.intent.trim()) {
        throw new Error(`Plugin ${manifest.pluginId} assistant workflow intent must not be empty.`);
      }
      if (!workflow.description.trim()) {
        throw new Error(`Plugin ${manifest.pluginId} assistant workflow description must not be empty.`);
      }
      if (workflow.descriptionKey && !manifest.defaultMessages[workflow.descriptionKey]) {
        throw new Error(
          `Plugin ${manifest.pluginId} assistant workflow ${workflow.intent} references missing message ${workflow.descriptionKey}.`
        );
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

function validateHelpMetadata(manifest: PluginManifest): void {
  const help = manifest.help;
  if (!help) {
    return;
  }
  if (!/^[a-z][a-z0-9_-]*$/.test(help.featureId)) {
    throw new Error(`Invalid help feature id for ${manifest.pluginId}: ${help.featureId}`);
  }
  requireDefaultMessage(manifest, help.titleKey, `help feature ${help.featureId} title`);
  requireDefaultMessage(manifest, help.summaryKey, `help feature ${help.featureId} summary`);

  const topicIds = new Set<string>();
  for (const topic of help.topics ?? []) {
    if (!/^[a-z][a-z0-9_-]*$/.test(topic.topicId)) {
      throw new Error(`Invalid help topic id for ${manifest.pluginId}: ${topic.topicId}`);
    }
    if (topicIds.has(topic.topicId)) {
      throw new Error(`Duplicate help topic id for ${manifest.pluginId}: ${topic.topicId}`);
    }
    topicIds.add(topic.topicId);
    requireDefaultMessage(manifest, topic.titleKey, `help topic ${topic.topicId} title`);
    requireDefaultMessage(manifest, topic.summaryKey, `help topic ${topic.topicId} summary`);
    for (const key of [...(topic.instructionKeys ?? []), ...(topic.exampleKeys ?? [])]) {
      requireDefaultMessage(manifest, key, `help topic ${topic.topicId}`);
    }
    for (const instruction of topic.configBooleanInstructions ?? []) {
      requireDefaultMessage(manifest, instruction.trueKey, `help topic ${topic.topicId}`);
      requireDefaultMessage(manifest, instruction.falseKey, `help topic ${topic.topicId}`);
    }
    for (const command of topic.commands ?? []) {
      if (!manifest.commands.includes(command)) {
        throw new Error(`Plugin ${manifest.pluginId} help topic ${topic.topicId} references undeclared command ${command}.`);
      }
    }
  }
}

function requireDefaultMessage(manifest: PluginManifest, key: string, context: string): void {
  if (!manifest.defaultMessages[key]?.trim()) {
    throw new Error(`Plugin ${manifest.pluginId} ${context} must provide default message ${key}.`);
  }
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
    if (!(PLUGIN_CANCELLATION_BINDINGS as readonly string[]).includes(workflow.binding)) {
      throw new Error(`Invalid cancellation binding for ${manifest.pluginId}: ${workflow.binding}`);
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
      if (method.availability === 'installed' && method.access !== 'read') {
        throw new Error(`Installed-available service method must be read-only for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
      }
      if (method.availability === 'installed' && (method.requiredPermissions?.length ?? 0) > 0) {
        throw new Error(`Installed-available service method cannot require permissions for ${manifest.pluginId}: ${service.serviceId}.${method.name}`);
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

function validateExternalActionDeclarations(manifest: PluginManifest): void {
  const actionIds = new Set<string>();
  for (const action of manifest.externalActions ?? []) {
    if (!PLUGIN_EXTERNAL_ACTION_ID_PATTERN.test(action.actionId)) {
      throw new Error(`Invalid external action id for ${manifest.pluginId}: ${action.actionId}`);
    }
    if (actionIds.has(action.actionId)) {
      throw new Error(`Duplicate external action for ${manifest.pluginId}: ${action.actionId}`);
    }
    actionIds.add(action.actionId);
    if (!(PLUGIN_EXTERNAL_ACTION_ACCESS as readonly string[]).includes(action.access)) {
      throw new Error(`Invalid external action access for ${manifest.pluginId}: ${action.actionId}`);
    }
    if (!(PLUGIN_EXTERNAL_ACTION_BINDINGS as readonly string[]).includes(action.binding)) {
      throw new Error(`Invalid external action binding for ${manifest.pluginId}: ${action.actionId}`);
    }
    if (action.description !== undefined && !action.description.trim()) {
      throw new Error(`External action ${action.actionId} for ${manifest.pluginId} has an empty description.`);
    }
    if (action.timeoutMs !== undefined && (!Number.isInteger(action.timeoutMs) || action.timeoutMs < 1 || action.timeoutMs > 300_000)) {
      throw new Error(`Invalid external action timeout for ${manifest.pluginId}: ${action.actionId}`);
    }
  }
}
