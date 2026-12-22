import { validateConsolePanelPurposes } from '../../../../packages/plugin-sdk/src/console-extensions';
import { executionSchema, validateExecution } from '../../../../packages/plugin-sdk/src/execution';
import { workspaceCapabilitySchema } from '../../../../packages/plugin-sdk/src/workspace-capabilities';
import { pluginAiTasksSchema, validatePluginAiTasks } from '../../../../packages/plugin-sdk/src/ai';
import { memberSubscriptionSchema, validateMemberSubscriptions } from '../../../../packages/plugin-sdk/src/member-subscriptions';
import { pluginConsoleOperationDeclarationSchema, validatePluginConsoleOperations } from '../../../../packages/plugin-sdk/src/console-operations';
import { pluginOwnsRolePermission, pluginQueuePriorityDeclarationSchema } from '../../../../packages/plugin-sdk/src/manifest';
import { pluginConfigurationMetadataSchema, validatePluginConfigurationMetadata } from '../../../../packages/plugin-sdk/src/configuration';
import { pluginTextVariableSetSchema } from '../../../../packages/plugin-sdk/src/integration-text';
import { unitClockMetadataSchema } from '../../governance/scopes/unitClock';
import { constants as fsConstants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { workflowActionDeclarationSchema } from '../../workflows/contracts';
import type { BotPlugin } from '../types';
import type { HelpAvailabilityMetadata, PluginAssistantMetadata, PluginCancellationManifest, PluginCancellationWorkflow, PluginDatabaseManifest, PluginDependency, PluginHelpMetadata, PluginKind, PluginManifest, PluginRoleDeclaration } from '../manifest';
import { pluginIdentityProblem, pluginRelationshipProblem } from '../manifest';
import {
  PLUGIN_BACKGROUND_JOB_AVAILABILITY,
  PLUGIN_CANCELLATION_MODES,
  PLUGIN_CANCELLATION_BINDINGS,
  PLUGIN_EVENT_SUBSCRIPTIONS,
  PLUGIN_HOST_CONTRACT_PATTERN
} from '../manifest';
import { PLUGIN_SERVICE_ACCESS, PLUGIN_SERVICE_ID_PATTERN, PLUGIN_SERVICE_METHOD_PATTERN } from '../pluginServices';
import {
  PLUGIN_EXTERNAL_ACTION_ACCESS,
  PLUGIN_EXTERNAL_ACTION_ID_PATTERN,
  PLUGIN_EXTERNAL_ACTION_BINDINGS,
  type PluginExternalActionDeclaration
} from '../pluginExternalActions';
import { isSemver, isSemverRange, satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { pluginOperatorConsoleMetadataSchema } from './pluginOperatorConsoleMetadata';
import { reservedCoreCommandNamespace } from '../../commands/reservedCommands';
import {
  PLUGIN_OWNED_DATA_RESOURCES,
  type PluginOwnedDataDeclaration
} from '../pluginOwnedData';

export const PLUGIN_PACKAGE_MANIFEST_FILE = 'wa-plugin.json';
/**
 * wa-plugin.json schema versions. Version 2 makes every package declare its own
 * title (`name`) and `author`; waap installs only version 2 packages. Version 1
 * stays readable so packages installed before the rule keep loading until updated.
 */
export const PLUGIN_PACKAGE_SCHEMA_VERSION = 3;
export const MAX_PLUGIN_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

export const pluginIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/, 'Invalid plugin id');

export const messageNamespaceSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/, 'Invalid message namespace');

export const semverSchema = z.string().refine(isSemver, 'Invalid semver version');
export const semverRangeSchema = z.string().refine(isSemverRange, 'Invalid semver range');

const pluginFeatureSettingsSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9.-]+$/).max(120),
  provider: pluginIdSchema,
  consumer: pluginIdSchema,
  settingsOwner: pluginIdSchema,
  controlIds: z.array(z.string().min(1)).max(32),
  defaultEnabled: z.boolean().optional(),
  shared: z.boolean().optional()
}).strict();

export const pluginDependencySchema = z.object({
  pluginId: pluginIdSchema,
  versionRange: semverRangeSchema,
  optional: z.boolean().optional().default(false),
  feature: pluginFeatureSettingsSchema.optional()
});

export const pluginIntegrationSchema = z.object({
  pluginId: pluginIdSchema,
  versionRange: semverRangeSchema,
  description: z.string().trim().min(1).max(280),
  feature: pluginFeatureSettingsSchema.optional()
}).strict();

export const pluginAssistantWorkflowSchema = z.object({
  intent: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  descriptionKey: z.string().trim().min(1).optional(),
  commands: z.array(z.string().min(1)).min(1)
});

export const pluginAssistantMetadataSchema: z.ZodType<PluginAssistantMetadata> = z.object({
  summary: z.string().min(1).max(1000),
  summaryKey: z.string().trim().min(1).optional(),
  useCases: z.array(z.string().min(1).max(1000)).optional(),
  prerequisites: z.array(z.string().min(1).max(1000)).optional(),
  limitations: z.array(z.string().min(1).max(1000)).optional(),
  workflows: z.array(pluginAssistantWorkflowSchema).optional()
});

const helpIdSchema = z.string().regex(/^[a-z][a-z0-9_-]*$/, 'Invalid help id');
const helpTextKeySchema = z.string().trim().min(1);
const helpCommandSchema = z.string().regex(/^\/[a-z][a-z0-9_-]*(?:\s+[a-z][a-z0-9_-]*)*$/);

export const helpAvailabilityMetadataSchema: z.ZodType<HelpAvailabilityMetadata> = z.object({
  invocation: z.enum(['private_only', 'group_only', 'either']).optional(),
  requiredAccessPlane: z.enum(['bot_admin', 'group_admin', 'group_member']).optional(),
  requiredPrincipal: z.union([
    z.enum(['bot_admin', 'bound_owner', 'active_subowner']),
    z.array(z.enum(['bot_admin', 'bound_owner', 'active_subowner'])).min(1)
  ]).optional(),
  permission: z.string().trim().min(1).optional(),
  requiresCurrentManagedGroupMembership: z.boolean().optional(),
  currentManagedGroupMembershipMode: z.enum(['current_group', 'effective_unit']).optional(),
  allowCurrentManagedGroupMember: z.boolean().optional(),
  allowCurrentManagedGroupMemberConfigPath: z.string().trim().min(1).optional(),
  requiredConfigBooleanPath: z.string().trim().min(1).optional(),
  requiredBotCapabilities: z.array(z.string().trim().min(1)).optional()
}).strict();

