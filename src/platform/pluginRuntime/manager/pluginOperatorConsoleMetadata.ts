import { communityDirectorySchema, consolePanelPurposeSchema, chatPanelSchema, chatComposerToolSchema, chatSettingsSectionSchema, consoleExtensionSchema, consoleExtensionId, operatorConsoleQueueSchema, operatorConsoleRelationshipSchema } from '../../../../packages/plugin-sdk/src/console-extensions';
import { z } from 'zod';
import { WHATSAPP_TEXT_SURFACE_IDS } from '../../../../packages/plugin-sdk/src/text-surfaces';
import { INTEGRATION_TEXT_SET_ID_PATTERN } from '../../../../packages/plugin-sdk/src/integration-text';
import { PLUGIN_REQUIRES_LIMIT } from '../../../../packages/plugin-sdk/src/plugin-requires';

const metadataPluginIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/, 'Invalid plugin id');

export const pluginConfigPathSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/, 'Invalid plugin config path');

const schemaEnumOptionSchema = z.object({
  value: z.string(),
  label: z.string().min(1)
}).strict();

type OperatorConsoleSchemaType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'enum' | 'secret';
type OperatorConsoleSchemaFormat = 'url' | 'path' | 'phone' | 'json' | 'token' | 'timezone';
type OperatorConsoleSchemaUnit = 'port' | 'milliseconds' | 'seconds' | 'minutes' | 'days' | 'bytes' | 'items';

export interface OperatorConsoleSchemaMetadata {
  type: OperatorConsoleSchemaType;
  enum?: Array<z.infer<typeof schemaEnumOptionSchema>> | undefined;
  format?: OperatorConsoleSchemaFormat | undefined;
  unit?: OperatorConsoleSchemaUnit | undefined;
  min?: number | undefined;
  max?: number | undefined;
  required?: boolean | undefined;
  properties?: Record<string, OperatorConsoleSchemaMetadata> | undefined;
  items?: OperatorConsoleSchemaMetadata | undefined;
}

export interface OperatorConsoleDynamicOptionsHint {
  source: 'command-inventory' | 'command-families' | 'workspace-capabilities';
  filter?: {
    newcomerGuideEligible?: boolean | undefined;
    includeDangerous?: boolean | undefined;
  } | undefined;
}

export const operatorConsoleSchemaMetadataSchema: z.ZodType<OperatorConsoleSchemaMetadata> = z.lazy(() =>
  z.object({
    type: z.enum(['string', 'number', 'boolean', 'array', 'object', 'enum', 'secret']),
    enum: z.array(schemaEnumOptionSchema).optional(),
    format: z.enum(['url', 'path', 'phone', 'json', 'token', 'timezone']).optional(),
    unit: z.enum(['port', 'milliseconds', 'seconds', 'minutes', 'days', 'bytes', 'items']).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    required: z.boolean().optional(),
    properties: z.record(z.string(), operatorConsoleSchemaMetadataSchema).optional(),
    items: operatorConsoleSchemaMetadataSchema.optional()
  }).strict().superRefine((schema, ctx) => {
    if (schema.type === 'enum' && !schema.enum?.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enum controls must declare options', path: ['enum'] });
    }
    if (
      ['port', 'milliseconds', 'seconds', 'minutes', 'days', 'bytes'].includes(String(schema.unit)) &&
      (schema.min === undefined || schema.max === undefined)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Numeric unit controls must declare min and max' });
    }
  })
);

const operatorConsoleDynamicOptionsHintSchema: z.ZodType<OperatorConsoleDynamicOptionsHint> = z.object({
  source: z.enum(['command-inventory', 'command-families', 'workspace-capabilities']),
  filter: z.object({
    newcomerGuideEligible: z.boolean().optional(),
    includeDangerous: z.boolean().optional()
  }).strict().optional()
}).strict();

