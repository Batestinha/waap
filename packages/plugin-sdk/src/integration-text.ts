import { z } from 'zod';
import type { TemplateConditionVariable } from './template-predicates';
import { PLUGIN_SERVICE_METHOD_PATTERN, type PluginServiceCaller } from './services';

/**
 * Core API 0.3.73: text values one plugin gives another plugin's texts (an integration's "text variable sets").
 *
 * A provider declares, on one of its services, the sets of template variables it can fill and the read method that
 * fills them (`services[].textVariableSets`). A consumer offers a set in a text's builder (`ui.templateIntegrationSets`
 * on a control, or `integrationSets` in a builder's text capabilities); the console lists the set's variables under the
 * provider's name, greyed out where the provider is not enabled. When the consumer renders the text, it asks the
 * provider only for the tokens the text uses (`readIntegrationTextValues`), and a provider that is off, absent or
 * failing leaves them unavailable: the text's conditions (`{{#if available(token)}}`) decide what shows instead.
 *
 * Example: official.weather declares `official.weather.forecast` (context `place-day`); Event Manager offers it in its
 * event groups' description, so the description can carry the event day's forecast.
 */

/** What a consumer passes to a set's method. */
export const INTEGRATION_TEXT_CONTEXT_KINDS = ['place-day', 'record-ref'] as const;
export type IntegrationTextContextKind = (typeof INTEGRATION_TEXT_CONTEXT_KINDS)[number];

export const INTEGRATION_TEXT_SET_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const tokenPattern = /^[A-Za-z][A-Za-z0-9_-]*$/;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

export interface PluginTextVariableSet {
  /** Starts with the provider's plugin id, e.g. `official.weather.forecast`. */
  id: string;
  label: string;
  description?: string | undefined;
  context: IntegrationTextContextKind;
  /** A read method of the same service that takes integrationTextValuesInputSchema and returns integrationTextValuesOutputSchema. */
  method: string;
  /** All optional for the consumer: the provider may be off. */
  variables: TemplateConditionVariable[];
}

/** A place and a day (or days) in the place's time zone, e.g. an event's location and date. */
export const integrationTextPlaceDayContextSchema = z.object({
  kind: z.literal('place-day'),
  place: z.object({
    label: z.string().trim().min(1).max(2048),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180),
    timezone: z.string().trim().min(1).max(128)
  }).strict(),
  day: z.string().regex(dayPattern),
  endDay: z.string().regex(dayPattern).optional()
}).strict().refine((value) => !value.endDay || value.endDay >= value.day, { message: 'endDay must not be before day', path: ['endDay'] });

export const integrationTextRecordContextSchema = z.object({
  kind: z.literal('record-ref'), recordId: z.string().trim().min(1).max(1000)
}).strict();
export const integrationTextContextSchema = z.union([integrationTextPlaceDayContextSchema, integrationTextRecordContextSchema]);
export type IntegrationTextContext = z.infer<typeof integrationTextContextSchema>;

export const integrationTextValuesInputSchema = z.object({
  setId: z.string().regex(INTEGRATION_TEXT_SET_ID_PATTERN),
  context: integrationTextContextSchema,
  tokens: z.array(z.string().regex(tokenPattern)).min(1).max(64),
  language: z.string().trim().min(2).max(35).optional()
}).strict();
export type IntegrationTextValuesInput = z.infer<typeof integrationTextValuesInputSchema>;

export const integrationTextValueSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean()]);
export const integrationTextValuesOutputSchema = z.object({
  /** Only tokens the provider has a value for; a missing token is unavailable. */
  values: z.record(z.string().regex(tokenPattern), integrationTextValueSchema),
  /** Until when the values stand (ISO time): a consumer may reuse them until then instead of asking again. */
  validUntil: z.string().datetime({ offset: true }).optional()
}).strict();
export type IntegrationTextValuesOutput = z.infer<typeof integrationTextValuesOutputSchema>;

export const pluginTextVariableSetSchema = z.object({
  id: z.string().regex(INTEGRATION_TEXT_SET_ID_PATTERN),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1000).optional(),
  context: z.enum(INTEGRATION_TEXT_CONTEXT_KINDS),
  method: z.string().regex(PLUGIN_SERVICE_METHOD_PATTERN),
  variables: z.array(z.object({
    token: z.string().regex(tokenPattern),
    label: z.string().min(1),
    description: z.string().optional(),
    valueType: z.enum(['text', 'number', 'boolean', 'enum']).optional(),
    optional: z.boolean().optional(),
    options: z.array(z.object({ value: z.string(), label: z.string() }).strict()).optional(),
    unit: z.string().optional(),
    sampleValue: z.string().optional(),
    conditionSampleValue: z.union([z.string(), z.number().finite(), z.boolean()]).optional()
  }).strict()).min(1).max(64)
}).strict().superRefine((set, ctx) => {
  const tokens = new Set<string>();
  set.variables.forEach((variable, index) => {
    if (tokens.has(variable.token)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate token ${variable.token}`, path: ['variables', index, 'token'] });
    tokens.add(variable.token);
  });
});

/** The set's variables as a consumer's builder offers them: always optional (the provider may be off or have no value). */
export function integrationTextVariables(set: Pick<PluginTextVariableSet, 'variables'>): TemplateConditionVariable[] {
  return set.variables.map((variable) => ({ ...variable, optional: true }));
}

export interface ReadIntegrationTextValuesInput {
  serviceId: string;
  method: string;
  setId: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  context: IntegrationTextContext;
  /** The tokens the text uses (e.g. valueTemplateReferences(text).tokens); the ones the set lacks are ignored. */
  tokens: Iterable<string>;
  /** The set's tokens, when the consumer knows them: then only those are asked for. */
  setTokens?: Iterable<string> | undefined;
  language?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  /** Whose request this is, when the provider reads member-level settings (the registry checks it like any call). */
  actorIdentityId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface ReadIntegrationTextValuesResult {
  values: Record<string, string | number | boolean>;
  validUntil?: string | undefined;
  /** Why there are no values: the text uses none of the set, or the provider could not answer (off, absent, failed). */
  unavailable?: 'not-used' | 'provider-unavailable' | undefined;
}

/** Consumer side: the provider's values for the tokens a text uses, never throwing (a missing value is unavailable). */
export async function readIntegrationTextValues(services: PluginServiceCaller, input: ReadIntegrationTextValuesInput): Promise<ReadIntegrationTextValuesResult> {
  const known = input.setTokens ? new Set(input.setTokens) : undefined;
  const tokens = [...new Set(input.tokens)].filter((token) => tokenPattern.test(token) && (!known || known.has(token))).slice(0, 64);
  if (!tokens.length) return { values: {}, unavailable: 'not-used' };
  try {
    const raw = await services.call({
      serviceId: input.serviceId, method: input.method, scopeId: input.scopeId,
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}), ...(input.groupWid ? {groupWid:input.groupWid} : {}), ...(input.signal ? { signal: input.signal } : {}),
      input: integrationTextValuesInputSchema.parse({ setId: input.setId, context: input.context, tokens, ...(input.language ? { language: input.language } : {}) })
    });
    const parsed = integrationTextValuesOutputSchema.parse(raw);
    const wanted = new Set(tokens);
    return { values: Object.fromEntries(Object.entries(parsed.values).filter(([token]) => wanted.has(token))), ...(parsed.validUntil ? { validUntil: parsed.validUntil } : {}) };
  } catch {
    return { values: {}, unavailable: 'provider-unavailable' };
  }
}
