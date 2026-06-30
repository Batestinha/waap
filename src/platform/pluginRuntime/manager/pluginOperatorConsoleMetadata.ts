import { z } from 'zod';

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
type OperatorConsoleSchemaFormat = 'url' | 'path' | 'phone' | 'json' | 'token';
type OperatorConsoleSchemaUnit = 'port' | 'milliseconds' | 'seconds' | 'days' | 'bytes' | 'items';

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

export const operatorConsoleSchemaMetadataSchema: z.ZodType<OperatorConsoleSchemaMetadata> = z.lazy(() =>
  z.object({
    type: z.enum(['string', 'number', 'boolean', 'array', 'object', 'enum', 'secret']),
    enum: z.array(schemaEnumOptionSchema).optional(),
    format: z.enum(['url', 'path', 'phone', 'json', 'token']).optional(),
    unit: z.enum(['port', 'milliseconds', 'seconds', 'days', 'bytes', 'items']).optional(),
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
      ['port', 'milliseconds', 'seconds', 'days', 'bytes'].includes(String(schema.unit)) &&
      (schema.min === undefined || schema.max === undefined)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Numeric unit controls must declare min and max' });
    }
  })
);

const operatorConsoleUiHintSchema = z.object({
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
    'entity-picker',
    'action'
  ]),
  label: z.string().min(1).optional(),
  helpText: z.string().min(1).optional(),
  affectedService: z.string().min(1).optional(),
  options: z.array(schemaEnumOptionSchema).optional(),
  builderId: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[0-9]+$/).optional(),
  builderEndpoints: z.record(z.string().min(1), z.string().min(1)).optional()
}).strict();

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
  relatedActionIds: z.array(z.string().min(1)).default([])
}).strict().superRefine((control, ctx) => {
  if (control.dangerous && !control.confirmation?.required) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Dangerous controls must require confirmation', path: ['confirmation'] });
  }
  if (looksSensitive(control.id ?? control.path) && !control.sensitivity.sensitive) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Secret-like controls must be marked sensitive', path: ['sensitivity'] });
  }
});

export const operatorConsoleInternalConfigPathSchema = z.object({
  path: pluginConfigPathSchema,
  reason: z.string().min(1).max(1000)
}).strict();

export const pluginOperatorConsoleMetadataSchema = z.object({
  configPaths: z.array(pluginConfigPathSchema).default([]),
  controls: z.array(operatorConsolePluginControlSchema).default([]),
  internalConfigPaths: z.array(operatorConsoleInternalConfigPathSchema).default([])
}).strict().superRefine((metadata, ctx) => {
  addDuplicateIssues('configPaths', metadata.configPaths, ctx);
  addDuplicateIssues('controls', metadata.controls.map((control) => control.path), ctx);
  addDuplicateIssues('internalConfigPaths', metadata.internalConfigPaths.map((entry) => entry.path), ctx);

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
export type OperatorConsoleInternalConfigPath = z.infer<typeof operatorConsoleInternalConfigPathSchema>;
export type PluginOperatorConsoleMetadata = z.infer<typeof pluginOperatorConsoleMetadataSchema>;

export function flattenConfigPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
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