const pluginHelpConfigBooleanInstructionSchema = z.object({
  configPath: z.string().trim().min(1),
  trueKey: helpTextKeySchema,
  falseKey: helpTextKeySchema
}).strict();

export const pluginHelpTopicSchema = z.object({
  topicId: helpIdSchema,
  titleKey: helpTextKeySchema,
  summaryKey: helpTextKeySchema,
  order: z.number().int().optional(),
  commands: z.array(helpCommandSchema).optional(),
  instructionKeys: z.array(helpTextKeySchema).optional(),
  exampleKeys: z.array(helpTextKeySchema).optional(),
  configBooleanInstructions: z.array(pluginHelpConfigBooleanInstructionSchema).optional(),
  keywords: z.array(z.string().trim().min(1)).optional(),
  availability: helpAvailabilityMetadataSchema.optional()
}).strict();

export const pluginHelpMetadataSchema: z.ZodType<PluginHelpMetadata> = z.object({
  featureId: helpIdSchema,
  titleKey: helpTextKeySchema,
  summaryKey: helpTextKeySchema,
  order: z.number().int().optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
  topics: z.array(pluginHelpTopicSchema).optional()
}).strict().superRefine((help, ctx) => {
  const topicIds = new Set<string>();
  for (const [index, topic] of (help.topics ?? []).entries()) {
    if (topicIds.has(topic.topicId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate help topic ${topic.topicId}`,
        path: ['topics', index, 'topicId']
      });
    }
    topicIds.add(topic.topicId);
  }
});

export const pluginCancellationWorkflowSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'Invalid cancellation workflow id'),
  description: z.string().min(1).max(1000),
  mode: z.enum(PLUGIN_CANCELLATION_MODES),
  binding: z.enum(PLUGIN_CANCELLATION_BINDINGS),
  commands: z.array(z.string().min(1)).default([]),
  cancellableStates: z.array(z.string().min(1)).default([]),
  terminalStates: z.array(z.string().min(1)).default([]),
  effects: z.array(z.string().min(1)).default([]),
  auditAction: z.string().min(1).optional(),
  notCancellableReason: z.string().min(1).max(1000).optional()
}).superRefine((workflow, ctx) => {
  if (workflow.mode === 'not-cancellable' && !workflow.notCancellableReason) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Not-cancellable workflows must explain why they are not cancellable',
      path: ['notCancellableReason']
    });
  }
});

export const pluginCancellationManifestSchema: z.ZodType<PluginCancellationManifest> = z.object({
  workflows: z.array(pluginCancellationWorkflowSchema)
}).superRefine((cancellation, ctx) => {
  const ids = new Set<string>();
  for (const [index, workflow] of cancellation.workflows.entries()) {
    if (ids.has(workflow.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate cancellation workflow ${workflow.id}`,
        path: ['workflows', index, 'id']
      });
    }
    ids.add(workflow.id);
  }
});

export const pluginEntrypointSchema = z.string().min(1).superRefine((value, ctx) => {
  if (path.isAbsolute(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Entrypoint must be relative' });
    return;
  }
  const normalized = path.posix.normalize(value.replace(/\\/g, '/'));
  if (normalized === '.' || normalized.startsWith('../') || normalized.includes('/../') || normalized === '..') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Entrypoint must stay inside the package' });
  }
});

export const pluginDatabaseManifestSchema: z.ZodType<PluginDatabaseManifest> = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/, 'Invalid database name'),
  engine: z.literal('sqlite'),
  binding: z.literal('account'),
  migrations: pluginEntrypointSchema,
  operatorMigrations: z.array(
    z.string().regex(/^[0-9]{3}_[a-z0-9_]+\.sql$/u, 'Invalid operator migration filename')
  ).max(32).optional()
}).strict().superRefine((value, ctx) => {
  const operatorMigrations = value.operatorMigrations ?? [];
  if (new Set(operatorMigrations).size !== operatorMigrations.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['operatorMigrations'],
      message: 'Operator migration filenames must be unique'
    });
  }
});

export const pluginOwnedDataDeclarationSchema: z.ZodType<PluginOwnedDataDeclaration> = z.object({
  resource: z.enum(PLUGIN_OWNED_DATA_RESOURCES)
}).strict();

export const pluginRoleDeclarationSchema: z.ZodType<PluginRoleDeclaration> = z.object({
  key: z.string().regex(/^[a-z][a-z0-9-]*$/),
  labelKey: z.string().trim().min(1),
  descriptionKey: z.string().trim().min(1),
  permissions: z.array(z.string().trim().min(1)).min(1),
  administrator: z.boolean().optional(),
  humanOnly: z.boolean().optional()
}).strict();

export const pluginServiceMethodSchema = z.object({
  name: z.string().regex(PLUGIN_SERVICE_METHOD_PATTERN, 'Invalid service method'),
  access: z.enum(PLUGIN_SERVICE_ACCESS),
  availability: z.enum(['enabled', 'installed']).optional(),
  assistantRead: z.object({
    name: z.string().regex(/^[a-z][a-z0-9.-]{1,62}$/),
    descriptionKey: z.string().min(1),
    allowUnitMembers: z.boolean(),
    membership: z.enum(['effective_unit', 'current_group']).optional()
  }).strict().optional(),
  description: z.string().min(1).max(1000).optional(),
  requiredPermissions: z.array(z.string().min(1)).default([]),
  timeoutMs: z.number().int().min(1).max(300000).optional()
}).strict();