const templateVariableSchema = z.object({
  token: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  label: z.string().min(1),
  sampleValue: z.string().optional(),
  description: z.string().optional(),
  valueType: z.enum(['text', 'number', 'boolean', 'enum']).optional(),
  optional: z.boolean().optional(),
  options: z.array(schemaEnumOptionSchema).optional(),
  unit: z.string().optional(),
  conditionSampleValue: z.union([z.string(), z.number().finite(), z.boolean()]).optional()
}).strict();

const operatorConsoleUiHintSchema = z.object({
  settingsPath: z.string().regex(/^\/(?!\/)[A-Za-z0-9/_:.-]+$/).optional(),
  textDefinitions: z.array(z.object({ key: z.string(), label: z.string(), topic: z.string(), destination: z.string(), order: z.number(), variables: z.array(z.string()), placement: z.object({ sectionId: z.string().min(1), controlId: z.string().optional(), slotId: z.string().optional(), groupId: z.string().min(1), groupLabel: z.string().min(1) }).strict().optional() }).strict()).optional(),
  builderTextSlots: z.array(z.string().min(1)).optional(),
  widget: z.enum([
    'toggle',
    'text',
    'secret',
    'url',
    'port',
    'path',
    'tags',
    'select',
    'segmented',
    'number',
    'duration',
    'json',
    'builder',
    'localized-text',
    'entity-picker',
    'action'
  ]),
  label: z.string().min(1).optional(),
  helpText: z.string().min(1),
  placeholder: z.string().min(1).optional(),
  affectedService: z.string().min(1).optional(),
  options: z.array(schemaEnumOptionSchema).optional(),
  builderId: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[0-9]+$/).optional(),
  builderEndpoints: z.record(z.string().min(1), z.string().min(1)).optional(),
  hideWhenBuilderMounted: z.boolean().optional(),
  dynamicOptions: operatorConsoleDynamicOptionsHintSchema.optional(),
  defaultSource: z.literal('community-announcement-group').optional(),
  templateVariables: z.array(templateVariableSchema).min(1).optional(),
  templateDialect: z.enum(['token-substitution-v1', 'conditional-presence-v1', 'conditional-values-v2']).optional(),
  templateActivation: z.enum(['always', 'when-used', 'when-condition-used']).optional(),
  templateConditionVariables: z.array(templateVariableSchema).min(1).optional(),
  templateDefaultFragment: z.boolean().optional(),
  builderTemplateDialect: z.literal('conditional-values-v2').optional(),
  builderTemplateMentions: z.object({
    people: z.boolean().optional(), groups: z.boolean().optional(), all: z.boolean().optional(),
    targets: z.array(z.object({ id: z.string().min(1), label: z.string().min(1), description: z.string().optional() }).strict()).optional()
  }).strict().optional(),
  templateMentions: z.object({
    people: z.boolean().optional(), groups: z.boolean().optional(), all: z.boolean().optional(),
    targets: z.array(z.object({ id: z.string().min(1), label: z.string().min(1), description: z.string().optional() }).strict()).optional()
  }).strict().optional(),
  templateEmptyResult: z.enum(['reject', 'suppress']).optional(),
  multiline: z.boolean().optional(),
  /** Core API 0.3.73: where the text goes in WhatsApp (text-surfaces.ts); the builders count the rendered text against its limit. */
  textSurface: z.enum(WHATSAPP_TEXT_SURFACE_IDS).optional(),
  /** Core API 0.3.73: other plugins' text variable sets the text offers (integration-text.ts). */
  templateIntegrationSets: z.array(z.string().regex(INTEGRATION_TEXT_SET_ID_PATTERN)).min(1).max(8).optional(),
  /** Core API 0.3.103: other plugins this setting works with (plugin-requires.ts). */
  requires: z.array(z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/)).min(1).max(PLUGIN_REQUIRES_LIMIT)
    .refine(ids => new Set(ids).size === ids.length, 'requires names a plugin twice').optional()
}).strict();

