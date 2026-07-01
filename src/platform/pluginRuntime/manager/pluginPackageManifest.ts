import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BotPlugin } from '../types';
import type { PluginAssistantMetadata, PluginDatabaseManifest, PluginDependency, PluginKind, PluginManifest } from '../manifest';
import { PLUGIN_EVENT_SUBSCRIPTIONS } from '../manifest';
import { isSemver, isSemverRange, satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { pluginOperatorConsoleMetadataSchema } from './pluginOperatorConsoleMetadata';

export const PLUGIN_PACKAGE_MANIFEST_FILE = 'wa-plugin.json';
export const MAX_PLUGIN_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

export const pluginIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/, 'Invalid plugin id');

export const messageNamespaceSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/, 'Invalid message namespace');

export const semverSchema = z.string().refine(isSemver, 'Invalid semver version');
export const semverRangeSchema = z.string().refine(isSemverRange, 'Invalid semver range');

export const pluginDependencySchema = z.object({
  pluginId: pluginIdSchema,
  versionRange: semverRangeSchema,
  optional: z.boolean().optional().default(false)
});

export const pluginAssistantWorkflowSchema = z.object({
  intent: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  commands: z.array(z.string().min(1)).min(1)
});

export const pluginAssistantMetadataSchema: z.ZodType<PluginAssistantMetadata> = z.object({
  summary: z.string().min(1).max(1000),
  useCases: z.array(z.string().min(1).max(1000)).optional(),
  prerequisites: z.array(z.string().min(1).max(1000)).optional(),
  limitations: z.array(z.string().min(1).max(1000)).optional(),
  workflows: z.array(pluginAssistantWorkflowSchema).optional()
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
  scope: z.literal('botProfile'),
  migrations: pluginEntrypointSchema
});

export const pluginPackageManifestSchema = z.object({
  schemaVersion: z.literal(1),
  pluginId: pluginIdSchema,
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  kind: z.literal('managed_group'),
  version: semverSchema,
  coreApiRange: semverRangeSchema,
  entrypoint: pluginEntrypointSchema,
  messageNamespace: messageNamespaceSchema,
  descriptionKey: z.string().min(1),
  commands: z.array(z.string().regex(/^\/[a-z][a-z0-9_-]*(?:\s+[a-z][a-z0-9_-]*)*$/)).default([]),
  eventSubscriptions: z.array(z.enum(PLUGIN_EVENT_SUBSCRIPTIONS)).default([]),
  requiredPermissions: z.array(z.string().min(1)).default([]),
  requiredBotCapabilities: z.array(z.string().min(1)).default([]),
  dangerousActions: z.array(z.string().min(1)).default([]),
  backgroundJobs: z.array(z.string().min(1)).default([]),
  dependencies: z.array(pluginDependencySchema).default([]),
  databases: z.array(pluginDatabaseManifestSchema).default([]),
  dataVersion: z.string().min(1).optional(),
  assistant: pluginAssistantMetadataSchema.optional(),
  operatorConsole: pluginOperatorConsoleMetadataSchema.default({
    configPaths: [],
    controls: [],
    pages: [],
    internalConfigPaths: []
  })
}).superRefine((manifest, ctx) => {
  if (manifest.commands.length === 0 && manifest.eventSubscriptions.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Plugin package must declare at least one command or event subscription',
      path: ['commands']
    });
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
});

export type PluginPackageManifest = z.infer<typeof pluginPackageManifestSchema>;
export type PluginPackageManifestInput = z.input<typeof pluginPackageManifestSchema>;