export const pluginServiceDeclarationSchema = z.object({
  serviceId: z.string().regex(PLUGIN_SERVICE_ID_PATTERN, 'Invalid service id'),
  description: z.string().min(1).max(1000).optional(),
  methods: z.array(pluginServiceMethodSchema).min(1),
  /** Core API 0.3.73: template variables the service fills for other plugins' texts, each through one of its read methods. */
  textVariableSets: z.array(pluginTextVariableSetSchema).max(16).optional()
}).strict().superRefine((service, ctx) => {
  for (const [index, set] of (service.textVariableSets ?? []).entries()) {
    const method = service.methods.find((candidate) => candidate.name === set.method);
    if (!method || method.access !== 'read') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Text variable set ${set.id} must name a read method of ${service.serviceId}`,
        path: ['textVariableSets', index, 'method']
      });
    }
  }
  const methodNames = new Set<string>();
  for (const [index, method] of service.methods.entries()) {
    if (methodNames.has(method.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate service method ${method.name}`,
        path: ['methods', index, 'name']
      });
    }
    methodNames.add(method.name);
    if (method.assistantRead && (method.access !== 'read' || method.availability === 'installed'
      || (!method.assistantRead.allowUnitMembers && !method.requiredPermissions.length))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Assistant reads must have an enabled read handler and an access policy',
        path: ['methods', index, 'assistantRead']
      });
    }
    if (method.availability === 'installed' && method.access !== 'read') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Installed-available service method ${method.name} must be read-only`,
        path: ['methods', index, 'availability']
      });
    }
    if (method.availability === 'installed' && method.requiredPermissions.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Installed-available service method ${method.name} cannot require permissions`,
        path: ['methods', index, 'requiredPermissions']
      });
    }
  }
});

export const pluginExternalActionDeclarationSchema: z.ZodType<PluginExternalActionDeclaration> = z.object({
  actionId: z.string().regex(PLUGIN_EXTERNAL_ACTION_ID_PATTERN, 'Invalid external action id'),
  access: z.enum(PLUGIN_EXTERNAL_ACTION_ACCESS),
  binding: z.enum(PLUGIN_EXTERNAL_ACTION_BINDINGS),
  description: z.string().trim().min(1).max(1000).optional(),
  timeoutMs: z.number().int().min(1).max(300000).optional()
}).strict();

export const pluginAuthorSchema = z.object({
  name: z.string(),
  url: z.string().optional()
}).strict();

export const pluginOperationPermissionsSchema = z.array(z.object({
  id: z.string().regex(/^[a-z][a-z0-9.-]+$/).max(128),
  action: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(600),
  titleKey: z.string().min(1).max(160).optional(),
  descriptionKey: z.string().min(1).max(160).optional(),
  allowUnitMembersConfigPath: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]*$/u).optional(),
  requiresUnitMembership: z.boolean().optional(),
  defaultAccess: z.enum(['unit-member', 'bot-admin', 'resource-visibility', 'explicit'])
}).strict()).max(64);

