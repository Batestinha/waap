import { historicalListing } from './historicalListing';
import { executionSchema, validateExecution } from '../../../../packages/plugin-sdk/src/execution';
import { workspaceCapabilitySchema } from '../../../../packages/plugin-sdk/src/workspace-capabilities';
import { PLUGIN_HOST_CONTRACT_PATTERN } from '../manifest';
import { pluginAiTasksSchema, validatePluginAiTasks } from '../../../../packages/plugin-sdk/src/ai';
import { memberSubscriptionSchema, validateMemberSubscriptions } from '../../../../packages/plugin-sdk/src/member-subscriptions';
import { pluginConsoleOperationDeclarationSchema, validatePluginConsoleOperations } from '../../../../packages/plugin-sdk/src/console-operations';
import { unitClockMetadataSchema } from '../../governance/scopes/unitClock';
import { pluginConfigurationMetadataSchema, validatePluginConfigurationMetadata } from '../../../../packages/plugin-sdk/src/configuration';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { workflowActionDeclarationSchema } from '../../workflows/contracts';
import {
  pluginDependencySchema,
  pluginIntegrationSchema,
  pluginCancellationManifestSchema,
  pluginDatabaseManifestSchema,
  pluginOwnedDataDeclarationSchema,
  pluginRoleDeclarationSchema,
  pluginOperationPermissionsSchema,
  pluginExternalActionDeclarationSchema,
  pluginServiceDeclarationSchema,
  pluginHelpMetadataSchema,
  pluginIdSchema,
  semverRangeSchema,
  semverSchema
} from './pluginPackageManifest';
import { pluginOperatorConsoleMetadataSchema } from './pluginOperatorConsoleMetadata';
import { minimumSdkVersion } from './pluginSdkFloor';
import { compareSemver, satisfiesSemverRange } from '../semver';
import { PLUGIN_CORE_API_VERSION } from '../coreApiVersion';
import { PLUGIN_BACKGROUND_JOB_AVAILABILITY, pluginIdentityProblem, pluginRelationshipProblem } from '../manifest';

export const pluginSourceKindSchema = z.preprocess(value => value === 'signed_bundle' ? 'archive' : value,
  z.enum(['directory', 'archive', 'npm', 'git']));
export type PluginSourceKind = z.infer<typeof pluginSourceKindSchema>;

export const pluginTrustSchema = z.enum(['official', 'verified', 'local-dev', 'unsafe']);
export type RegistryPluginTrust = z.infer<typeof pluginTrustSchema>;

export const registrySourceSchema = z.object({
  kind: pluginSourceKindSchema,
  uri: z.string().min(1),
  packageName: z.string().min(1).optional(),
  ref: z.string().min(1).optional()
});