export async function readPluginPackageManifest(
  packageDir: string,
  options: { maxBytes?: number | undefined } = {}
): Promise<PluginPackageManifest> {
  const manifestPath = path.join(packageDir, PLUGIN_PACKAGE_MANIFEST_FILE);
  const stat = await lstat(manifestPath);
  if (!stat.isFile()) {
    throw new Error(`${PLUGIN_PACKAGE_MANIFEST_FILE} must be a file.`);
  }
  const maxBytes = options.maxBytes ?? MAX_PLUGIN_PACKAGE_MANIFEST_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`${PLUGIN_PACKAGE_MANIFEST_FILE} exceeds ${maxBytes} bytes.`);
  }
  return pluginPackageManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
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
    version: packageManifest.version,
    coreApiRange: packageManifest.coreApiRange,
    messageNamespace: packageManifest.messageNamespace,
    descriptionKey: packageManifest.descriptionKey,
    commands: packageManifest.commands,
    eventSubscriptions: packageManifest.eventSubscriptions,
    requiredPermissions: packageManifest.requiredPermissions,
    requiredBotCapabilities: packageManifest.requiredBotCapabilities,
    dangerousActions: packageManifest.dangerousActions,
    backgroundJobs: packageManifest.backgroundJobs,
    dependencies: packageManifest.dependencies,
    databases: packageManifest.databases,
    dataVersion: packageManifest.dataVersion,
    assistant: packageManifest.assistant,
    operatorConsole: packageManifest.operatorConsole
  };
}

export function isPackageCompatibleWithCore(packageManifest: Pick<PluginPackageManifest, 'coreApiRange'>): boolean {
  return satisfiesSemverRange(PLUGIN_CORE_API_VERSION, packageManifest.coreApiRange);
}

export function extractBotPlugin(moduleValue: unknown): BotPlugin {
  const moduleObject = asRecord(moduleValue);
  const candidate = moduleObject?.default ?? moduleObject?.plugin ?? moduleValue;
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
  compareField('version', runtimeManifest.version, packageManifest.version);
  compareField('kind', runtimeManifest.kind, packageManifest.kind);
  compareField('messageNamespace', runtimeManifest.messageNamespace, packageManifest.messageNamespace);
  compareField('coreApiRange', runtimeManifest.coreApiRange, packageManifest.coreApiRange);
  compareArray('commands', runtimeManifest.commands, packageManifest.commands);
  compareArray('eventSubscriptions', runtimeManifest.eventSubscriptions ?? [], packageManifest.eventSubscriptions);
  compareArray('requiredPermissions', runtimeManifest.requiredPermissions, packageManifest.requiredPermissions);
  compareArray('requiredBotCapabilities', runtimeManifest.requiredBotCapabilities, packageManifest.requiredBotCapabilities);
  compareArray('dangerousActions', runtimeManifest.dangerousActions, packageManifest.dangerousActions);
  compareArray('backgroundJobs', runtimeManifest.backgroundJobs, packageManifest.backgroundJobs);
  compareDependencies(runtimeManifest.dependencies ?? [], packageManifest.dependencies);
  compareJson('databases', runtimeManifest.databases ?? [], packageManifest.databases);
  compareField('dataVersion', runtimeManifest.dataVersion ?? '', packageManifest.dataVersion ?? '');
  compareJson('assistant', runtimeManifest.assistant ?? null, packageManifest.assistant ?? null);
}

export function normalizePluginDependency(dependency: PluginDependency): Required<PluginDependency> {
  return {
    pluginId: dependency.pluginId,
    versionRange: dependency.versionRange,
    optional: dependency.optional ?? false
  };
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

function compareDependencies(runtimeValue: PluginDependency[], packageValue: PluginDependency[]): void {
  const normalizedRuntime = runtimeValue.map(normalizePluginDependency);
  const normalizedPackage = packageValue.map(normalizePluginDependency);
  if (JSON.stringify(normalizedRuntime) !== JSON.stringify(normalizedPackage)) {
    throw new Error('Runtime plugin manifest dependencies do not match package manifest.');
  }
}

function compareJson(field: string, runtimeValue: unknown, packageValue: unknown): void {
  if (JSON.stringify(runtimeValue) !== JSON.stringify(packageValue)) {
    throw new Error(`Runtime plugin manifest ${field} does not match package manifest.`);
  }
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