export const pluginPackageManifestSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(PLUGIN_PACKAGE_SCHEMA_VERSION)]),
  pluginId: pluginIdSchema,
  name: z.string().min(1).max(120),
  author: pluginAuthorSchema.optional(),
  description: z.string().min(1).max(1000),
  kind: z.enum(['managed_group', 'bot']),
  version: semverSchema,
  sdkVersion: semverSchema.optional(),
  coreApiRange: semverRangeSchema,
  entrypoint: pluginEntrypointSchema,
  messageNamespace: messageNamespaceSchema,
  descriptionKey: z.string().min(1),
  commands: z.array(helpCommandSchema).default([]),
  eventSubscriptions: z.array(z.enum(PLUGIN_EVENT_SUBSCRIPTIONS)).default([]),
  requiredPermissions: z.array(z.string().min(1)).default([]),
  operationCatalogVersion: z.literal(1).optional(),
  operationPermissions: pluginOperationPermissionsSchema.optional(),
  roles: z.array(pluginRoleDeclarationSchema).default([]),
  requiredBotCapabilities: z.array(z.string().min(1)).default([]),
  dangerousActions: z.array(z.string().min(1)).default([]),
  backgroundJobs: z.array(z.string().min(1)).default([]),
  backgroundJobAvailability: z.enum(PLUGIN_BACKGROUND_JOB_AVAILABILITY).default('enabled'),
  cancellation: pluginCancellationManifestSchema,
  externalActions: z.array(pluginExternalActionDeclarationSchema).default([]),
  consoleOperations: z.array(pluginConsoleOperationDeclarationSchema).default([]),
  workspaceCapabilities: z.array(workspaceCapabilitySchema).optional(),
  memberSubscriptions: z.array(memberSubscriptionSchema).optional(),
  services: z.array(pluginServiceDeclarationSchema).default([]),
  hostContracts: z.array(z.object({
    contract: z.string().regex(PLUGIN_HOST_CONTRACT_PATTERN),
    serviceId: z.string().optional(),
    priority: z.number().int().min(-100).max(100).optional()
  })).default([]),
  workflowActions: z.array(workflowActionDeclarationSchema).default([]),
  dependencies: z.array(pluginDependencySchema).optional(),
  integrations: z.array(pluginIntegrationSchema).optional(),
  execution: executionSchema.optional(),
  crewCollection: z.boolean().optional(),
  databases: z.array(pluginDatabaseManifestSchema).default([]),
  ownedData: z.array(pluginOwnedDataDeclarationSchema).default([]),
  dataVersion: z.string().min(1).optional(),
  aiTasks: pluginAiTasksSchema.optional(),
  unitClock: unitClockMetadataSchema.optional(),
  queuePriority: pluginQueuePriorityDeclarationSchema.optional(),
  configuration: pluginConfigurationMetadataSchema.optional(),
  assistant: pluginAssistantMetadataSchema.optional(),
  help: pluginHelpMetadataSchema.optional(),
  operatorConsole: pluginOperatorConsoleMetadataSchema.default({
    configPaths: [],
    controls: [],
    pages: [],
    internalConfigPaths: []
  })
}).superRefine((manifest, ctx) => {
  try { validateExecution(manifest); } catch (error) { ctx.addIssue({ code: 'custom', path: ['execution'], message: String(error) }); }
  if (manifest.operationCatalogVersion === 1) {
    if (new Set(manifest.commands.map(command => command.trim().toLowerCase())).size !== manifest.commands.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['commands'], message: 'Operation command routes must be unique.' });
    }
    if (manifest.commands.length && !manifest.help) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['help'], message: 'Command operations require localized help metadata.' });
    }
    if (manifest.memberSubscriptions === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['memberSubscriptions'], message: 'Declare member subscription operations, including an empty list when there are none.' });
    }
  }
  const operations = manifest.operationPermissions ?? [];
  for (const [index, operation] of operations.entries()) {
    if (!operation.id.startsWith(manifest.pluginId + '.') || !manifest.requiredPermissions.includes(operation.action)
      || operations.findIndex(row => row.id === operation.id || row.action === operation.action) !== index
      || [operation.titleKey, operation.descriptionKey].some(key => key && !key.startsWith(manifest.messageNamespace + '.'))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['operationPermissions', index],
        message: 'Each operation must have a unique ID owned by the plugin and a declared permission.' });
    }
  }
  const relationshipProblem = pluginRelationshipProblem(manifest.pluginId, manifest);
  if (relationshipProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: relationshipProblem });
  // Core API 0.3.103: a setting may only say it needs a plugin the package declares a relationship with.
  const peers = new Set([...(manifest.dependencies ?? []), ...(manifest.integrations ?? [])].map(row => row.pluginId));
  for (const [index, control] of (manifest.operatorConsole?.controls ?? []).entries()) {
    const unknown = control.ui.requires?.filter(id => !peers.has(id)) ?? [];
    if (unknown.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['operatorConsole', 'controls', index, 'ui', 'requires'],
      message: `A setting may only require declared dependencies or integrations: ${unknown.join(', ')}` });
  }
  const roleKeys = new Set<string>();
  for (const [index, role] of manifest.roles.entries()) {
    if (roleKeys.has(role.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['roles', index, 'key'], message: 'Duplicate plugin role' });
    roleKeys.add(role.key);
    for (const permission of role.permissions) {
      if (!manifest.requiredPermissions.includes(permission) || !pluginOwnsRolePermission(manifest.pluginId, permission)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['roles', index, 'permissions'], message: 'Role permission must be owned and declared by its plugin' });
    }
    if (new Set(role.permissions).size !== role.permissions.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['roles', index, 'permissions'], message: 'Duplicate role permission' });
  }
  if (manifest.schemaVersion >= 2) {
    const problem = pluginIdentityProblem(manifest.pluginId, manifest);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [problem.field], message: problem.message });
  } else if (manifest.author !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['author'],
      message: 'Declaring an author requires schemaVersion 2 or later' });
  }
  if (manifest.schemaVersion === 3 && !manifest.memberSubscriptions) ctx.addIssue({ code: 'custom', path: ['memberSubscriptions'], message: 'Declare member subscriptions, using [] for none.' });
  try { validatePluginAiTasks(manifest.aiTasks, manifest.messageNamespace, manifest.coreApiRange); } catch (error) { ctx.addIssue({ code: 'custom', path: ['aiTasks'], message: String(error) }); }
  try { validateMemberSubscriptions(manifest); } catch (error) { ctx.addIssue({ code: 'custom', path: ['memberSubscriptions'], message: String(error) }); }
  try { validateConsolePanelPurposes(manifest.operatorConsole, manifest.coreApiRange); } catch (error) {
    ctx.addIssue({ code: 'custom', path: ['operatorConsole', 'panels'], message: error instanceof Error ? error.message : String(error) });
  }
  try { validatePluginConsoleOperations(manifest); } catch (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['consoleOperations'], message: error instanceof Error ? error.message : String(error) });
  }
  try { validatePluginConfigurationMetadata(manifest); } catch (error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['configuration'], message: error instanceof Error ? error.message : String(error) });
  }
  if (manifest.backgroundJobAvailability === 'installed') {
    if (manifest.backgroundJobs.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Installed-available background jobs require at least one declared job',
        path: ['backgroundJobAvailability']
      });
    }
    if (!manifest.eventSubscriptions.includes('plugin.job')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Installed-available background jobs require a plugin.job subscription',
        path: ['backgroundJobAvailability']
      });
    }
  }
  if (
    !manifest.execution && manifest.commands.length === 0 &&
    manifest.eventSubscriptions.length === 0 &&
    manifest.services.length === 0 &&
    manifest.externalActions.length === 0 && manifest.consoleOperations.length === 0
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Plugin package must declare at least one command, event subscription, service, or external action',
      path: ['commands']
    });
  }
  for (const [index, command] of manifest.commands.entries()) {
    const reserved = reservedCoreCommandNamespace(command);
    if (reserved) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Plugins cannot declare reserved core command /${reserved}`,
        path: ['commands', index]
      });
    }
  }
  for (const section of ['workQueues', 'historicalRelationships'] as const) {
    for (const [index, declaration] of (manifest.operatorConsole[section] ?? []).entries()) {
      if (!manifest.consoleOperations.some(op => op.operationId === `${manifest.pluginId}.${declaration.stateOperation}` && op.access === 'read')) {
        ctx.addIssue({ code: 'custom', message: 'A console contribution must reference its own declared read operation.', path: ['operatorConsole', section, index] });
      }
    }
  }
  for (const contribution of [
    ...(manifest.operatorConsole.communityDirectory ? [manifest.operatorConsole.communityDirectory.stateOperation] : []),
    ...(manifest.operatorConsole.chatPanels ?? []).flatMap(slot => [slot.availableOperation, slot.messageOperation].filter((id): id is string => !!id)),
    ...(manifest.operatorConsole.chatSettings ?? []).map(section => section.stateOperation),
    ...(manifest.operatorConsole.chatComposer ?? []).flatMap(tool => [tool.prepareOperation, ...(tool.optionsOperation ? [tool.optionsOperation] : [])])
  ]) {
    if (!manifest.consoleOperations.some(op => op.operationId === `${manifest.pluginId}.${contribution}`
      && op.access === 'read' && op.authorization === 'operator')) {
      ctx.addIssue({ code: 'custom', message: 'A chat contribution must reference its own operator read operation.', path: ['operatorConsole'] });
    }
  }
  for (const [index, panel] of manifest.operatorConsole.panels.entries()) {
    for (const problem of pluginPanelProblems(manifest, panel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ['operatorConsole', 'panels', index] });
    }
  }
  const installationPanelIds = new Set((manifest.operatorConsole.extensions ?? [])
    .filter(extension => extension.targets.length === 1 && extension.targets[0] === 'installation')
    .flatMap(extension => extension.panelIds));
  const operationPrefix = `/api/v1/plugins/${manifest.pluginId}/:unitId/operations/`;
  for (const [index, panel] of manifest.operatorConsole.panels.entries()) {
    if (!installationPanelIds.has(panel.id)) continue;
    const valid = panel.builderId === 'generic.console-view.v1'
      && panel.builderEndpoints.state?.split('?')[0] === operationPrefix + panel.stateOperation
      && Object.values(panel.builderEndpoints).every(endpoint => {
        if (!endpoint.startsWith(operationPrefix)) return false;
        const name = endpoint.slice(operationPrefix.length).split('?')[0];
        return manifest.consoleOperations.some(operation => operation.operationId === `${manifest.pluginId}.${name}`
          && operation.authorization === 'installation-operator');
      });
    if (!valid) ctx.addIssue({ code: 'custom', path: ['operatorConsole', 'panels', index],
      message: 'Installation extensions require the generic console view and declared installation-operator endpoints.' });
  }
  for (const [index, control] of manifest.operatorConsole.controls.entries()) {
    if (control.pluginId && control.pluginId !== manifest.pluginId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Operator-console control belongs to ${control.pluginId}, not ${manifest.pluginId}`,
        path: ['operatorConsole', 'controls', index, 'pluginId']
      });
    }
  }
  const databaseNames = new Set<string>();
  for (const [index, database] of manifest.databases.entries()) {
    if (databaseNames.has(database.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate plugin database ${database.name}`,
        path: ['databases', index, 'name']
      });
    }
    databaseNames.add(database.name);
  }
  const ownedDataResources = new Set<string>();
  for (const [index, declaration] of manifest.ownedData.entries()) {
    if (ownedDataResources.has(declaration.resource)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate owned data resource ${declaration.resource}`,
        path: ['ownedData', index, 'resource']
      });
    }
    ownedDataResources.add(declaration.resource);
  }
  const serviceIds = new Set<string>();
  const textVariableSetIds = new Set<string>();
  for (const [index, service] of manifest.services.entries()) {
    if (serviceIds.has(service.serviceId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate service ${service.serviceId}`,
        path: ['services', index, 'serviceId']
      });
    }
    serviceIds.add(service.serviceId);
    for (const [setIndex, set] of (service.textVariableSets ?? []).entries()) {
      if (!set.id.startsWith(`${manifest.pluginId}.`) || textVariableSetIds.has(set.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: textVariableSetIds.has(set.id) ? `Duplicate text variable set ${set.id}` : `Text variable set ${set.id} must start with ${manifest.pluginId}.`,
          path: ['services', index, 'textVariableSets', setIndex, 'id']
        });
      }
      textVariableSetIds.add(set.id);
    }
  }
  const externalActionIds = new Set<string>();
  for (const [index, action] of manifest.externalActions.entries()) {
    if (externalActionIds.has(action.actionId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate external action ${action.actionId}`,
        path: ['externalActions', index, 'actionId']
      });
    }
    externalActionIds.add(action.actionId);
  }
  for (const [workflowIndex, workflow] of (manifest.assistant?.workflows ?? []).entries()) {
    for (const [commandIndex, command] of workflow.commands.entries()) {
      if (!manifest.commands.includes(command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Assistant workflow references undeclared command ${command}`,
          path: ['assistant', 'workflows', workflowIndex, 'commands', commandIndex]
        });
      }
    }
  }
  for (const [topicIndex, topic] of (manifest.help?.topics ?? []).entries()) {
    for (const [commandIndex, command] of (topic.commands ?? []).entries()) {
      if (!manifest.commands.includes(command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Help topic references undeclared command ${command}`,
          path: ['help', 'topics', topicIndex, 'commands', commandIndex]
        });
      }
    }
  }
  for (const [workflowIndex, workflow] of manifest.cancellation.workflows.entries()) {
    for (const [commandIndex, command] of (workflow.commands ?? []).entries()) {
      if (!manifest.commands.includes(command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Cancellation workflow references undeclared command ${command}`,
          path: ['cancellation', 'workflows', workflowIndex, 'commands', commandIndex]
        });
      }
    }
  }
}).transform(manifest => ({ ...manifest, dependencies: manifest.dependencies ?? [] }));

export type PluginPackageManifest = z.infer<typeof pluginPackageManifestSchema>;
export type PluginPackageManifestInput = z.input<typeof pluginPackageManifestSchema>;

export async function readPluginPackageManifest(
  packageDir: string,
  options: { maxBytes?: number | undefined } = {}
): Promise<PluginPackageManifest> {
  return pluginPackageManifestSchema.parse(await readManifestDocument(packageDir, options));
}

export async function readManifestDocument(
  packageDir: string,
  options: { maxBytes?: number | undefined } = {}
): Promise<unknown> {
  const manifestPath = path.join(packageDir, PLUGIN_PACKAGE_MANIFEST_FILE);
  const stat = await lstat(manifestPath);
  if (!stat.isFile()) {
    throw new Error(`${PLUGIN_PACKAGE_MANIFEST_FILE} must be a file.`);
  }
  const maxBytes = options.maxBytes ?? MAX_PLUGIN_PACKAGE_MANIFEST_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`${PLUGIN_PACKAGE_MANIFEST_FILE} exceeds ${maxBytes} bytes.`);
  }
  return JSON.parse(await readFile(manifestPath, 'utf8'));
}

export async function resolvePluginEntrypoint(packageDir: string, entrypoint: string): Promise<string> {
  const packageRoot = await realpath(packageDir);
  const candidate = path.resolve(packageRoot, entrypoint);
  if (!isPathInside(candidate, packageRoot)) {
    throw new Error(`Plugin entrypoint escapes package directory: ${entrypoint}`);
  }
  await access(candidate, fsConstants.R_OK);
  const stat = await lstat(candidate);
  if (!stat.isFile()) {
    throw new Error(`Plugin entrypoint is not a file: ${entrypoint}`);
  }
  const realEntrypoint = await realpath(candidate);
  if (!isPathInside(realEntrypoint, packageRoot)) {
    throw new Error(`Plugin entrypoint symlink escapes package directory: ${entrypoint}`);
  }
  return realEntrypoint;
}

export function packageManifestToStoredManifest(packageManifest: PluginPackageManifest): Record<string, unknown> {
  return {
    pluginId: packageManifest.pluginId,
    kind: packageManifest.kind,
    execution: packageManifest.execution,
    version: packageManifest.version,
    ...(packageManifest.sdkVersion ? { sdkVersion: packageManifest.sdkVersion } : {}),
    coreApiRange: packageManifest.coreApiRange,
    messageNamespace: packageManifest.messageNamespace,
    descriptionKey: packageManifest.descriptionKey,
    commands: packageManifest.commands,
    eventSubscriptions: packageManifest.eventSubscriptions,
    requiredPermissions: packageManifest.requiredPermissions,
    operationCatalogVersion: packageManifest.operationCatalogVersion,
    operationPermissions: packageManifest.operationPermissions,
    roles: packageManifest.roles,
    requiredBotCapabilities: packageManifest.requiredBotCapabilities,
    dangerousActions: packageManifest.dangerousActions,
    backgroundJobs: packageManifest.backgroundJobs,
    backgroundJobAvailability: packageManifest.backgroundJobAvailability,
    cancellation: packageManifest.cancellation,
    externalActions: packageManifest.externalActions,
    consoleOperations: packageManifest.consoleOperations,
    ...(packageManifest.workspaceCapabilities ? { workspaceCapabilities: packageManifest.workspaceCapabilities } : {}),
    memberSubscriptions: packageManifest.memberSubscriptions,
    services: packageManifest.services,
    hostContracts: packageManifest.hostContracts,
    workflowActions: packageManifest.workflowActions,
    dependencies: packageManifest.dependencies,
    integrations: packageManifest.integrations,
    crewCollection: packageManifest.crewCollection,
    databases: packageManifest.databases,
    ownedData: packageManifest.ownedData,
    dataVersion: packageManifest.dataVersion,
    ...(packageManifest.aiTasks && { aiTasks: packageManifest.aiTasks }),
    unitClock: packageManifest.unitClock,
    ...(packageManifest.queuePriority ? { queuePriority: packageManifest.queuePriority } : {}),
    configuration: packageManifest.configuration,
    assistant: packageManifest.assistant,
    help: packageManifest.help,
    operatorConsole: packageManifest.operatorConsole
  };
}

/**
 * Installs and updates accept only packages that declare their own title and
 * author (schemaVersion 2). waap never derives either from a registry, a
 * category or the plugin ID. Packages installed before the rule still load,
 * and release adoption may re-prepare exactly those installed bytes.
 */
export function assertPluginPackageDeclaresIdentity(packageManifest: PluginPackageManifest): void {
  if (packageManifest.schemaVersion < 2 || !packageManifest.author) {
    throw new Error(
      `${packageManifest.pluginId}@${packageManifest.version} does not declare its title and author. ` +
      `Plugin packages must use ${PLUGIN_PACKAGE_MANIFEST_FILE} schemaVersion 2 or later with "name" (the title) and "author".`
    );
  }
}

export function assertPluginPackageDeclaresRelationships(packageManifest: PluginPackageManifest): void {
  if (packageManifest.integrations === undefined) {
    throw new Error(`${packageManifest.pluginId}@${packageManifest.version} must declare dependencies and integrations in ${PLUGIN_PACKAGE_MANIFEST_FILE}. Use [] when there are none.`);
  }
}

export function assertRegistryRelationshipsMatchPackage(
  release: Pick<PluginPackageManifest, 'sdkVersion' | 'execution' | 'dependencies' | 'integrations' | 'memberSubscriptions' | 'aiTasks'
    | 'operationCatalogVersion' | 'operationPermissions'>,
  packageManifest: PluginPackageManifest
): void {
  compareJson('sdkVersion', release.sdkVersion, packageManifest.sdkVersion, 'Registry');
  compareJson('execution', release.execution, packageManifest.execution, 'Registry');
  compareJson('aiTasks', release.aiTasks ?? [], packageManifest.aiTasks ?? [], 'Registry');
  compareJson('memberSubscriptions', release.memberSubscriptions, packageManifest.memberSubscriptions, 'Registry');
  if (release.operationCatalogVersion === 1 || packageManifest.operationCatalogVersion === 1) {
    compareJson('operationCatalogVersion', release.operationCatalogVersion, packageManifest.operationCatalogVersion, 'Registry');
    compareJson('operationPermissions', release.operationPermissions, packageManifest.operationPermissions, 'Registry');
  }

  compareDependencies(release.dependencies, packageManifest.dependencies, 'Registry');
  compareJson('integrations', release.integrations, packageManifest.integrations, 'Registry');
}

export function isPackageCompatibleWithCore(packageManifest: Pick<PluginPackageManifest, 'coreApiRange'>): boolean {
  return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, packageManifest.coreApiRange);
}

export function extractBotPlugin(moduleValue: unknown): BotPlugin {
  const moduleObject = asRecord(moduleValue);
  let candidate = moduleObject?.default ?? moduleObject?.plugin ?? moduleValue;
  const commonJsExports = asRecord(candidate);
  // Native import wraps transpiled CommonJS exports in its own default export.
  if (!isBotPlugin(candidate) && commonJsExports?.__esModule === true) {
    candidate = commonJsExports.default ?? commonJsExports.plugin;
  }
  if (!isBotPlugin(candidate)) {
    throw new Error('Plugin entrypoint must export a BotPlugin as default, plugin, or module.exports.');
  }
  return candidate;
}

export function assertRuntimeManifestMatchesPackage(
  runtimeManifest: PluginManifest,
  packageManifest: PluginPackageManifest
): void {
  compareField('pluginId', runtimeManifest.pluginId, packageManifest.pluginId);
  if (runtimeManifest.name !== undefined) compareField('name', runtimeManifest.name, packageManifest.name);
  if (runtimeManifest.author !== undefined) compareJson('author', runtimeManifest.author, packageManifest.author ?? null);
  compareField('version', runtimeManifest.version, packageManifest.version);
  compareJson('execution', runtimeManifest.execution, packageManifest.execution);
  compareField('kind', runtimeManifest.kind, packageManifest.kind);
  compareField('messageNamespace', runtimeManifest.messageNamespace, packageManifest.messageNamespace);
  if (runtimeManifest.defaultMessages) {
    const { messageNamespace, pluginId } = runtimeManifest;
    if (messageNamespace !== pluginId && !messageNamespace.startsWith(pluginId + '.')) throw new Error('Plugin must own its message namespace.');
    for (const [key, value] of Object.entries(runtimeManifest.defaultMessages)) {
      if (!key.startsWith(messageNamespace + '.') || typeof value !== 'string') throw new Error(`Invalid source message in ${pluginId}: ${key}`);
    }
  }
  compareField('sdkVersion', runtimeManifest.sdkVersion ?? '', packageManifest.sdkVersion ?? '');
  compareField('coreApiRange', runtimeManifest.coreApiRange, packageManifest.coreApiRange);
  compareArray('commands', runtimeManifest.commands, packageManifest.commands);
  compareArray('eventSubscriptions', runtimeManifest.eventSubscriptions ?? [], packageManifest.eventSubscriptions);
  compareArray('requiredPermissions', runtimeManifest.requiredPermissions, packageManifest.requiredPermissions);
  compareJson('operationCatalogVersion', runtimeManifest.operationCatalogVersion, packageManifest.operationCatalogVersion);
  compareJson('operationPermissions', runtimeManifest.operationPermissions, packageManifest.operationPermissions);
  if (packageManifest.operationCatalogVersion === 1) {
    for (const operation of packageManifest.operationPermissions ?? []) {
      for (const key of [operation.titleKey, operation.descriptionKey]) {
        if (key && !runtimeManifest.defaultMessages[key]) throw new Error(`Operation ${operation.id} lacks localization for ${key}.`);
      }
    }
  }

  compareJson('roles', runtimeManifest.roles ?? [], packageManifest.roles);
  compareArray('requiredBotCapabilities', runtimeManifest.requiredBotCapabilities, packageManifest.requiredBotCapabilities);
  compareArray('dangerousActions', runtimeManifest.dangerousActions, packageManifest.dangerousActions);
  compareJson('queuePriority', runtimeManifest.queuePriority ?? null, packageManifest.queuePriority ?? null);
  compareArray('backgroundJobs', runtimeManifest.backgroundJobs, packageManifest.backgroundJobs);
  compareField(
    'backgroundJobAvailability',
    runtimeManifest.backgroundJobAvailability ?? 'enabled',
    packageManifest.backgroundJobAvailability
  );
  compareJson('cancellation', normalizeCancellationManifest(runtimeManifest.cancellation), packageManifest.cancellation);
  compareJson(
    'externalActions',
    normalizeExternalActionDeclarations(runtimeManifest.externalActions ?? []),
    normalizeExternalActionDeclarations(packageManifest.externalActions)
  );
  compareJson('workspaceCapabilities', runtimeManifest.workspaceCapabilities ?? [], packageManifest.workspaceCapabilities ?? []);
  compareJson('memberSubscriptions', runtimeManifest.memberSubscriptions, packageManifest.memberSubscriptions);
  compareJson('services', normalizeServiceDeclarations(runtimeManifest.services ?? []), normalizeServiceDeclarations(packageManifest.services));
  compareJson('workflowActions', (runtimeManifest.workflowActions ?? []).map((action) => workflowActionDeclarationSchema.parse(action)), packageManifest.workflowActions);
  compareDependencies(runtimeManifest.dependencies ?? [], packageManifest.dependencies);
  if (packageManifest.integrations !== undefined) {
    const problem = pluginRelationshipProblem(packageManifest.pluginId, runtimeManifest);
    if (problem) throw new Error(`Runtime plugin manifest: ${problem}`);
  }
  compareJson('integrations', runtimeManifest.integrations, packageManifest.integrations);
  compareJson('crewCollection', runtimeManifest.crewCollection, packageManifest.crewCollection);
  compareJson('databases', runtimeManifest.databases ?? [], packageManifest.databases);
  compareJson('ownedData', runtimeManifest.ownedData ?? [], packageManifest.ownedData);
  compareField('dataVersion', runtimeManifest.dataVersion ?? '', packageManifest.dataVersion ?? '');
  compareJson('aiTasks', runtimeManifest.aiTasks ?? [], packageManifest.aiTasks ?? []);
  compareJson('unitClock', runtimeManifest.unitClock ?? null, packageManifest.unitClock ?? null);
  compareJson('consoleOperations', runtimeManifest.consoleOperations ?? [], packageManifest.consoleOperations);
  compareJson('configuration', runtimeManifest.configuration ? pluginConfigurationMetadataSchema.parse(runtimeManifest.configuration) : null, packageManifest.configuration ?? null);
  compareJson('assistant', runtimeManifest.assistant ?? null, packageManifest.assistant ?? null);
  compareJson('help', runtimeManifest.help ?? null, packageManifest.help ?? null);
}

export function normalizePluginDependency(dependency: PluginDependency): Required<PluginDependency> {
  return {
    pluginId: dependency.pluginId,
    versionRange: dependency.versionRange,
    optional: dependency.optional ?? false,
    feature: dependency.feature
  };
}

function normalizeServiceDeclarations(
  services: NonNullable<PluginManifest['services']> | PluginPackageManifest['services']
) {
  return [...services].sort((left, right) => left.serviceId.localeCompare(right.serviceId)).map((service) => ({
    serviceId: service.serviceId,
    description: service.description,
    methods: [...service.methods].sort((left, right) => left.name.localeCompare(right.name)).map((method) => ({
      name: method.name,
      access: method.access,
      assistantRead: method.assistantRead ? {
        ...method.assistantRead, availability: method.availability ?? 'enabled'
      } : undefined,
      description: method.description,
      requiredPermissions: method.requiredPermissions ?? [],
      timeoutMs: method.timeoutMs
    })),
    textVariableSets: service.textVariableSets?.length ? service.textVariableSets : undefined
  }));
}

function normalizeExternalActionDeclarations(
  actions: NonNullable<PluginManifest['externalActions']> | PluginPackageManifest['externalActions']
) {
  return actions.map((action) => ({
    actionId: action.actionId,
    access: action.access,
    binding: action.binding,
    description: action.description,
    timeoutMs: action.timeoutMs
  }));
}

function compareField(field: string, runtimeValue: string | PluginKind, packageValue: string | PluginKind): void {
  if (runtimeValue !== packageValue) {
    throw new Error(`Runtime plugin manifest ${field} does not match package manifest.`);
  }
}

function compareArray(field: string, runtimeValue: string[], packageValue: string[]): void {
  if (JSON.stringify(runtimeValue) !== JSON.stringify(packageValue)) {
    throw new Error(`Runtime plugin manifest ${field} does not match package manifest.`);
  }
}

function compareDependencies(runtimeValue: PluginDependency[], packageValue: PluginDependency[], source = 'Runtime plugin'): void {
  const normalizedRuntime = runtimeValue.map(normalizePluginDependency);
  const normalizedPackage = packageValue.map(normalizePluginDependency);
  if (JSON.stringify(normalizedRuntime) !== JSON.stringify(normalizedPackage)) {
    throw new Error(`${source} manifest dependencies do not match package manifest.`);
  }
}

function compareJson(field: string, runtimeValue: unknown, packageValue: unknown, source = 'Runtime plugin'): void {
  // PostgreSQL JSONB reorders object keys. Compare JSON values, retaining array
  // order and the existing omission of undefined optional metadata fields.
  const runtimeJson = JSON.stringify(runtimeValue);
  const packageJson = JSON.stringify(packageValue);
  const matches = runtimeJson === packageJson || (runtimeJson !== undefined && packageJson !== undefined &&
    isDeepStrictEqual(JSON.parse(runtimeJson), JSON.parse(packageJson)));
  if (!matches) {
    throw new Error(`${source} manifest ${field} does not match package manifest.`);
  }
}

function normalizeCancellationManifest(cancellation: PluginCancellationManifest): PluginCancellationManifest {
  return {
    workflows: cancellation.workflows.map((workflow): PluginCancellationWorkflow => ({
      id: workflow.id,
      description: workflow.description,
      mode: workflow.mode,
      binding: workflow.binding,
      commands: workflow.commands ?? [],
      cancellableStates: workflow.cancellableStates ?? [],
      terminalStates: workflow.terminalStates ?? [],
      effects: workflow.effects ?? [],
      ...(workflow.auditAction ? { auditAction: workflow.auditAction } : {}),
      ...(workflow.notCancellableReason ? { notCancellableReason: workflow.notCancellableReason } : {})
    }))
  };
}

function isBotPlugin(value: unknown): value is BotPlugin {
  const record = asRecord(value);
  return Boolean(record?.manifest);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Generic host endpoints a declared panel may use besides its own operations, each naming no plugin: the workflow
 * action catalog behind console-view `workflow` fields (Core API 0.3.49) and the chat archive's history fetch, a
 * confirmed host action with its own audit and permission (Core API 0.3.50).
 */
export const GENERIC_PANEL_HOST_ENDPOINTS: ReadonlySet<string> = new Set([
  '/api/v1/operator-console/workflow-actions',
  '/api/v1/operator-console/actions/chatArchive.replayNow'
]);

/**
 * A declared panel may only use the plugin's own builder namespace (or a generic builder) and
 * the plugin's own declared console operations on the shared route; its state operation reads.
 */
export function pluginPanelProblems(
  manifest: { pluginId: string; consoleOperations: ReadonlyArray<{ operationId: string; access: string }> },
  panel: { builderId: string; stateOperation: string; builderEndpoints: Record<string, string> }
): string[] {
  const problems: string[] = [];
  if (!panel.builderId.startsWith(`${manifest.pluginId}.`) && !panel.builderId.startsWith('generic.')) {
    problems.push(`Panel builder ${panel.builderId} is outside ${manifest.pluginId} and the generic builders`);
  }
  const operations = new Map(manifest.consoleOperations.map((operation) => [operation.operationId, operation.access]));
  if (operations.get(`${manifest.pluginId}.${panel.stateOperation}`) !== 'read') {
    problems.push(`Panel state operation ${panel.stateOperation} is not a declared read operation`);
  }
  const prefix = `/api/v1/plugins/${manifest.pluginId}/:unitId/operations/`;
  for (const [name, endpoint] of Object.entries(panel.builderEndpoints)) {
    if (GENERIC_PANEL_HOST_ENDPOINTS.has(endpoint)) continue;
    const match = endpoint.startsWith(prefix) ? /^([A-Za-z][A-Za-z0-9_-]*)(\?[A-Za-z0-9_]+=:[A-Za-z0-9_]+(&[A-Za-z0-9_]+=:[A-Za-z0-9_]+)*)?$/.exec(endpoint.slice(prefix.length)) : null;
    if (!match || !operations.has(`${manifest.pluginId}.${match[1]}`)) {
      problems.push(`Panel endpoint ${name} must call a declared operation of ${manifest.pluginId} on the shared route`);
    }
  }
  if (!panel.builderEndpoints.state) problems.push('Panel endpoints must include state');
  return problems;
}