const listingSchema = z.object({
  version: semverSchema,
  sdkVersion: semverSchema.optional(),
  coreApiRange: semverRangeSchema,
  dataVersion: z.string().min(1).optional(),
  aiTasks: pluginAiTasksSchema.optional(),
  unitClock: unitClockMetadataSchema.optional(),
  execution: executionSchema.optional(),
  crewCollection: z.boolean().optional(),
  configuration: pluginConfigurationMetadataSchema.optional(),
  consoleOperations: z.array(pluginConsoleOperationDeclarationSchema).optional(),
  source: registrySourceSchema,
  checksumSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  commands: z.array(z.string().min(1)).default([]),
  eventSubscriptions: z.array(z.string().min(1)).default([]),
  requiredPermissions: z.array(z.string().min(1)).default([]),
  roles: z.array(pluginRoleDeclarationSchema).default([]),
  // Older registries parse role objects strictly, but ignore unknown version-level properties.
  humanOnlyRoles: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).optional(),
  operationCatalogVersion: z.literal(1).optional(),
  operationPermissions: pluginOperationPermissionsSchema.optional(),
  requiredBotCapabilities: z.array(z.string().min(1)).default([]),
  dangerousActions: z.array(z.string().min(1)).default([]),
  backgroundJobs: z.array(z.string().min(1)).default([]),
  backgroundJobAvailability: z.enum(PLUGIN_BACKGROUND_JOB_AVAILABILITY).default('enabled'),
  cancellation: pluginCancellationManifestSchema,
  externalActions: z.array(pluginExternalActionDeclarationSchema).default([]),
  workspaceCapabilities: z.array(workspaceCapabilitySchema).optional(),
  memberSubscriptions: z.array(memberSubscriptionSchema).optional(),
  services: z.array(pluginServiceDeclarationSchema).default([]),
  // Core API 0.3.47: host contracts the plugin fulfils (neutral host; see hostContracts.ts).
  hostContracts: z.array(z.object({ contract: z.string().regex(PLUGIN_HOST_CONTRACT_PATTERN), serviceId: z.string().optional(),
    priority: z.number().int().min(-100).max(100).optional() })).default([]),
  workflowActions: z.array(workflowActionDeclarationSchema).optional(),
  dependencies: z.array(pluginDependencySchema).optional(),
  integrations: z.array(pluginIntegrationSchema).optional(),
  databases: z.array(pluginDatabaseManifestSchema).default([]),
  ownedData: z.array(pluginOwnedDataDeclarationSchema).default([]),
  help: pluginHelpMetadataSchema.optional(),
  operatorConsole: pluginOperatorConsoleMetadataSchema.optional()
}).superRefine((version, ctx) => {
  try { validateExecution(version); } catch (error) { ctx.addIssue({ code: 'custom', path: ['execution'], message: String(error) }); }
  if (version.humanOnlyRoles?.some(key => !version.roles.some(role => role.key === key))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['humanOnlyRoles'], message: 'Choose a role declared by this plugin version.' });
  }
  if (version.integrations !== undefined && version.dependencies === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dependencies'], message: 'Declare dependencies explicitly, using [] when there are none.' });
  }
  if (version.source.kind === 'archive' && !version.checksumSha256) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['checksumSha256'],
      message: 'Archive packages require a SHA-256 checksum' });
  }
  if (version.backgroundJobAvailability === 'installed') {
    if (version.backgroundJobs.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Installed-available background jobs require at least one declared job',
        path: ['backgroundJobAvailability']
      });
    }
    if (!version.eventSubscriptions.includes('plugin.job')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Installed-available background jobs require a plugin.job subscription',
        path: ['backgroundJobAvailability']
      });
    }
  }
  for (const [topicIndex, topic] of (version.help?.topics ?? []).entries()) {
    for (const [commandIndex, command] of (topic.commands ?? []).entries()) {
      if (!version.commands.includes(command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Help topic references undeclared command ${command}`,
          path: ['help', 'topics', topicIndex, 'commands', commandIndex]
        });
      }
    }
  }
}).transform(({ humanOnlyRoles, ...version }) => ({
  ...version, dependencies: version.dependencies ?? [],
  roles: humanOnlyRoles?.length ? version.roles.map(role => humanOnlyRoles.includes(role.key) ? { ...role, humanOnly: true } : role) : version.roles
}));

export const registryPluginVersionSchema = z.preprocess(historicalListing, listingSchema);

export const registryPluginSchema = z.object({
  pluginId: pluginIdSchema,
  supersededBy: pluginIdSchema.optional(),
  name: z.string().min(1),
  description: z.string().min(1),
  // The registry republishes the title and author each plugin declares in its
  // wa-plugin.json, so listings of plugins that aren't installed yet show them too.
  author: z.object({
    name: z.string(),
    url: z.string().optional()
  }).strict(),
  trust: pluginTrustSchema,
  category: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
  homepageUrl: z.string().url().optional(),
  docsUrl: z.string().url().optional(),
  changelogUrl: z.string().url().optional(),
  supportUrl: z.string().url().optional(),
  license: z.string().min(1).optional(),
  iconUrl: z.string().url().optional(),
  screenshots: z.array(z.string().url()).optional(),
  privacyNotes: z.string().min(1).optional(),
  dataStored: z.array(z.string().min(1)).optional(),
  networkAccess: z.array(z.string().min(1)).optional(),
  configUiSchema: z.unknown().optional(),
  versions: z.array(registryPluginVersionSchema).min(1)
}).superRefine((plugin, ctx) => {
  const identityProblem = pluginIdentityProblem(plugin.pluginId, plugin);
  if (identityProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [identityProblem.field], message: identityProblem.message });
  for (const [index, version] of plugin.versions.entries()) {
    const relationshipProblem = pluginRelationshipProblem(plugin.pluginId, version);
    if (relationshipProblem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['versions', index], message: relationshipProblem });
    try { validatePluginAiTasks(version.aiTasks, plugin.pluginId, version.coreApiRange); } catch (error) { ctx.addIssue({ code: 'custom', path: ['versions', index, 'aiTasks'], message: String(error) }); }
    try { validateMemberSubscriptions({ pluginId: plugin.pluginId, ...version }); } catch (error) { ctx.addIssue({ code: 'custom', path: ['versions', index, 'memberSubscriptions'], message: String(error) }); }
    try { validatePluginConsoleOperations({ pluginId: plugin.pluginId, ...version }); } catch (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['versions', index, 'consoleOperations'], message: error instanceof Error ? error.message : String(error) });
    }
    try { validatePluginConfigurationMetadata({ pluginId: plugin.pluginId, ...version }); } catch (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['versions', index, 'configuration'],
        message: error instanceof Error ? error.message : String(error) });
    }
  }
});

export const pluginRegistryIndexSchema = z.object({
  schemaVersion: z.literal(1),
  registryName: z.string().min(1),
  generatedAt: z.string().datetime(),
  plugins: z.array(registryPluginSchema)
}).superRefine((index, ctx) => {
  const ids = new Map(index.plugins.map(plugin => [plugin.pluginId, plugin]));
  for (const [i, plugin] of index.plugins.entries()) {
    if (plugin.supersededBy && (!ids.has(plugin.supersededBy) || ids.get(plugin.supersededBy)?.supersededBy)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['plugins', i, 'supersededBy'],
        message: 'A replacement must name a current plugin in this registry.' });
    }
  }
});

export type PluginRegistryIndex = z.infer<typeof pluginRegistryIndexSchema>;
export type RegistryPluginVersion = z.infer<typeof registryPluginVersionSchema>;
export type RegistryPluginEntry = z.infer<typeof registryPluginSchema>;

export interface RegistryVersionSelection {
  registry: PluginRegistryIndex;
  plugin: RegistryPluginEntry;
  version: RegistryPluginVersion;
  compatible: boolean;
}

export interface RegistryIndexLoaderOptions {
  fetchImpl?: typeof fetch | undefined;
  /** Told about each entry left out because this host cannot read it. */
  onSkipped?: ((entry: SkippedRegistryEntry) => void) | undefined;
}

export async function loadPluginRegistryIndex(
  source: string,
  options: RegistryIndexLoaderOptions = {}
): Promise<PluginRegistryIndex> {
  const raw = source.startsWith('https://') || source.startsWith('http://')
    ? await readHttpRegistryIndex(source, options.fetchImpl ?? fetch)
    : await readFile(localRegistryPath(source), 'utf8');
  return parsePluginRegistryIndex(JSON.parse(raw), options.onSkipped);
}

export interface SkippedRegistryEntry {
  pluginId: string;
  /** Absent when the whole plugin entry was unusable. */
  version?: string | undefined;
  reason: string;
}

/**
 * Parses a registry index, skipping the entries this host cannot read instead of failing the whole index. A
 * version published for a newer Core API may use declarations this host's schema rejects (a 0.3.46 host and a role
 * with `administrator`, 12-01); that one version is left out, and the rest of the store keeps working. Plugins with no
 * readable version, and replacements naming a skipped plugin, are left out the same way.
 */
export function parsePluginRegistryIndex(
  input: unknown,
  onSkipped?: ((entry: SkippedRegistryEntry) => void) | undefined
): PluginRegistryIndex {
  const strict = pluginRegistryIndexSchema.safeParse(input);
  if (strict.success) return strict.data;
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const plugins: unknown[] = [];
  for (const raw of Array.isArray(record.plugins) ? record.plugins : []) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const pluginId = typeof entry.pluginId === 'string' ? entry.pluginId : '(unknown)';
    const versions = (Array.isArray(entry.versions) ? entry.versions : []).filter((version) => {
      const candidate = registryPluginSchema.safeParse({ ...entry, supersededBy: undefined, versions: [version] });
      if (candidate.success) return true;
      const label = version && typeof version === 'object' && typeof (version as { version?: unknown }).version === 'string'
        ? (version as { version: string }).version : undefined;
      onSkipped?.({ pluginId, version: label, reason: issueSummary(candidate.error) });
      return false;
    });
    if (!versions.length) {
      onSkipped?.({ pluginId, reason: 'no readable version' });
      continue;
    }
    plugins.push({ ...entry, versions });
  }
  const readable = new Set(plugins.map((entry) => (entry as { pluginId: string }).pluginId));
  const kept = plugins.filter((entry) => {
    const target = (entry as { supersededBy?: unknown }).supersededBy;
    if (typeof target !== 'string' || readable.has(target)) return true;
    onSkipped?.({ pluginId: (entry as { pluginId: string }).pluginId, reason: `replacement ${target} is not readable` });
    return false;
  });
  // Index-level problems (schema version, name, date, replacement chains) still fail the index as before.
  return pluginRegistryIndexSchema.parse({ ...record, plugins: kept });
}

function issueSummary(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || '(entry)'}: ${issue.message}` : 'invalid';
}

export async function loadPluginRegistryIndexes(
  sources: string[],
  options: RegistryIndexLoaderOptions = {}
): Promise<PluginRegistryIndex[]> {
  const indexes: PluginRegistryIndex[] = [];
  for (const source of sources) {
    if (!source.trim()) {
      continue;
    }
    indexes.push(await loadPluginRegistryIndex(source.trim(), options));
  }
  return indexes;
}

export function selectCompatibleRegistryVersion(
  indexes: PluginRegistryIndex[],
  pluginId: string,
  requestedVersion?: string | undefined
): RegistryVersionSelection | undefined {
  const candidates = registryVersions(indexes, pluginId)
    .filter((candidate) => !requestedVersion || candidate.version.version === requestedVersion)
    .sort((left, right) => compareSemver(right.version.version, left.version.version));
  return candidates.find((candidate) => candidate.compatible) ?? candidates[0];
}

export function registryVersions(
  indexes: PluginRegistryIndex[],
  pluginId?: string | undefined
): RegistryVersionSelection[] {
  const selections: RegistryVersionSelection[] = [];
  for (const registry of indexes) {
    for (const plugin of registry.plugins) {
      if (pluginId && plugin.pluginId !== pluginId) {
        continue;
      }
      for (const version of plugin.versions) {
        selections.push({
          registry,
          plugin,
          version,
          compatible: Boolean(version.sdkVersion && compareSemver(version.sdkVersion, minimumSdkVersion) >= 0) && satisfiesSemverRange(PLUGIN_CORE_API_VERSION, version.coreApiRange)
        });
      }
    }
  }
  return selections.sort((left, right) =>
    left.plugin.pluginId.localeCompare(right.plugin.pluginId) ||
    compareSemver(right.version.version, left.version.version)
  );
}

function localRegistryPath(source: string): string {
  return source.startsWith('file://') ? fileURLToPath(source) : source;
}

async function readHttpRegistryIndex(source: string, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(source);
  if (!response.ok) {
    throw new Error(`Registry index request failed for ${source}: ${response.status} ${response.statusText}`);
  }
  return response.text();
}