const operatorConsoleNavIconSchema = z.enum(['home', 'runtime', 'whatsapp', 'bot', 'database', 'plugins', 'developer']);

const operatorConsoleNavGroupSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(80),
  order: z.number(),
  icon: operatorConsoleNavIconSchema.optional()
}).strict();

const operatorConsoleControlFilterSchema = z.object({
  domains: z.array(z.string().min(1)).optional(),
  sections: z.array(z.string().min(1)).optional(),
  ids: z.array(z.string().min(1)).optional()
}).strict();

const operatorConsolePluginPageSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.-]+$/, 'Invalid operator-console page id').optional(),
  title: z.string().min(1).max(120),
  navLabel: z.string().min(1).max(80).optional(),
  description: z.string().min(1).max(1000),
  path: z.string().regex(/^\/(?!\/)[A-Za-z0-9/_:.-]+$/, 'Path must be an absolute operator-console route').optional(),
  apiPath: z.string().regex(/^\/api\/v1\/[A-Za-z0-9/_:.-]+$/, 'API path must stay under /api/v1').optional(),
  renderer: z.enum(['controls', 'resource', 'workbench']),
  rendererOptions: z.record(z.unknown()).optional(),
  controlFilter: operatorConsoleControlFilterSchema.optional(),
  order: z.number().int(),
  navGroup: operatorConsoleNavGroupSchema.optional(),
  navSection: operatorConsoleNavGroupSchema.optional(),
  refreshIntervalMs: z.number().int().min(1000).max(300000).optional(),
  mutation: z.enum(['none', 'cache', 'durable']).optional(),
  dangerous: z.boolean().optional(),
  permission: z.string().min(1).optional(),
  runtimeContext: z.enum(['hidden', 'single-required']).optional()
}).strict().superRefine((page, ctx) => {
  if ((page.renderer === 'resource' || page.renderer === 'workbench') && !page.apiPath) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${page.renderer} pages must declare apiPath`, path: ['apiPath'] });
  }
});

const operatorConsoleConfirmationSchema = z.object({
  required: z.boolean(),
  phrase: z.string().min(1).optional(),
  message: z.string().min(1).optional()
}).strict();

const operatorConsoleSensitivitySchema = z.object({
  sensitive: z.boolean(),
  redact: z.enum(['none', 'configured-state', 'partial', 'full'])
}).strict();

export const operatorConsolePluginControlSchema = z.object({
  id: z.string().min(1).optional(),
  pluginId: metadataPluginIdSchema.optional(),
  path: pluginConfigPathSchema,
  label: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  section: z.string().min(1).max(120).optional(),
  order: z.number().int(),
  schema: operatorConsoleSchemaMetadataSchema,
  ui: operatorConsoleUiHintSchema,
  dangerous: z.boolean().default(false),
  confirmation: operatorConsoleConfirmationSchema.optional(),
  sensitivity: operatorConsoleSensitivitySchema.default({ sensitive: false, redact: 'none' }),
  relatedCommandIds: z.array(z.string().min(1)).default([]),
  relatedActionIds: z.array(z.string().min(1)).default([]),
  /**
   * Core API 0.3.48: the read-only machine reader (monitoring login) may show this setting's label and its scalar
   * scope value: a boolean, a safe integer, or one of the control's declared values (ui.options or schema.enum).
   */
  machineRead: z.boolean().optional(),
  /** Core API 0.3.54: false shows the value without letting the console change it (a status the plugin itself writes). */
  configurable: z.boolean().optional()
}).strict().superRefine((control, ctx) => {
  if (control.dangerous && !control.confirmation?.required) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Dangerous controls must require confirmation', path: ['confirmation'] });
  }
  if (looksSensitive(control.id ?? control.path) && !control.sensitivity.sensitive) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Secret-like controls must be marked sensitive', path: ['sensitivity'] });
  }
  if (control.ui.templateDialect && control.ui.widget !== 'localized-text' && control.schema.type !== 'string') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Template controls must use a string schema', path: ['schema', 'type'] });
  }
  if (control.ui.templateIntegrationSets && control.ui.templateDialect !== 'conditional-values-v2') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Texts offering other plugins\' variables must use the conditional-values-v2 dialect (their values may be unavailable)',
      path: ['ui', 'templateIntegrationSets']
    });
  }
  if (control.ui.textSurface && control.ui.widget !== 'text' && control.ui.widget !== 'localized-text' && control.ui.widget !== 'builder') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Only text controls name a WhatsApp text surface', path: ['ui', 'textSurface'] });
  }
  if (control.ui.templateActivation && !['conditional-presence-v1', 'conditional-values-v2'].includes(control.ui.templateDialect ?? '')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Template activation mode requires the conditional template dialect',
      path: ['ui', 'templateActivation']
    });
  }
  if ((control.ui.templateDialect === 'conditional-presence-v1' || control.ui.templateDialect === 'conditional-values-v2')) {
    if (!control.ui.templateConditionVariables?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Conditional template controls must declare condition variables',
        path: ['ui', 'templateConditionVariables']
      });
    }
    if (!control.ui.templateEmptyResult) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Conditional template controls must declare an empty-result policy',
        path: ['ui', 'templateEmptyResult']
      });
    }
  }
  for (const [field, variables] of [
    ['templateVariables', control.ui.templateVariables],
    ['templateConditionVariables', control.ui.templateConditionVariables]
  ] as const) {
    if (variables && new Set(variables.map((variable) => variable.token)).size !== variables.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Template variable tokens must be unique',
        path: ['ui', field]
      });
    }
  }
});

export const operatorConsoleInternalConfigPathSchema = z.object({
  path: pluginConfigPathSchema,
  reason: z.string().min(1).max(1000)
}).strict();

/**
 * A console panel the plugin declares for itself: not a config path, rendered by a builder that
 * reads and acts only through the plugin's own declared console operations (the shared route
 * /api/v1/plugins/<pluginId>/:unitId/operations/<operation>). Ids travel as query placeholders.
 */
export const operatorConsolePluginPanelSchema = z.object({
  purpose: consolePanelPurposeSchema.optional(),
  id: z.string().regex(/^[a-z][A-Za-z0-9-]*$/, 'Invalid operator-console panel id'),
  label: z.string().min(1).max(120),
  description: z.string().min(1).max(1000),
  section: z.string().min(1).max(120).optional(),
  order: z.number().int(),
  builderId: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+\.v[0-9]+$/, 'Invalid builder id'),
  /** The read operation whose presence makes the panel available, e.g. "eventsForUnit". */
  stateOperation: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  builderEndpoints: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/), z.string().min(1).max(500)),
  helpText: z.string().min(1).max(1000).optional(),
  relatedCommandIds: z.array(z.string().min(1)).default([])
}).strict();

export type OperatorConsolePluginPanel = z.infer<typeof operatorConsolePluginPanelSchema>;

export const pluginOperatorConsoleMetadataSchema = z.object({
  settings: z.object({
    sections: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9-]*$/), title: z.string().min(1), controlIds: z.array(z.string().min(1)),
      /** The page (tab) the section is shown on, with the other sections naming it, each under its own heading. */
      page: z.string().trim().min(1).max(60).optional() }).strict()).min(1),
    routeAliases: z.array(z.string().regex(/^\/(?!\/)[A-Za-z0-9/_:.-]+$/)).optional()
  }).strict().optional(),
  configPaths: z.array(pluginConfigPathSchema).default([]),
  controls: z.array(operatorConsolePluginControlSchema).default([]),
  pages: z.array(operatorConsolePluginPageSchema).default([]),
  panels: z.array(operatorConsolePluginPanelSchema).default([]),
  extensions: z.array(consoleExtensionSchema).optional(),
  tools: z.array(consoleExtensionSchema).optional(),
  workQueues: z.array(operatorConsoleQueueSchema).optional(),
  communityDirectory: communityDirectorySchema.optional(),
  historicalRelationships: z.array(operatorConsoleRelationshipSchema).optional(),
  chatPanels: z.array(chatPanelSchema).max(32).optional(),
  chatSettings: z.array(chatSettingsSectionSchema).max(24).optional(),
  chatComposer: z.array(chatComposerToolSchema).max(24).optional(),
  internalConfigPaths: z.array(operatorConsoleInternalConfigPathSchema).default([])
}).strict().superRefine((metadata, ctx) => {
  addDuplicateIssues('configPaths', metadata.configPaths, ctx);
  addDuplicateIssues('controls', metadata.controls.map((control) => control.path), ctx);
  addDuplicateIssues('pages', metadata.pages.map((page) => page.id ?? page.path ?? page.title), ctx);
  addDuplicateIssues('panels', metadata.panels.map((panel) => panel.id), ctx);
  if (metadata.extensions && metadata.tools) ctx.addIssue({ code: 'custom', message: 'Declare console extensions once.' });
  addDuplicateIssues('extensions', consoleExtensions(metadata).map(item => item.id), ctx);
  for (const name of ['workQueues', 'historicalRelationships', 'chatPanels', 'chatSettings', 'chatComposer'] as const) {
    addDuplicateIssues(name, (metadata[name] ?? []).map(item => item.id), ctx);
  }
  for (const slot of metadata.chatPanels ?? []) {
    const tool = consoleExtensions(metadata).find(row => row.id === consoleExtensionId(slot));
    if (slot.paths.some(path => !metadata.controls.some(control => control.path === path))
      || slot.visibleWhen?.some(rule => rule.path === rule.enabledBy || !slot.paths.includes(rule.path)
        || !slot.paths.includes(rule.enabledBy) || !metadata.controls.some(c => c.path === rule.enabledBy && c.schema.type === 'boolean'))
      || !slot.paths.length && !slot.panelIds.length
      || Boolean(consoleExtensionId(slot)) !== Boolean(slot.panelIds.length)
      || slot.panelIds.some(id => !tool?.panelIds.includes(id))
      || tool && slot.targets.some(target => !tool.targets.includes(target))) {
      ctx.addIssue({ code: 'custom', message: `Unknown or incompatible chat panel controls for ${slot.id}.` });
    }
  }
  for (const section of metadata.chatSettings ?? []) {
    if (consoleExtensionId(section) && !consoleExtensions(metadata).some(tool => tool.id === consoleExtensionId(section)
      && section.targets.some(target => tool.targets.includes(target)))) {
      ctx.addIssue({ code: 'custom', message: `Unknown or incompatible Settings extension ${consoleExtensionId(section)}.` });
    }
  }
  const panels = new Set(metadata.panels.map(panel => panel.id));
  for (const tool of consoleExtensions(metadata)) for (const id of tool.panelIds) {
    if (!panels.has(id)) ctx.addIssue({ code: 'custom', message: `Extension ${tool.id} references unknown panel ${id}.` });
  }
  for (const queue of metadata.workQueues ?? []) {
    if (!consoleExtensions(metadata).some(tool => tool.id === consoleExtensionId(queue))) ctx.addIssue({ code: 'custom', message: `Unknown queue extension ${consoleExtensionId(queue)}.` });
  }
  addDuplicateIssues('internalConfigPaths', metadata.internalConfigPaths.map((entry) => entry.path), ctx);

  if (metadata.settings) {
    addDuplicateIssues('settings.sections', metadata.settings.sections.map(section => section.id), ctx);
    addDuplicateIssues('settings.controls', metadata.settings.sections.flatMap(section => section.controlIds), ctx);
    const sections = new Set(metadata.settings.sections.map(section => section.id));
    const definitions = metadata.controls.flatMap(control => control.ui.textDefinitions ?? []);
    addDuplicateIssues('textDefinitions', definitions.map(definition => definition.key), ctx);
    for (const definition of definitions) {
      const placement = definition.placement;
      if (!placement || !sections.has(placement.sectionId)) {
        ctx.addIssue({ code: 'custom', message: `Message ${definition.key} requires a valid settings placement.` });
        continue;
      }
      const owner = metadata.controls.find(control => control.id === placement.controlId);
      if (placement.controlId && (!owner || !metadata.settings.sections.find(section => section.id === placement.sectionId)?.controlIds.includes(placement.controlId))) {
        ctx.addIssue({ code: 'custom', message: `Unknown text placement control for ${definition.key}.` });
      }
      if (placement.slotId && !owner?.ui.builderTextSlots?.includes(placement.slotId)) ctx.addIssue({ code: 'custom', message: `Unknown text slot for ${definition.key}.` });
    }
  }
  const configPaths = new Set(metadata.configPaths);
  const coveredPaths = new Set([
    ...metadata.controls.map((control) => control.path),
    ...metadata.internalConfigPaths.map((entry) => entry.path)
  ]);
  for (const path of metadata.configPaths) {
    if (!coveredPaths.has(path)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Missing operator-console coverage for config path ${path}` });
    }
  }
  for (const path of coveredPaths) {
    if (!configPaths.has(path)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Operator-console metadata references unknown config path ${path}` });
    }
  }
});

export type OperatorConsolePluginControl = z.infer<typeof operatorConsolePluginControlSchema>;
export type OperatorConsolePluginPage = z.infer<typeof operatorConsolePluginPageSchema>;
export type OperatorConsoleInternalConfigPath = z.infer<typeof operatorConsoleInternalConfigPathSchema>;
export type PluginOperatorConsoleMetadata = z.infer<typeof pluginOperatorConsoleMetadataSchema>;

export function flattenConfigPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }
  // Localized text and message catalogs are atomic configuration fields. Locale
  // names and dotted message keys are data, not operator control paths.
  if ('$text' in value || ('catalogs' in value && 'namespace' in value && 'version' in value)) return prefix ? [prefix] : [];
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length && prefix) {
    return [prefix];
  }
  return entries.flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return child && typeof child === 'object' && !Array.isArray(child)
      ? flattenConfigPaths(child, path)
      : [path];
  });
}

export function assertPluginOperatorConsoleRuntimeCoverage(input: {
  pluginId: string;
  actualConfigDefaults: unknown;
  metadata: PluginOperatorConsoleMetadata;
}): void {
  const actualPaths = flattenConfigPaths(input.actualConfigDefaults);
  const declaredPaths = input.metadata.configPaths;
  const missing = actualPaths.filter((path) => !declaredPaths.includes(path));
  const stale = declaredPaths.filter((path) => !actualPaths.includes(path));
  if (missing.length || stale.length) {
    throw new Error([
      `Plugin ${input.pluginId} operator-console metadata does not match runtime config schema.`,
      missing.length ? `missing=${missing.join(',')}` : '',
      stale.length ? `stale=${stale.join(',')}` : ''
    ].filter(Boolean).join(' '));
  }
}

export function assertControlsBelongToPlugin(pluginId: string, metadata: PluginOperatorConsoleMetadata): void {
  const foreign = metadata.controls.find((control) => control.pluginId && control.pluginId !== pluginId);
  if (foreign) {
    throw new Error(`Operator-console control ${foreign.id ?? foreign.path} belongs to ${foreign.pluginId}, not ${pluginId}.`);
  }
}

function addDuplicateIssues(label: string, values: string[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate ${label} entry ${value}` });
    }
    seen.add(value);
  }
}

function looksSensitive(id: string): boolean {
  return /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|REDIS_URL|VAULT_TOKEN/i.test(id);
}

/** Historical package manifests used the tools key. */
export function consoleExtensions<T>(metadata: { extensions?: T[] | undefined; tools?: T[] | undefined }): T[] {
  return metadata.extensions ?? metadata.tools ?? [];
}
